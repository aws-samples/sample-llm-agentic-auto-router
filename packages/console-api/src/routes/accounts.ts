// Bedrock Accounts (ADR 0006, 0007). GET /api/admin/accounts: the Accounts in force (the active document's accounts
// section; none = the Home account only), the Home account, and the deployment's Account boundary (read-only, a deploy
// decision). Accounts are edited as the config document's accounts section (draft → validate → activate), checked
// against the boundary by the router's own validator.
//
// API key Accounts' keys (ADR 0008; /api/admin/accounts/:code/key), write-only like provider keys (ADR 0002): PUT
// checks the key and writes Secrets Manager `<prefix>/accounts/<code>` (an AccountKeySecret that binds it to the
// account and Region), GET answers DescribeSecret's set / last change and the tags written with it (last 4
// characters, kind, expiry; never the value), DELETE schedules deletion with a 7-day recovery window. A short-term key
// is decoded (Region, expiry, access key id) and its account found with sts:GetAccessKeyInfo before it is stored; a
// long-term key is checked for its format only (with apiKeyAccounts `boundary` the Mantle endpoint policy enforces its
// account at run time; with `any` nothing does, ADR 0009). No response, log or
// audit entry carries a key: audit entries carry its fingerprint (first 8 hex digits of its sha256) at most.
// ADR 0009: the account comes from the key (a short-term key's sts:GetAccessKeyInfo, a long-term key's alias suffix
// `-at-<account id>`). POST /api/admin/accounts/key-info answers it without storing anything, so the page can fill the
// account id read-only; PUT takes the account id from the key and needs one in the body only when the key names none
// (both given and different: refused). With the boundary's apiKeyAccounts `any`, any account but the Home one. A key
// for a code that is an API key Account in force must keep that Account's account and Region (409 account-in-force):
// the router would drop a key bound to another one, and the live Account would stop serving.
import { createHash } from 'node:crypto'
import { maskExternalIds, type AccountKeyInfo, type AccountKeyStatus, type AccountsView } from '@auto-router/console-contract'
import {
  ACCOUNT_CODE_PATTERN, ACCOUNT_ID_PATTERN, ACCOUNT_ID_REQUIRED, ACCOUNT_KEY_TEXT_REQUIRED, accountKeySecretName, accountKeyTextOk, HOME_ACCOUNT_CODE, homeWeightOf, isApiKeyAccount,
  apiKeyAccountRefusal, apiKeyRegionAllowed, apiKeyRegionRefusal, longTermKeyAccount, NO_ACCOUNT_BOUNDARY, parseAccountKey, REGION_PATTERN, type AccountKeySecret, type AccountsSection,
  type ParsedAccountKey,
} from '@auto-router/pricing'
import type { Ctx, Handler } from '../app.ts'
import { HttpError, jsonBody, requireObject } from '../http.ts'
import type { AccountKeyStore, Deps } from '../ports.ts'
import { activeDocument } from './config.ts'
import { audit, iso } from './common.ts'
import { KEY_RECOVERY_DAYS, TAG_PREFIX } from './providers.ts'

/** Tags of an account key secret (DescribeSecret shows them; never the key). */
export const KEY_TAGS = {
  account: 'llmar:account', kind: 'llmar:key-kind', last4: 'llmar:key-last4', expires: 'llmar:key-expires',
  accountId: 'llmar:key-account-id', region: 'llmar:key-region',
  /** Who scheduled the secret's deletion: `activation` (restored on a roll back or re-add), `delete` (never), `none`. */
  retiredBy: 'llmar:retired-by',
} as const
/** 409 account-in-force (ADR 0009): a key PUT for a live API key Account must keep its account and Region. */
export const ACCOUNT_IN_FORCE = "an API key Account in force uses this code with another account or Region than this key's: its key must be for the same account and Region (to move it, remove the Account and activate that first, or use another code)"
/** A long-term key's expiry date may be at most this far ahead (IAM: 36600 days). */
const MAX_LONG_TERM_DAYS = 36600

/** The first 8 hex digits of the key's sha256: what logs and audit entries name a key by (ADR 0008). */
export const keyFingerprint = (key: string): string => createHash('sha256').update(key, 'utf8').digest('hex').slice(0, 8)

