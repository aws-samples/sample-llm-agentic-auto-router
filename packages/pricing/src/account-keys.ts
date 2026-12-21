// Bedrock API keys of API key Accounts (ADR 0008). Pure and browser-safe: no I/O, no node: imports.
// - A long-term key (`ABSK…`) is an IAM service-specific credential; its account cannot be derived offline (we never
//   decode it), so only its shape is checked.
// - A short-term key (`bedrock-api-key-…`) is base64 of a SigV4 presigned URL (Action=CallWithBearerToken) without its
//   scheme: its Region, signing time, lifetime and access key id are in the query string. The access key id names the
//   account (sts:GetAccessKeyInfo; the console does that lookup).
// - The key is stored in the Secrets Manager secret `<prefix>/accounts/<code>` (accountKeySecretName) as a small JSON
//   document that binds it to the Account's account and Region; the configuration document never holds it.
// Nothing here returns or logs the key; parse results carry only what the console and the router need to decide.

export type AccountKeyKind = 'long-term' | 'short-term'
export const ACCOUNT_KEY_KINDS: readonly AccountKeyKind[] = ['long-term', 'short-term']

export const LONG_TERM_KEY_PREFIX = 'ABSK'
export const SHORT_TERM_KEY_PREFIX = 'bedrock-api-key-'
/** The longest key accepted (a short-term key with a session token is ~1.5-2.5 KB). */
export const ACCOUNT_KEY_MAX_CHARS = 8192
/** The save-time text check of a key, before its form is parsed; the refusal message never quotes the key. */
export const accountKeyTextOk = (key: unknown): key is string =>
  typeof key === 'string' && key.length > 0 && key.length <= ACCOUNT_KEY_MAX_CHARS && /^[\x21-\x7E]+$/.test(key)
export const ACCOUNT_KEY_TEXT_REQUIRED = `key: 1-${ACCOUNT_KEY_MAX_CHARS} printable ASCII characters without spaces required`
/** A short-term key lives at most 12 hours (AWS); a longer X-Amz-Expires is not a Bedrock key. */
export const SHORT_TERM_MAX_SECONDS = 12 * 3600
/** Alerts before a key expires (design): a short-term key 30 minutes before, a long-term key 7 days before. */
export const KEY_EXPIRY_ALERT_MS: Readonly<Record<AccountKeyKind, number>> = { 'short-term': 30 * 60_000, 'long-term': 7 * 24 * 3600_000 }

const LONG_TERM = /^ABSK[A-Za-z0-9+/=_-]{16,4096}$/
const BASE64 = /^[A-Za-z0-9+/_-]+={0,2}$/
const ACCESS_KEY_ID = /^(?:AKIA|ASIA)[A-Z0-9]{12,124}$/
const REGION = /^[a-z]{2}(-[a-z]+)+-\d$/

export type ParsedAccountKey =
  | { ok: true; kind: 'long-term' }
  | { ok: true; kind: 'short-term'; region: string; accessKeyId: string; signedAt: string; expiresAt: string }
  /** `reason` is a fixed phrase (never a piece of the key). */
  | { ok: false; reason: string }

const bad = (reason: string): ParsedAccountKey => ({ ok: false, reason })

/** Standard or URL-safe base64 → text; undefined when it is not base64 of printable ASCII. */
function base64Text(s: string): string | undefined {
  if (!BASE64.test(s)) return undefined
  let t: string
  try { t = atob(s.replace(/-/g, '+').replace(/_/g, '/')) } catch { return undefined }
  return /^[\x20-\x7e]+$/.test(t) ? t : undefined
}

/** `20261221T061500Z` → epoch ms, or NaN. */
function amzDate(v: string | null): number {
  const m = v ? /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(v) : null
  return m ? Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!, +m[6]!) : Number.NaN
}

/**
 * What a key is, from its text alone. A short-term key must decode to a CallWithBearerToken presigned URL with a
 * credential scope `<access key id>/<date>/<region>/bedrock/aws4_request`, a signing time and a lifetime of at most
 * 12 hours. A long-term key is checked for its prefix and alphabet only.
 */
