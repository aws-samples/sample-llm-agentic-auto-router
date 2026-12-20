// Bedrock Accounts in the router (ADR 0006, 0007): which Account serves a request, and how its calls are signed.
// - The Home account (the deploy account in the deploy Region) and Accounts in the Home AWS account but another Region
//   are signed with the task role's own credentials, for that Region.
// - An Account in another AWS account is signed with temporary credentials from STS AssumeRole (with its ExternalId),
//   called through the Region's STS interface endpoint and signed by the task role. They are cached per Account and
//   refreshed REFRESH_MARGIN_MS before they expire; a role chain is capped at one hour, so DurationSeconds is 3600.
// - PR 3 picks the first Account that serves the model (the Home account first); weighted, sticky selection with
//   cooldowns is PR 4. Logs and errors carry the Account code and error codes only: never account ids, ARNs or the
//   ExternalId.
import { createHash } from 'node:crypto'
import { accountServes, HOME_ACCOUNT_CODE, homeWeightOf, modelRegions, type AccountsSection, type BedrockAccount, type ModelPrice } from '@auto-router/pricing'
import { createSigV4Signer, forward, type Signer } from './forward.ts'

export type BedrockSigningName = 'bedrock' | 'bedrock-mantle'
export interface AwsCredentials { accessKeyId: string; secretAccessKey: string; sessionToken?: string; expiration?: Date }
export type CredentialProvider = () => Promise<AwsCredentials>

/** STS caps a chained role session (task role → Account role) at one hour. */
export const ROLE_SESSION_SECONDS = 3600
/** Refresh assumed credentials this long before they expire (requests in flight keep their signature). */
export const REFRESH_MARGIN_MS = 5 * 60_000
const STS_TIMEOUT_MS = 5000
/**
 * A failed AssumeRole is remembered this long (plus up to the same again, jittered) per Account: callers get the same
 * error without a new STS call, so a wrong ExternalId or a deleted role does not cost every request an STS round trip.
 */
export const FAILURE_CACHE_MS = 30_000

/** An AssumeRole failure: an STS error code (from the response) or a network code. Never the message. */
export class AccountCredentialsError extends Error {
  readonly code: string
  constructor(code: string) { super(`account credentials: ${code}`); this.name = 'AccountCredentialsError'; this.code = code }
}

const xmlField = (xml: string, tag: string): string | undefined => new RegExp(`<${tag}>([^<]*)</${tag}>`).exec(xml)?.[1]

/**
 * Credentials of `account`'s role through STS AssumeRole (Query API, POST to `stsUrl`, signed by `stsSigner` with the
 * task role), cached until REFRESH_MARGIN_MS before they expire. Concurrent callers share one call.
 */
export function assumeRoleCredentials(account: Pick<BedrockAccount, 'code' | 'roleArn' | 'externalId'>,
  o: { stsUrl: URL; stsSigner: Signer; fetchImpl?: typeof fetch; now?: () => number; random?: () => number }): CredentialProvider {
  const now = o.now ?? Date.now
  const random = o.random ?? Math.random
  let cached: AwsCredentials | undefined
  let inflight: Promise<AwsCredentials> | undefined
  let failed: { error: AccountCredentialsError; untilMs: number } | undefined
  const fetchOnce = async (): Promise<AwsCredentials> => {
    const body = new URLSearchParams({
      Action: 'AssumeRole', Version: '2011-06-15', RoleArn: account.roleArn ?? '', RoleSessionName: `llmar-${account.code}`.slice(0, 64),
      ExternalId: account.externalId ?? '', DurationSeconds: String(ROLE_SESSION_SECONDS),
    }).toString()
    let res: Response
    try {
      res = await forward({ url: o.stsUrl, body: Buffer.from(body, 'utf8'), signer: o.stsSigner, signal: AbortSignal.timeout(STS_TIMEOUT_MS),
        headers: { 'content-type': 'application/x-www-form-urlencoded; charset=utf-8', accept: 'text/xml' }, ...(o.fetchImpl ? { fetchImpl: o.fetchImpl } : {}) })
    } catch { throw new AccountCredentialsError('sts-network') }
    const text = await res.text().catch(() => '')
    if (res.status !== 200) {
      const code = (xmlField(text, 'Code') ?? `http-${res.status}`).replace(/[^A-Za-z0-9-]/g, '').slice(0, 60) || `http-${res.status}`
      throw new AccountCredentialsError(code)
    }
    const accessKeyId = xmlField(text, 'AccessKeyId')
    const secretAccessKey = xmlField(text, 'SecretAccessKey')
    const sessionToken = xmlField(text, 'SessionToken')
    const exp = Date.parse(xmlField(text, 'Expiration') ?? '')
    if (!accessKeyId || !secretAccessKey || !sessionToken || !Number.isFinite(exp)) throw new AccountCredentialsError('sts-malformed')
    return { accessKeyId, secretAccessKey, sessionToken, expiration: new Date(exp) }
  }
  return async () => {
    if (cached?.expiration && cached.expiration.getTime() - REFRESH_MARGIN_MS > now()) return cached
    if (failed && failed.untilMs > now()) throw failed.error
    inflight ??= fetchOnce().then((c) => { cached = c; failed = undefined; return c }, (e: unknown) => {
      const error = e instanceof AccountCredentialsError ? e : new AccountCredentialsError('sts-error')
      failed = { error, untilMs: now() + FAILURE_CACHE_MS + Math.floor(random() * FAILURE_CACHE_MS) }
      throw error
    }).finally(() => { inflight = undefined })
    return inflight
  }
}

