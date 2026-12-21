// Bedrock API keys of API key Accounts in the router (ADR 0008). The console stores each key write-only in Secrets
// Manager as `<prefix>/accounts/<code>` (an AccountKeySecret: the key, its kind, the account and Region it was checked
// against, its expiry); the router reads it with GetSecretValue through the secretsmanager VPC endpoint (the task role
// may read only that prefix, only through the endpoint).
// - Read before the router listens (main.ts), then refreshed every KEY_REFRESH_MS. A failed refresh keeps the last good
//   key unless it has expired, or the secret is gone or scheduled for deletion (the console removed the key); codes
//   only in the log line (`account-key`).
// - A key is usable only for an Account with the same account id and Region as the secret's, and only until it expires
//   (a short-term key's decoded expiry, or the date the admin entered for a long-term key). An Account without a usable
//   key leaves selection: an expired key is not a failure (no cooldown, no alert of that kind).
// - Expiry alerts (`account-key-expiry`): once when a key enters its alert window (30 minutes before for a short-term
//   key, 7 days before for a long-term key), and once when it expires.
// - Logs carry the key's fingerprint (first 8 hex digits of its sha256), never the key.
import { createHash } from 'node:crypto'
import { accountKeySecretName, isApiKeyAccount, KEY_EXPIRY_ALERT_MS, parseAccountKeySecret, type AccountKeyKind, type BedrockAccount } from '@auto-router/pricing'
import type { LogSink } from './account.ts'
import { SecretError, type SecretReader } from './providers.ts'

/** How often the keys in use are read again (design: 1 minute, so a new key reaches every task within a minute). */
export const KEY_REFRESH_MS = 60_000
/** A key never read successfully is tried again at most this often on the request path. */
export const KEY_RETRY_MS = 15_000
const KEY_TIMEOUT_MS = 5000
/**
 * GetSecretValue codes that mean the key was removed, not a transient failure: no such secret, or one scheduled for
 * deletion (InvalidRequestException). The last good key is dropped at once.
 */
const REMOVED = new Set(['ResourceNotFoundException', 'InvalidRequestException'])

/** The first 8 hex digits of a key's sha256: how logs name a key. */
export const keyFingerprint = (key: string): string => createHash('sha256').update(key, 'utf8').digest('hex').slice(0, 8)

/** What a request uses: the key (never logged) and its fingerprint. */
export interface UsableKey { key: string; fingerprint: string; kind: AccountKeyKind; expiresAt?: string }

export interface AccountKeys {
  /** The Account's usable key, or undefined (none read yet, bound to another account or Region, or expired). */
  get(account: Pick<BedrockAccount, 'code' | 'accountId' | 'region'>): UsableKey | undefined
  /**
   * The API key Accounts in force (the active document's): their secrets are refreshed, others are dropped. Keys
   * never read before are read at once; resolves when those reads have ended (bounded by the read timeout).
   */
  use(accounts: readonly BedrockAccount[]): Promise<void>
  /** Refreshes the keys in use every refreshMs (the timer is unref'd). */
  start(): void
  stop(): void
}

export interface AccountKeysOptions {
  /** ROUTER_ACCOUNT_KEY_PREFIX: `<prefix>/accounts/<code>`. */
  prefix: string
  readSecret: SecretReader
  sink?: LogSink
  now?: () => number
  refreshMs?: number
  retryMs?: number
  timeoutMs?: number
}

interface Entry {
  code: string
  secretId: string
  value?: { key: string; fingerprint: string; kind: AccountKeyKind; accountId: string; region: string; expiresAtMs?: number; expiresAt?: string }
  failing: boolean
  lastTry: number
  inflight?: Promise<void>
  /** Expiry alerts already written for this key and expiry ('soon', 'expired'). */
  alerted: Set<string>
  /** `<fingerprint>|<expiresAtMs>`: the same key saved again with another date re-arms its alerts. */
  alertedFor?: string
}