export function parseAccountKey(key: string): ParsedAccountKey {
  if (typeof key !== 'string' || key.length === 0) return bad('empty')
  if (key.length > ACCOUNT_KEY_MAX_CHARS) return bad('too long')
  if (key.startsWith(LONG_TERM_KEY_PREFIX)) return LONG_TERM.test(key) ? { ok: true, kind: 'long-term' } : bad('not a long-term Bedrock API key (ABSK followed by base64)')
  if (!key.startsWith(SHORT_TERM_KEY_PREFIX)) return bad(`not a Bedrock API key (${LONG_TERM_KEY_PREFIX}… or ${SHORT_TERM_KEY_PREFIX}…)`)
  const text = base64Text(key.slice(SHORT_TERM_KEY_PREFIX.length))
  if (text === undefined) return bad('short-term key: not base64')
  let url: URL
  try { url = new URL(/^https?:\/\//.test(text) ? text : `https://${text}`) } catch { return bad('short-term key: not a presigned URL') }
  const q = url.searchParams
  if (q.get('Action') !== 'CallWithBearerToken') return bad('short-term key: not a CallWithBearerToken presigned URL')
  const scope = (q.get('X-Amz-Credential') ?? '').split('/')
  if (scope.length !== 5 || scope[3] !== 'bedrock' || scope[4] !== 'aws4_request') return bad('short-term key: no bedrock credential scope')
  const [accessKeyId, , region] = scope as [string, string, string]
  if (!ACCESS_KEY_ID.test(accessKeyId)) return bad('short-term key: no access key id')
  if (!REGION.test(region)) return bad('short-term key: no Region')
  const signed = amzDate(q.get('X-Amz-Date'))
  const life = Number(q.get('X-Amz-Expires'))
  if (!Number.isFinite(signed)) return bad('short-term key: no signing time')
  if (!Number.isInteger(life) || life <= 0 || life > SHORT_TERM_MAX_SECONDS) return bad('short-term key: lifetime missing or above 12 hours')
  return { ok: true, kind: 'short-term', region, accessKeyId, signedAt: new Date(signed).toISOString(), expiresAt: new Date(signed + life * 1000).toISOString() }
}

/**
 * The account a long-term key names, when its text shows one: `ABSK` + base64 of `<alias>:<secret>`, where IAM's
 * service credential alias ends in `-at-<account id>`. Undefined when the key does not decode to that shape. The shape
 * is not documented and nothing verifies it: ADR 0008 used it only to refuse a mismatch; since ADR 0009 the console
 * also takes the Account's account id from it (a label and the stored key's binding, not a security control).
 */
export function longTermKeyAccount(key: string): string | undefined {
  if (!LONG_TERM.test(key)) return undefined
  const text = base64Text(key.slice(LONG_TERM_KEY_PREFIX.length))
  const m = text === undefined ? null : /^[^:]*-at-(\d{12}):/.exec(text)
  return m ? m[1] : undefined
}

/** The secret of an API key Account: `<prefix>/accounts/<code>` (codes are ACCOUNT_CODE_PATTERN, so the name is safe). */
export function accountKeySecretName(prefix: string, code: string): string {
  if (!/^[A-Za-z0-9/_+=.@-]{1,200}$/.test(prefix) || prefix.endsWith('/')) throw new Error('account key secret prefix: letters, digits, /_+=.@- and no trailing /')
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(code)) throw new Error('account code: [a-z][a-z0-9-]{0,31}')
  return `${prefix}/accounts/${code}`
}

/**
 * The SecretString of `<prefix>/accounts/<code>` (version 1). The key is bound to the account and Region it was
 * checked against: the router uses it only for an Account with the same ones. `expiresAt`: a short-term key's decoded
 * expiry, or the admin's date for a long-term key (absent = no expiry).
 */
export interface AccountKeySecret {
  v: 1
  key: string
  kind: AccountKeyKind
  accountId: string
  region: string
  expiresAt?: string
  savedAt: string
}

/** Parses and checks a SecretString; throws an Error with a fixed message (never the key) when it is not one. */
export function parseAccountKeySecret(text: string): AccountKeySecret {
  let v: unknown
  try { v = JSON.parse(text) } catch { throw new Error('account key secret: not JSON') }
  const o = v as Partial<AccountKeySecret> | null
  if (!o || typeof o !== 'object' || o.v !== 1) throw new Error('account key secret: version 1 required')
  if (typeof o.key !== 'string' || !ACCOUNT_KEY_KINDS.includes(o.kind as AccountKeyKind)) throw new Error('account key secret: key and kind required')
  const parsed = parseAccountKey(o.key)
  if (!parsed.ok || parsed.kind !== o.kind) throw new Error('account key secret: the key is not a Bedrock API key of its kind')
  if (typeof o.accountId !== 'string' || !/^\d{12}$/.test(o.accountId) || typeof o.region !== 'string' || !REGION.test(o.region)) throw new Error('account key secret: accountId and region required')
  if (o.expiresAt !== undefined && (typeof o.expiresAt !== 'string' || !Number.isFinite(Date.parse(o.expiresAt)))) throw new Error('account key secret: expiresAt must be a date')
  if (typeof o.savedAt !== 'string' || !Number.isFinite(Date.parse(o.savedAt))) throw new Error('account key secret: savedAt required')
  // A short-term key's expiry is its own, whatever the document says.
  const expiresAt = parsed.kind === 'short-term' ? parsed.expiresAt : o.expiresAt
  return { v: 1, key: o.key, kind: o.kind as AccountKeyKind, accountId: o.accountId, region: o.region, ...(expiresAt !== undefined ? { expiresAt } : {}), savedAt: o.savedAt }
}