const errName = (e: unknown): string => (e instanceof Error ? e.name : 'unknown')

type AccountsEnv = NonNullable<Deps['env']['accounts']>

function keyStore(deps: Deps): { store: AccountKeyStore; prefix: string; accounts: AccountsEnv } {
  const prefix = deps.env.accountKeyPrefix
  const accounts = deps.env.accounts
  if (!prefix || !deps.accountKeys || !accounts?.apiKeys) {
    throw new HttpError(503, 'account-keys-unavailable', 'this deployment allows no API key Accounts (-c mantleApiKeys=on): keys cannot be stored')
  }
  return { store: deps.accountKeys, prefix, accounts }
}

function accountCode(ctx: Ctx): string {
  const code = ctx.params.code ?? ''
  if (!ACCOUNT_CODE_PATTERN.test(code) || code === HOME_ACCOUNT_CODE) throw new HttpError(400, 'bad-request', `code: an Account code (${ACCOUNT_CODE_PATTERN.source}, not ${HOME_ACCOUNT_CODE})`)
  return code
}

/** Secrets Manager failures: the error name only (its messages may echo request fields). */
async function secrets<T>(ctx: Ctx, op: string, code: string, fn: () => Promise<T>): Promise<T> {
  try { return await fn() } catch (e) {
    ctx.deps.log({ kind: 'console-api-account-key-failed', op, account: code, error: errName(e) })
    throw new HttpError(502, 'secrets-unavailable', `Secrets Manager ${op} failed (${errName(e)})`)
  }
}

const statusOf = (s: { updatedAt?: string; tags: Record<string, string> } | undefined): AccountKeyStatus => {
  if (!s) return { set: false }
  const t = s.tags
  const kind = t[KEY_TAGS.kind] === 'long-term' || t[KEY_TAGS.kind] === 'short-term' ? t[KEY_TAGS.kind] as AccountKeyStatus['kind'] : undefined
  const expires = t[KEY_TAGS.expires] && t[KEY_TAGS.expires] !== 'none' ? t[KEY_TAGS.expires] : undefined
  return {
    set: true, ...(s.updatedAt ? { updatedAt: s.updatedAt } : {}), ...(t[KEY_TAGS.last4] ? { last4: t[KEY_TAGS.last4] } : {}), ...(kind ? { kind } : {}),
    ...(expires ? { expiresAt: expires } : {}), ...(t[KEY_TAGS.accountId] ? { accountId: t[KEY_TAGS.accountId] } : {}), ...(t[KEY_TAGS.region] ? { region: t[KEY_TAGS.region] } : {}),
  }
}

/**
 * The account a parsed key names (ADR 0009): a short-term key's with sts:GetAccessKeyInfo on its access key id, a
 * long-term key's from its alias suffix; `none` when a long-term key has no such suffix.
 */
async function keyAccountOf(deps: Deps, key: string, parsed: Extract<ParsedAccountKey, { ok: true }>): Promise<{ accountId?: string; source: AccountKeyInfo['accountSource'] }> {
  if (parsed.kind === 'long-term') {
    const named = longTermKeyAccount(key)
    return named !== undefined ? { accountId: named, source: 'alias' } : { source: 'none' }
  }
  if (!deps.accessKeyAccount) throw new HttpError(503, 'account-keys-unavailable', 'this deployment cannot look up a short-term key\'s account (sts:GetAccessKeyInfo)')
  try { return { accountId: await deps.accessKeyAccount(parsed.accessKeyId), source: 'sts' } } catch (e) {
    deps.log({ kind: 'console-api-account-key-failed', op: 'get-access-key-info', error: errName(e) })
    throw new HttpError(502, 'sts-unavailable', `sts:GetAccessKeyInfo failed (${errName(e)})`)
  }
}

/**
 * The checked key, as the secret document to store. 400 with a fixed message (never the key) when it cannot be used:
 * not a Bedrock key; the account or Region outside the boundary; a short-term key of another Region, another account
 * (sts:GetAccessKeyInfo) or already expired; a long-term key's expiry date not in the future.
 */