export function createAccountKeys(o: AccountKeysOptions): AccountKeys {
  const now = o.now ?? Date.now
  const refreshMs = o.refreshMs ?? KEY_REFRESH_MS
  const retryMs = o.retryMs ?? KEY_RETRY_MS
  const timeoutMs = o.timeoutMs ?? KEY_TIMEOUT_MS
  const line = (l: Record<string, unknown>) => o.sink?.(JSON.stringify({ ts: new Date(now()).toISOString(), ...l }))
  const entries = new Map<string, Entry>()
  let timer: ReturnType<typeof setInterval> | undefined

  const expired = (v: NonNullable<Entry['value']>, at = now()) => v.expiresAtMs !== undefined && v.expiresAtMs <= at

  /** Expiry alerts, once per key and state: entering the alert window, and expiry. */
  const checkExpiry = (e: Entry) => {
    const v = e.value
    if (!v || v.expiresAtMs === undefined) return
    const id = `${v.fingerprint}|${v.expiresAtMs}`
    if (e.alertedFor !== id) { e.alertedFor = id; e.alerted = new Set() }
    const t = now()
    const state = v.expiresAtMs <= t ? 'expired' : v.expiresAtMs - t <= KEY_EXPIRY_ALERT_MS[v.kind] ? 'soon' : undefined
    if (!state || e.alerted.has(state)) return
    e.alerted.add(state)
    line({ kind: 'account-key-expiry', account: e.code, keyKind: v.kind, keyFingerprint: v.fingerprint, state, expiresAt: v.expiresAt })
  }

  const refresh = (e: Entry): Promise<void> => {
    if (e.inflight) return e.inflight
    e.lastTry = now()
    e.inflight = (async () => {
      try {
        const doc = parseAccountKeySecretOrThrow(await o.readSecret(e.secretId, AbortSignal.timeout(timeoutMs)))
        const expiresAtMs = doc.expiresAt !== undefined ? Date.parse(doc.expiresAt) : undefined
        const next = { key: doc.key, fingerprint: keyFingerprint(doc.key), kind: doc.kind, accountId: doc.accountId, region: doc.region,
          ...(expiresAtMs !== undefined ? { expiresAtMs, expiresAt: doc.expiresAt } : {}) }
        const changed = e.value?.fingerprint !== next.fingerprint
        // recovered: a held key's refresh works again; loaded: a key (first, or new) is now in use.
        const outcome = e.value !== undefined && e.failing && !changed ? 'recovered' : 'loaded'
        if (e.failing || changed) line({ kind: 'account-key', account: e.code, outcome, keyKind: next.kind, keyFingerprint: next.fingerprint })
        e.value = next
        e.failing = false
      } catch (err) {
        const code = err instanceof SecretError ? err.code : 'error'
        // A deleted secret (absent, or scheduled for deletion: the console removed the key) drops the key at once.
        if (REMOVED.has(code)) {
          // removed: a held key's secret is gone; unavailable: there was never one (not saved yet).
          if (e.value !== undefined) line({ kind: 'account-key', account: e.code, outcome: 'removed', code })
          else if (!e.failing) line({ kind: 'account-key', account: e.code, outcome: 'unavailable', code })
          e.value = undefined
          e.failing = true
          return
        }
        // Otherwise the last good key stays in use unless it has expired; codes only.
        e.failing = true
        line({ kind: 'account-key', account: e.code, outcome: e.value === undefined ? 'unavailable' : expired(e.value) ? 'expired' : 'stale', code })
      } finally {
        e.inflight = undefined
        checkExpiry(e)
      }
    })()
    return e.inflight
  }

  return {
    get(a) {
      const e = entries.get(a.code)
      if (!e) return undefined
      const v = e.value
      if (!v) { if (now() - e.lastTry >= retryMs) void refresh(e); return undefined }
      checkExpiry(e)
      // Bound to the account and Region it was checked against (an edited Account needs its key saved again).
      if (v.accountId !== a.accountId || v.region !== a.region || expired(v)) return undefined
      return { key: v.key, fingerprint: v.fingerprint, kind: v.kind, ...(v.expiresAt ? { expiresAt: v.expiresAt } : {}) }
    },
    async use(accounts) {
      const keep = new Set<string>()
      const fresh: Entry[] = []
      for (const a of accounts) {
        if (!isApiKeyAccount(a)) continue
        keep.add(a.code)
        if (entries.has(a.code)) continue
        const e: Entry = { code: a.code, secretId: accountKeySecretName(o.prefix, a.code), failing: false, lastTry: -Infinity, alerted: new Set() }
        entries.set(a.code, e)
        fresh.push(e)
      }
      for (const k of [...entries.keys()]) if (!keep.has(k)) entries.delete(k)
      await Promise.all(fresh.map(refresh))
    },
    start() {
      if (timer) return
      timer = setInterval(() => { for (const e of entries.values()) void refresh(e) }, refreshMs)
      timer.unref()
    },
    stop() { if (timer) clearInterval(timer); timer = undefined },
  }
}

/** parseAccountKeySecret with a SecretError code (its messages are fixed phrases, never the key). */
function parseAccountKeySecretOrThrow(text: string) {
  try { return parseAccountKeySecret(text) } catch { throw new SecretError('secret-invalid') }
}