/** What serves a request: an Account code, its Region, and (for another AWS account) the Account itself. */
export interface AccountChoice { code: string; region: string; account?: BedrockAccount; fallback?: true }

/**
 * The Account for `model` (PR 3: the first that serves it). The Home account serves every catalog model its Region
 * offers, unless its weight is 0; then the first enabled Account with a weight above 0 that lists the model. With none,
 * a Home account at weight 0 that offers the model still serves it (`fallback`), so a weight of 0 never takes a model
 * offline. Undefined: no Account can serve the model (e.g. a Mantle model of another Region without an Account there).
 */
export function pickAccount(model: string, entry: ModelPrice | undefined, section: AccountsSection | undefined, deployRegion: string): AccountChoice | undefined {
  // A model without a catalog entry (e.g. a hard-locked lineage's model that left the catalog) is a bedrock-runtime id:
  // the Home account serves it, as before Accounts.
  const homeServes = entry === undefined || modelRegions(entry, deployRegion).includes(deployRegion)
  if (homeServes && homeWeightOf(section) > 0) return { code: HOME_ACCOUNT_CODE, region: deployRegion }
  const a = (section?.accounts ?? []).find((x) => x.enabled && x.weight > 0 && accountServes(x, model, entry, deployRegion))
  if (a) return { code: a.code, region: a.region, account: a }
  return homeServes ? { code: HOME_ACCOUNT_CODE, region: deployRegion, fallback: true } : undefined
}

export interface AccountSignerOptions {
  /** The deploy Region and the Home AWS account. */
  region: string
  homeAccountId: string
  /** The task role's credentials (default provider chain). */
  credentials?: CredentialProvider
  /** STS in the deploy Region (through its interface endpoint): https://sts.<region>.amazonaws.com. */
  stsUrl: URL
  fetchImpl?: typeof fetch
  now?: () => number
}

/** Signers per Account and signing name: the task role's for the Home AWS account, assumed credentials otherwise. */
export interface AccountSigners {
  signerFor(choice: AccountChoice, service: BedrockSigningName): Signer
  /** Drops the signers and credential caches of Accounts no longer in the active document (or edited since). */
  retain?(accounts: readonly BedrockAccount[]): void
}

/** The cache key of an Account's credentials: a hash of what changes them (never the ExternalId itself in a key). */
const credentialKey = (a: Pick<BedrockAccount, 'code' | 'roleArn' | 'externalId'>): string =>
  createHash('sha256').update(`${a.code}\u0000${a.roleArn ?? ''}\u0000${a.externalId ?? ''}`).digest('base64url')

export function createAccountSigners(o: AccountSignerOptions): AccountSigners {
  const signers = new Map<string, Signer>()
  const creds = new Map<string, CredentialProvider>()
  const stsSigner = createSigV4Signer(o.region, o.credentials as never, 'sts')
  return {
    signerFor(choice, service) {
      const a = choice.account
      const own = a === undefined || a.accountId === o.homeAccountId
      // Keyed by a hash of everything that changes the credentials, so an edited role or ExternalId gets a fresh cache.
      const ck = own ? 'own' : credentialKey(a)
      const key = `${ck}|${choice.region}|${service}`
      let s = signers.get(key)
      if (!s) {
        let c: CredentialProvider | undefined = o.credentials
        if (!own) {
          c = creds.get(ck)
          if (!c) { c = assumeRoleCredentials(a, { stsUrl: o.stsUrl, stsSigner, ...(o.fetchImpl ? { fetchImpl: o.fetchImpl } : {}), ...(o.now ? { now: o.now } : {}) }); creds.set(ck, c) }
        }
        s = createSigV4Signer(choice.region, c as never, service)
        signers.set(key, s)
      }
      return s
    },
    retain(accounts) {
      const keep = new Set(['own', ...accounts.filter((a) => a.accountId !== o.homeAccountId).map(credentialKey)])
      for (const k of creds.keys()) if (!keep.has(k)) creds.delete(k)
      for (const k of signers.keys()) if (!keep.has(k.split('|', 1)[0] as string)) signers.delete(k)
    },
  }
}