async function checkedKey(ctx: Ctx, b: Record<string, unknown>, { boundary, homeAccountId }: AccountsEnv): Promise<AccountKeySecret> {
  const { deps } = ctx
  for (const k of Object.keys(b)) if (!['key', 'accountId', 'region', 'expiresAt'].includes(k)) throw new HttpError(400, 'bad-request', `${k.slice(0, 40)}: unexpected key`)
  const { key, region, expiresAt } = b
  if (!accountKeyTextOk(key)) throw new HttpError(400, 'bad-request', ACCOUNT_KEY_TEXT_REQUIRED)
  // ADR 0009: the account id comes from the key; the body's is needed only when the key names none.
  const given = b.accountId
  if (given !== undefined && (typeof given !== 'string' || !ACCOUNT_ID_PATTERN.test(given))) throw new HttpError(400, 'bad-request', ACCOUNT_ID_REQUIRED)
  // A missing or malformed Region is a bad request; a well-formed one outside the boundary is refused as such.
  if (typeof region !== 'string' || !REGION_PATTERN.test(region)) throw new HttpError(400, 'bad-request', 'region: the Account\'s AWS Region required')
  if (!apiKeyRegionAllowed(boundary, deps.env.region, region)) throw new HttpError(400, 'account-outside-boundary', apiKeyRegionRefusal(boundary, deps.env.region))
  const refuse = (accountId: string) => {
    const refusal = apiKeyAccountRefusal(boundary, homeAccountId, accountId)
    if (refusal) throw new HttpError(400, 'account-outside-boundary', refusal)
  }
  // A given account is checked before the key is parsed, as before ADR 0009.
  if (given !== undefined) refuse(given)
  const parsed = parseAccountKey(key)
  if (!parsed.ok) throw new HttpError(400, 'bad-key', `key: ${parsed.reason}`)
  const now = deps.now()
  if (parsed.kind === 'short-term') {
    if (expiresAt !== undefined) throw new HttpError(400, 'bad-request', 'expiresAt: only for a long-term key (a short-term key carries its own expiry)')
    if (parsed.region !== region) throw new HttpError(400, 'key-region-mismatch', `key: a short-term key for ${parsed.region}, not ${region} (keys are bound to the Region they were made in)`)
    if (Date.parse(parsed.expiresAt) <= now) throw new HttpError(400, 'key-expired', `key: expired at ${parsed.expiresAt}`)
  }
  // The key's account (sts:GetAccessKeyInfo, or a long-term key's alias): a mismatch is refused; a long-term key
  // without one is checked for its format only, and then the body must name the account (ADR 0008, 0009).
  const { accountId: owner } = await keyAccountOf(deps, key, parsed)
  if (owner !== undefined && given !== undefined && owner !== given) throw new HttpError(400, 'key-account-mismatch', 'key: made by another AWS account than this Account\'s')
  const accountId = owner ?? given
  if (accountId === undefined) throw new HttpError(400, 'bad-request', 'accountId: required, because this key does not name its AWS account')
  refuse(accountId)
  if (parsed.kind === 'short-term') return { v: 1, key, kind: 'short-term', accountId, region, expiresAt: parsed.expiresAt, savedAt: iso(now) }
  let exp: string | undefined
  if (expiresAt !== undefined) {
    const t = typeof expiresAt === 'string' ? Date.parse(expiresAt) : Number.NaN
    if (!Number.isFinite(t) || t <= now || t > now + MAX_LONG_TERM_DAYS * 86_400_000) throw new HttpError(400, 'bad-request', `expiresAt: an ISO 8601 date in the next ${MAX_LONG_TERM_DAYS} days`)
    exp = iso(t)
  }
  return { v: 1, key, kind: 'long-term', accountId, region, ...(exp ? { expiresAt: exp } : {}), savedAt: iso(now) }
}

/**
 * After an activation (whether or not it was delivered: the version is in force from now on): the keys of API key
 * Accounts that `next` no longer has (removed, or switched to role auth) are scheduled for deletion with a 7-day
 * recovery window; the keys of API key Accounts that `next` brings back (a roll back, or re-adding a code within the
 * window) are restored when they are scheduled for deletion. Failures are logged and audited, never fail the
 * activation: the router stops using a key whose Account is gone anyway, and a key can always be saved again.
 */
