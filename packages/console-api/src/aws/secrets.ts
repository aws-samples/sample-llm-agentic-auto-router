// Secrets Manager adapter for console-managed provider keys (ADR 0002). IAM (infra WP-G) limits the console role to
// `<prefix>/providers/*`: DescribeSecret, CreateSecret, PutSecretValue, RestoreSecret, DeleteSecret, TagResource. Never
// GetSecretValue: the console cannot read a key back. Errors propagate with the SDK's error name; callers log that only.
import { CreateSecretCommand, DeleteSecretCommand, DescribeSecretCommand, PutSecretValueCommand, RestoreSecretCommand, TagResourceCommand } from '@aws-sdk/client-secrets-manager'
import type { AccountKeyStore, ProviderKeyStore } from '../ports.ts'
import type { Sender } from './dynamo.ts'

const errName = (e: unknown) => (e instanceof Error ? e.name : '')
interface Described { DeletedDate?: Date; LastChangedDate?: Date; CreatedDate?: Date; Tags?: { Key?: string; Value?: string }[] }

export class SecretsManagerKeyStore implements ProviderKeyStore {
  private readonly sm: Sender
  constructor(sm: Sender) { this.sm = sm }

  private async describe(name: string): Promise<Described | undefined> {
    try {
      return (await this.sm.send(new DescribeSecretCommand({ SecretId: name }))) as Described
    } catch (e) {
      if (errName(e) === 'ResourceNotFoundException') return undefined
      throw e
    }
  }

  async status(name: string): Promise<{ updatedAt?: string } | undefined> {
    const d = await this.describe(name)
    if (!d || d.DeletedDate) return undefined
    const at = d.LastChangedDate ?? d.CreatedDate
    return at ? { updatedAt: new Date(at).toISOString() } : {}
  }

  async put(name: string, value: string, tags: Readonly<Record<string, string>>): Promise<void> {
    const d = await this.describe(name)
    if (!d) {
      try {
        await this.sm.send(new CreateSecretCommand({ Name: name, SecretString: value, Tags: Object.entries(tags).map(([Key, Value]) => ({ Key, Value })) }))
        return
      } catch (e) {
        // Created concurrently: write the value as a new version instead.
        if (errName(e) !== 'ResourceExistsException') throw e
      }
    } else if (d.DeletedDate) {
      // Scheduled for deletion (a removed key): PutSecretValue is refused until it is restored.
      await this.sm.send(new RestoreSecretCommand({ SecretId: name }))
    }
    await this.sm.send(new PutSecretValueCommand({ SecretId: name, SecretString: value }))
  }

  async delete(name: string, recoveryDays: number): Promise<void> {
    const d = await this.describe(name)
    if (!d || d.DeletedDate) return
    await this.sm.send(new DeleteSecretCommand({ SecretId: name, RecoveryWindowInDays: recoveryDays }))
  }
}

/**
 * API key Accounts' keys (ADR 0008): `<prefix>/accounts/*` with the same write-only rights (plus TagResource on an
 * existing secret, so its tags describe the current key). Never GetSecretValue.
 */
/** Who scheduled an account key secret's deletion (routes/accounts.ts KEY_TAGS.retiredBy). */
const RETIRED_BY = 'llmar:retired-by'

export class SecretsManagerAccountKeyStore implements AccountKeyStore {
  private readonly sm: Sender
  private readonly base: SecretsManagerKeyStore
  constructor(sm: Sender) { this.sm = sm; this.base = new SecretsManagerKeyStore(sm) }

  private async describe(name: string): Promise<Described | undefined> {
    try {
      return (await this.sm.send(new DescribeSecretCommand({ SecretId: name }))) as Described
    } catch (e) {
      if (errName(e) === 'ResourceNotFoundException') return undefined
      throw e
    }
  }

  async status(name: string): Promise<{ updatedAt?: string; tags: Record<string, string> } | undefined> {
    const d = await this.describe(name)
    if (!d || d.DeletedDate) return undefined
    const at = d.LastChangedDate ?? d.CreatedDate
    const tags = Object.fromEntries((d.Tags ?? []).flatMap((t) => (t.Key !== undefined && t.Value !== undefined ? [[t.Key, t.Value]] : [])))
    return { ...(at ? { updatedAt: new Date(at).toISOString() } : {}), tags }
  }

  async put(name: string, value: string, tags: Readonly<Record<string, string>>): Promise<{ tagged: boolean }> {
    await this.base.put(name, value, tags)
    // An existing secret (or one created concurrently) gets the new key's tags too: the same tag keys every time, so
    // none goes stale. The value is stored already: a tag failure is reported, not thrown (one retry).
    const tag = () => this.sm.send(new TagResourceCommand({ SecretId: name, Tags: Object.entries(tags).map(([Key, Value]) => ({ Key, Value })) }))
    try { await tag() } catch {
      try { await tag() } catch { return { tagged: false } }
    }
    return { tagged: true }
  }

  async delete(name: string, recoveryDays: number, by: 'activation' | 'delete'): Promise<void> {
    const d = await this.describe(name)
    if (!d) return
    if (d.DeletedDate) {
      // A DELETE of a key an activation retired: re-schedule it as deleted on purpose, so no roll back restores it
      // (the tag cannot change while the secret is scheduled: restore, re-tag, schedule again).
      if (by !== 'delete' || !d.Tags?.some((t) => t.Key === RETIRED_BY && t.Value === 'activation')) return
      await this.sm.send(new RestoreSecretCommand({ SecretId: name }))
    }
    // Tagged first: a secret scheduled for deletion cannot be tagged.
    await this.sm.send(new TagResourceCommand({ SecretId: name, Tags: [{ Key: RETIRED_BY, Value: by }] }))
    await this.base.delete(name, recoveryDays)
  }

  async restore(name: string, by: 'activation'): Promise<'restored' | 'restored-untagged' | 'none'> {
    const d = await this.describe(name)
    if (!d?.DeletedDate || !d.Tags?.some((t) => t.Key === RETIRED_BY && t.Value === by)) return 'none'
    await this.sm.send(new RestoreSecretCommand({ SecretId: name }))
    // Restored already: a failed re-tag is reported, never a failed restore (the next PUT or delete re-tags it).
    try { await this.sm.send(new TagResourceCommand({ SecretId: name, Tags: [{ Key: RETIRED_BY, Value: 'none' }] })) } catch { return 'restored-untagged' }
    return 'restored'
  }
}