export async function syncAccountKeys(ctx: Ctx, prev: AccountsSection | undefined, next: AccountsSection | undefined): Promise<void> {
  const { deps } = ctx
  const prefix = deps.env.accountKeyPrefix
  if (!deps.accountKeys || !prefix) return
  const before = new Set((prev?.accounts ?? []).filter(isApiKeyAccount).map((a) => a.code))
  const after = new Set((next?.accounts ?? []).filter(isApiKeyAccount).map((a) => a.code))
  const step = async (code: string, op: 'retire' | 'restore') => {
    const target = `account:${code}`
    const name = accountKeySecretName(prefix, code)
    let done: 'restored' | 'restored-untagged' | 'none' | 'retired'
    try {
      // Only keys this path retired come back (PR #14 review N9): a key removed with DELETE (say, a leaked one) stays removed.
      done = op === 'retire' ? (await deps.accountKeys!.delete(name, KEY_RECOVERY_DAYS, 'activation'), 'retired') : await deps.accountKeys!.restore(name, 'activation')
    } catch (e) {
      deps.log({ kind: 'console-api-account-key-failed', op, account: code, error: errName(e) })
      await audit(ctx, { action: op === 'retire' ? 'account.key.delete' : 'account.key.set', target, summary: `account ${code}: key not ${op === 'retire' ? 'scheduled for deletion' : 'restored'}`, result: 'failed', errorCode: 'secrets-unavailable' }).catch(() => undefined)
      return
    }
    // Audited outside the try (review N8): a failed audit write never reads as a failed retire or restore.
    if (done === 'none') return
    await audit(ctx, op === 'retire'
      ? { action: 'account.key.delete', target, summary: `account ${code}: removed from the configuration; key scheduled for deletion (recoverable for ${KEY_RECOVERY_DAYS} days)` }
      : { action: 'account.key.set', target, summary: `account ${code}: back in the configuration; its key was restored from scheduled deletion${done === 'restored-untagged' ? ' (its retired-by tag could not be cleared)' : ''}` }).catch((e: unknown) => {
      deps.log({ kind: 'console-api-account-key-failed', op: `${op}-audit`, account: code, error: errName(e) })
    })
  }
  for (const code of before) if (!after.has(code)) await step(code, 'retire')
  for (const code of after) if (!before.has(code)) await step(code, 'restore')
}

export const accountHandlers = {
  'admin.accounts.get': async ({ deps }: Ctx) => {
    const doc = await activeDocument(deps)
    const section = doc?.accounts
    const body: AccountsView = {
      boundary: deps.env.accounts?.boundary ?? NO_ACCOUNT_BOUNDARY,
      home: { code: HOME_ACCOUNT_CODE, accountId: deps.env.accounts?.homeAccountId ?? '', region: deps.env.region, weight: homeWeightOf(section) },
      accounts: maskExternalIds({ accounts: section ?? { accounts: [] } }).accounts.accounts, // ExternalIds are write-only
      source: section ? 'document' : 'none',
      apiKeys: Boolean(deps.env.accounts?.apiKeys && deps.env.accountKeyPrefix && deps.accountKeys),
    }
    return { body }
  },
  /**
   * ADR 0009: what a key is and which account it names, without storing it (the page fills the account id from it).
   * Body { key }. Answers AccountKeyInfo; 400 bad-key for a non-Bedrock key; nothing is logged or audited but STS errors.
   */
  'admin.accounts.keyInfo': async (ctx: Ctx) => {
    keyStore(ctx.deps)
    const b = requireObject(jsonBody(ctx.event))
    for (const k of Object.keys(b)) if (k !== 'key') throw new HttpError(400, 'bad-request', `${k.slice(0, 40)}: unexpected key`)
    if (!accountKeyTextOk(b.key)) throw new HttpError(400, 'bad-request', ACCOUNT_KEY_TEXT_REQUIRED)
    const key = b.key
    const parsed = parseAccountKey(key)
    if (!parsed.ok) throw new HttpError(400, 'bad-key', `key: ${parsed.reason}`)
    const { accountId, source } = await keyAccountOf(ctx.deps, key, parsed)
    const body: AccountKeyInfo = { kind: parsed.kind, accountSource: source, ...(accountId !== undefined ? { accountId } : {}),
      ...(parsed.kind === 'short-term' ? { region: parsed.region, expiresAt: parsed.expiresAt } : {}) }
    return { body }
  },
  'admin.accounts.key.get': async (ctx: Ctx) => {
    const code = accountCode(ctx)
    const { store, prefix } = keyStore(ctx.deps)
    return { body: statusOf(await secrets(ctx, 'describe', code, () => store.status(accountKeySecretName(prefix, code)))) }
  },
  'admin.accounts.key.put': async (ctx: Ctx) => {
    const code = accountCode(ctx)
    const { store, prefix, accounts } = keyStore(ctx.deps)
    const doc = await checkedKey(ctx, requireObject(jsonBody(ctx.event)), accounts)
    // The Account in force under this code (if any) keeps its account and Region: its key may be rotated, never moved.
    const live = (await activeDocument(ctx.deps))?.accounts?.accounts.find((a) => a.code === code && isApiKeyAccount(a))
    if (live && (live.accountId !== doc.accountId || live.region !== doc.region)) {
      throw new HttpError(409, 'account-in-force', ACCOUNT_IN_FORCE)
    }
    const fp = keyFingerprint(doc.key)
    const tags = {
      [TAG_PREFIX]: ctx.deps.env.prefix, [KEY_TAGS.account]: code, [KEY_TAGS.kind]: doc.kind, [KEY_TAGS.last4]: doc.key.slice(-4),
      [KEY_TAGS.expires]: doc.expiresAt ?? 'none', [KEY_TAGS.accountId]: doc.accountId, [KEY_TAGS.region]: doc.region, [KEY_TAGS.retiredBy]: 'none',
    }
    const target = `account:${code}`
    let tagged: boolean
    try {
      ({ tagged } = await secrets(ctx, 'put', code, () => store.put(accountKeySecretName(prefix, code), JSON.stringify(doc), tags)))
    } catch (e) {
      await audit(ctx, { action: 'account.key.set', target, summary: `account ${code}: ${doc.kind} key ${fp} not stored`, result: 'failed', errorCode: 'secrets-unavailable' })
      throw e
    }
    // Stored, but the tags (what GET shows) may still describe the previous key: said so, never reported as not stored.
    if (!tagged) ctx.deps.log({ kind: 'console-api-account-key-failed', op: 'tag', account: code, error: 'tag-failed' })
    await audit(ctx, { action: 'account.key.set', target, summary: `account ${code}: ${doc.kind} key ${fp} stored${doc.expiresAt ? `, expires ${doc.expiresAt}` : ''}${tagged ? '' : ' (its status tags were not updated: save it again to refresh them)'}` })
    ctx.deps.log({ kind: 'console-api-account-key-set', account: code, keyKind: doc.kind, keyFingerprint: fp })
    const body: AccountKeyStatus = { set: true, updatedAt: doc.savedAt, last4: tags[KEY_TAGS.last4], kind: doc.kind, ...(doc.expiresAt ? { expiresAt: doc.expiresAt } : {}), accountId: doc.accountId, region: doc.region }
    return { body }
  },
  'admin.accounts.key.delete': async (ctx: Ctx) => {
    const code = accountCode(ctx)
    const { store, prefix } = keyStore(ctx.deps)
    const target = `account:${code}`
    try {
      await secrets(ctx, 'delete', code, () => store.delete(accountKeySecretName(prefix, code), KEY_RECOVERY_DAYS, 'delete'))
    } catch (e) {
      await audit(ctx, { action: 'account.key.delete', target, summary: `account ${code}: key not removed`, result: 'failed', errorCode: 'secrets-unavailable' })
      throw e
    }
    await audit(ctx, { action: 'account.key.delete', target, summary: `account ${code}: key removed (recoverable for ${KEY_RECOVERY_DAYS} days)` })
    const body: AccountKeyStatus = { set: false }
    return { body }
  },
} satisfies Record<string, Handler>
