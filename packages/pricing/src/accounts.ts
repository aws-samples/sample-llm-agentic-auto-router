// Bedrock Accounts (ADR 0006, 0007 as amended 2026-12-20): an Account is an AWS account in one Region through which the
// built-in Bedrock provider is reached. The deployment fixes the Account boundary (allowed account ids or Organization
// ids, a role-name prefix, allowed Regions); admins list concrete Accounts in the configuration document's `accounts`
// section, checked here against the boundary and the catalog. Pure and browser-safe: no I/O.
//
// The Home account (the deploy account in the deploy Region) is implicit: always present, code `home`, every model of
// the catalog that the deploy Region offers; the section may only set its weight (`homeWeight`, down to 0).
// An Account in the Home AWS account but another Region is signed by the task role itself (no role, no ExternalId).
// Any other Account names a role inside the boundary and an ExternalId; the router assumes it through STS. Or, with
// Account auth `apiKey` (ADR 0008; the deployment's -c mantleApiKeys=on), it has no role: the router calls Mantle's
// OpenAI dialects with a Bedrock API key the console stored write-only in Secrets Manager (account-keys.ts). With
// -c mantleApiKeyAccounts=any (ADR 0009; the boundary's `apiKeyAccounts: 'any'`) an API key Account may be in any AWS
// account but the Home one; its Region, and every role Account, stay inside the boundary.
import { isObject, serviceOf } from './catalog.ts'
import { CatalogError } from './errors.ts'
import type { Dialect, ModelPrice, PriceCatalog } from './types.ts'

/** The deployment's Account boundary (-c accountIds / accountOrgIds / accountRolePrefix / accountRegions). */
export interface AccountBoundary {
  /** Allowed AWS account ids (12 digits). The Home AWS account is always allowed. */
  accountIds: string[]
  /** Allowed Organization ids (`o-…`): any account of these may be an Account (IAM and the endpoints enforce it). */
  orgIds: string[]
  /** Role names an Account's role must start with (no path). Empty: no role can be assumed (other AWS accounts off). */
  rolePrefix: string
  /** Regions other than the deploy Region an Account may be in (each needs a private path to its bedrock-mantle). */
  regions: string[]
  /**
   * `any` (-c mantleApiKeyAccounts=any; ADR 0009): API key Accounts may be in any AWS account but the Home one (not
   * bounded by accountIds / orgIds; Regions still are). Absent = `boundary`: ADR 0008, inside the accounts above.
   */
  apiKeyAccounts?: 'any'
}

/** Where API key Accounts' accounts may be (ADR 0009): inside the boundary's accounts, or any but the Home one. */
export type ApiKeyAccountsMode = 'boundary' | 'any'
export const API_KEY_ACCOUNTS_MODES: readonly ApiKeyAccountsMode[] = ['boundary', 'any']
/** The boundary's API key Accounts mode (absent = `boundary`). */
export const apiKeyAccountsMode = (b: Pick<AccountBoundary, 'apiKeyAccounts'>): ApiKeyAccountsMode => (b.apiKeyAccounts === 'any' ? 'any' : 'boundary')

/** How the router authenticates to an Account (ADR 0008). Absent = `role`. */
export type AccountAuth = 'role' | 'apiKey'
export const ACCOUNT_AUTHS: readonly AccountAuth[] = ['role', 'apiKey']

export interface BedrockAccount {
  /** Short name used in logs and metrics (never the account id). */
  code: string
  accountId: string
  region: string
  /**
   * `role` (absent): the task role, or AssumeRole into `roleArn`. `apiKey`: a Bedrock API key in the secret
   * `<prefix>/accounts/<code>` (no roleArn, no ExternalId), Mantle OpenAI-dialect models only.
   */
  auth?: AccountAuth
  /** The role the router assumes; absent for an Account in the Home AWS account (the task role signs). */
  roleArn?: string
  /** STS ExternalId of `roleArn` (confused-deputy guard); required with a role, never logged. */
  externalId?: string
  enabled: boolean
  /** Selection weight (PR 4); 0 = never chosen. */
  weight: number
  /** The model ids this Account serves (a subset of the catalog). */
  models: string[]
}

/** The configuration document's `accounts` section. Absent = the Home account only, weight 100. */
export interface AccountsSection { homeWeight?: number; accounts: BedrockAccount[] }

export const HOME_ACCOUNT_CODE = 'home'
export const DEFAULT_ACCOUNT_WEIGHT = 100
export const ACCOUNT_LIMITS = { accounts: 20, models: 200, weight: 1000, regions: 8, orgIds: 10, accountIds: 50 } as const
export const ACCOUNT_CODE_PATTERN = /^[a-z][a-z0-9-]{0,31}$/
export const ACCOUNT_ID_PATTERN = /^\d{12}$/
export const ORG_ID_PATTERN = /^o-[a-z0-9]{10,32}$/
export const REGION_PATTERN = /^[a-z]{2}(-[a-z]+)+-\d$/
/** IAM role name characters (no path); the prefix must be a non-empty run of them. */
export const ROLE_NAME_PATTERN = /^[\w+=,.@-]{1,64}$/
/** STS ExternalId: 2-1224 characters of [\w+=,.@:/-]. */
export const EXTERNAL_ID_PATTERN = /^[\w+=,.@:/-]{2,1224}$/

/** No Accounts beyond the Home account may be configured. */
export const NO_ACCOUNT_BOUNDARY: AccountBoundary = { accountIds: [], orgIds: [], rolePrefix: '', regions: [] }

/** Validates a deploy-time boundary (router env ROUTER_ACCOUNT_BOUNDARY, console SSM parameter); throws CatalogError. */
export function validateAccountBoundary(value: unknown): AccountBoundary {
  if (!isObject(value)) throw new CatalogError('account boundary: not an object')
  const b = value as Partial<AccountBoundary>
  const errors: string[] = []
  for (const k of Object.keys(b)) if (!['accountIds', 'orgIds', 'rolePrefix', 'regions', 'apiKeyAccounts'].includes(k)) errors.push(`boundary.${k}: unknown field`)
  const list = (k: 'accountIds' | 'orgIds' | 'regions', re: RegExp, max: number) => {
    const v = b[k]
    if (!Array.isArray(v) || v.length > max || !v.every((x) => typeof x === 'string' && re.test(x)) || new Set(v).size !== v.length) errors.push(`boundary.${k}: up to ${max} distinct values matching ${re.source}`)
  }
  list('accountIds', ACCOUNT_ID_PATTERN, ACCOUNT_LIMITS.accountIds)
  list('orgIds', ORG_ID_PATTERN, ACCOUNT_LIMITS.orgIds)
  list('regions', REGION_PATTERN, ACCOUNT_LIMITS.regions)
  if (typeof b.rolePrefix !== 'string' || (b.rolePrefix !== '' && !/^[\w+=,.@-]{1,40}$/.test(b.rolePrefix))) errors.push('boundary.rolePrefix: empty, or 1-40 IAM role-name characters')
  if (b.apiKeyAccounts !== undefined && !API_KEY_ACCOUNTS_MODES.includes(b.apiKeyAccounts as ApiKeyAccountsMode)) errors.push(`boundary.apiKeyAccounts: ${API_KEY_ACCOUNTS_MODES.join(' | ')} (absent = boundary)`)
  if (errors.length > 0) throw new CatalogError(`invalid account boundary:\n- ${errors.join('\n- ')}`)
  // `boundary` is the default and is never written back, so a boundary without the mode serializes as before (ADR 0009).
  return { accountIds: [...b.accountIds!], orgIds: [...b.orgIds!], rolePrefix: b.rolePrefix!, regions: [...b.regions!], ...(apiKeyAccountsMode(b) === 'any' ? { apiKeyAccounts: 'any' as const } : {}) }
}

/** Whether the boundary admits Accounts in other AWS accounts (a role prefix and an account or Org list). */
export const allowsOtherAccounts = (b: AccountBoundary): boolean => b.rolePrefix !== '' && (b.accountIds.length > 0 || b.orgIds.length > 0)

/** The save-time refusal of a malformed account id (bad-request). */
export const ACCOUNT_ID_REQUIRED = 'accountId: the Account\'s 12-digit AWS account id required'
/**
 * Refusals for an API key Account's account and Region (the console's key route and accountsIssues, ADR 0008, 0009); the
 * account's is undefined when allowed. The Home account never holds one; with apiKeyAccounts `any` (ADR 0009) any other
 * account may; with an Organization boundary any other account may (the endpoint policy holds it to the Organization),
 * else only a listed one. The messages name the deploy setting to change.
 */
export function apiKeyAccountRefusal(b: AccountBoundary, homeAccountId: string, accountId: string): string | undefined {
  if (accountId === homeAccountId) return 'accountId: the Home AWS account cannot be an API key Account (its Accounts are signed by the task role)'
  if (apiKeyAccountsMode(b) === 'any' || b.orgIds.length > 0 || b.accountIds.includes(accountId)) return undefined
  return 'accountId: outside the Account boundary (add the account to the deploy setting accountIds and redeploy; accountOrgIds admits a whole Organization)'
}
/** An API key Account's Region: the deploy Region or one of the boundary's. */
export const apiKeyRegionAllowed = (b: AccountBoundary, deployRegion: string, region: unknown): region is string =>
  typeof region === 'string' && (region === deployRegion || b.regions.includes(region))
export const apiKeyRegionRefusal = (b: AccountBoundary, deployRegion: string): string =>
  `region: one of ${[deployRegion, ...b.regions].join(', ')} (add the Region to the deploy setting accountRegions and deploy its stacks)`

export interface AccountsContext {
  boundary: AccountBoundary
  /** The deploy account (the Home AWS account) and Region. */
  homeAccountId: string
  deployRegion: string
  /** The effective catalog; absent = model lists are checked for shape only. */
  catalog?: PriceCatalog
  /** The deployment allows API key Accounts (-c mantleApiKeys=on: the Mantle endpoints admit bearer calls; ADR 0008). */
  apiKeys?: boolean
  /**
   * Where a model the catalog no longer serves for an Account goes (not in it, not a Bedrock model, not offered in the
   * Account's Region). Absent: an issue (the console refuses the document). The router passes a warning sink, so a
   * catalog that drops a model never holds every new catalog back; the router then skips the model for that Account.
   */
  staleModel?: (warning: string) => void
}

/**
 * Whether `account` can serve `model` with the effective catalog entry `m`: it lists the model, and the catalog still
 * offers it there (a Bedrock model; outside the deploy Region a Mantle model of that Region; ADR 0007). The check
 * accountsIssues makes, for documents whose model lists the catalog has since moved past.
 */
export function accountServes(account: Pick<BedrockAccount, 'region' | 'models' | 'auth'>, model: string, m: ModelPrice | undefined, deployRegion: string): boolean {
  if (!account.models.includes(model) || m === undefined) return false
  if ((m.provider ?? 'bedrock') !== 'bedrock' || model.includes('/')) return false
  if (account.region !== deployRegion && serviceOf(m) !== 'mantle') return false
  if (isApiKeyAccount(account) && !apiKeyServable(m)) return false
  return modelRegions(m, deployRegion).includes(account.region)
}

/** An Account whose auth is a Bedrock API key (ADR 0008). */
export const isApiKeyAccount = (a: Pick<BedrockAccount, 'auth'>): boolean => a.auth === 'apiKey'

/** The dialects an API key Account serves: Mantle's OpenAI ones (`Authorization: Bearer`; ADR 0008). */
export const API_KEY_DIALECTS: readonly Dialect[] = ['openai-chat', 'openai-responses']

/** Whether an API key Account can serve a catalog entry: a Mantle model whose every dialect is an OpenAI one. */
export const apiKeyServable = (m: Pick<ModelPrice, 'service' | 'dialects'>): boolean =>
  serviceOf(m) === 'mantle' && m.dialects.length > 0 && m.dialects.every((d) => API_KEY_DIALECTS.includes(d))

/** The Regions where a catalog entry can be served: Mantle `regions`, else the catalog's (deploy) Region. */
export function modelRegions(m: Pick<ModelPrice, 'service' | 'regions'>, deployRegion: string): string[] {
  return serviceOf(m) === 'mantle' && m.regions?.length ? [...m.regions] : [deployRegion]
}

/** The role name of an IAM role ARN in `accountId` (no path), or undefined. */
export function roleNameOf(arn: string, accountId: string): string | undefined {
  const m = /^arn:aws(?:-[a-z]+)*:iam::(\d{12}):role\/([\w+=,.@-]{1,64})$/.exec(arn)
  return m && m[1] === accountId ? m[2] : undefined
}

/**
 * Every problem of an accounts section under `ctx` (schema, boundary, catalog); [] = valid. Messages start with
 * `accounts` and name the Account by code; they never carry an ExternalId.
 */
export function accountsIssues(section: unknown, ctx: AccountsContext): string[] {
  if (!isObject(section) || !Array.isArray(section.accounts)) return ['accounts: { homeWeight?, accounts: [...] } required']
  const issues: string[] = []
  for (const k of Object.keys(section)) if (k !== 'accounts' && k !== 'homeWeight') issues.push(`accounts.${k}: unknown field`)
  const w = section.homeWeight
  if (w !== undefined && (!Number.isInteger(w) || (w as number) < 0 || (w as number) > ACCOUNT_LIMITS.weight)) issues.push(`accounts.homeWeight: integer 0-${ACCOUNT_LIMITS.weight}`)
  const list = section.accounts as unknown[]
  if (list.length > ACCOUNT_LIMITS.accounts) issues.push(`accounts.accounts: at most ${ACCOUNT_LIMITS.accounts}`)
  const { boundary: b } = ctx
  const byId = new Map((ctx.catalog?.models ?? []).map((m) => [m.modelId, m]))
  const codes = new Set<string>()
  const places = new Set<string>([`${ctx.homeAccountId}/${ctx.deployRegion}`])
  list.forEach((raw, i) => {
    if (!isObject(raw)) { issues.push(`accounts.accounts[${i}]: object required`); return }
    const a = raw as Record<string, unknown>
    const name = typeof a.code === 'string' && ACCOUNT_CODE_PATTERN.test(a.code) ? a.code : undefined
    const at = `accounts.accounts[${i}]${name ? ` (${name})` : ''}`
    for (const k of Object.keys(a)) if (!['code', 'accountId', 'region', 'auth', 'roleArn', 'externalId', 'enabled', 'weight', 'models'].includes(k)) issues.push(`${at}.${k.slice(0, 40)}: unknown field`)
    if (a.auth !== undefined && !ACCOUNT_AUTHS.includes(a.auth as AccountAuth)) issues.push(`${at}.auth: ${ACCOUNT_AUTHS.join(' | ')} (absent = role)`)
    const apiKey = a.auth === 'apiKey'
    if (!name) issues.push(`${at}.code: ${ACCOUNT_CODE_PATTERN.source} required`)
    else if (name === HOME_ACCOUNT_CODE) issues.push(`${at}.code: '${HOME_ACCOUNT_CODE}' is the Home account (set its weight with homeWeight)`)
    else if (codes.has(name)) issues.push(`${at}.code: duplicate`)
    else codes.add(name)
    const acct = typeof a.accountId === 'string' && ACCOUNT_ID_PATTERN.test(a.accountId) ? a.accountId : undefined
    const region = typeof a.region === 'string' && REGION_PATTERN.test(a.region) ? a.region : undefined
    if (!acct) issues.push(`${at}.accountId: 12-digit AWS account id required`)
    if (!region) issues.push(`${at}.region: AWS Region required`)
    const home = acct === ctx.homeAccountId
    if (acct && region) {
      const place = `${acct}/${region}`
      if (place === `${ctx.homeAccountId}/${ctx.deployRegion}`) issues.push(`${at}: the Home account in the deploy Region is implicit (code '${HOME_ACCOUNT_CODE}')`)
      else if (places.has(place)) issues.push(`${at}: another Account already uses this account and Region`)
      places.add(place)
    }
    // An API key Account's Region and account are refused with the console key route's messages (apiKeyAccountRefusal,
    // apiKeyRegionRefusal: they name the deploy setting); a role Account's as before.
    if (region && !apiKey && region !== ctx.deployRegion && !b.regions.includes(region)) issues.push(`${at}.region: outside the Account boundary (allowed: ${[ctx.deployRegion, ...b.regions].join(', ')})`)
    if (region && apiKey && !apiKeyRegionAllowed(b, ctx.deployRegion, region)) issues.push(`${at}.${apiKeyRegionRefusal(b, ctx.deployRegion)}`)
    if (apiKey) {
      // ADR 0008: the Mantle endpoints admit bearer calls by account (aws:PrincipalAccount / aws:PrincipalOrgID), never
      // the Home AWS account's, and only with -c mantleApiKeys=on. ADR 0009: with apiKeyAccounts `any` they admit any
      // account, so only the Home AWS account is refused (its Region is checked above in both modes).
      if (!ctx.apiKeys) issues.push(`${at}.auth: this deployment allows no API key Accounts (-c mantleApiKeys=on)`)
      const refusal = acct ? apiKeyAccountRefusal(b, ctx.homeAccountId, acct) : undefined
      if (refusal) issues.push(`${at}.${refusal}`)
      if (a.roleArn !== undefined || a.externalId !== undefined) issues.push(`${at}: an API key Account has no roleArn and no externalId (its key is stored apart, write-only)`)
    } else if (acct && !home) {
      if (!allowsOtherAccounts(b)) issues.push(`${at}.accountId: this deployment allows no Accounts in other AWS accounts (Account boundary)`)
      else if (b.orgIds.length === 0 && !b.accountIds.includes(acct)) issues.push(`${at}.accountId: outside the Account boundary`)
    }
    if (apiKey) { /* no role: checked above */ } else if (home) {
      if (a.roleArn !== undefined || a.externalId !== undefined) issues.push(`${at}: an Account in the Home AWS account is signed by the task role (no roleArn, no externalId)`)
    } else if (acct) {
      const role = typeof a.roleArn === 'string' ? roleNameOf(a.roleArn, acct) : undefined
      if (!role) issues.push(`${at}.roleArn: arn:aws:iam::<accountId>:role/<name> of this Account's AWS account required`)
      else if (b.rolePrefix === '' || !role.startsWith(b.rolePrefix)) issues.push(`${at}.roleArn: the role name must start with the Account boundary's prefix '${b.rolePrefix}'`)
      if (typeof a.externalId !== 'string' || !EXTERNAL_ID_PATTERN.test(a.externalId)) issues.push(`${at}.externalId: 2-1224 characters of [A-Za-z0-9_+=,.@:/-] required`)
    }
    if (typeof a.enabled !== 'boolean') issues.push(`${at}.enabled: boolean required`)
    if (!Number.isInteger(a.weight) || (a.weight as number) < 0 || (a.weight as number) > ACCOUNT_LIMITS.weight) issues.push(`${at}.weight: integer 0-${ACCOUNT_LIMITS.weight}`)
    const models = a.models
    if (!Array.isArray(models) || models.length > ACCOUNT_LIMITS.models || !models.every((m) => typeof m === 'string' && m !== '' && m.length <= 200) || new Set(models).size !== models.length) {
      issues.push(`${at}.models: up to ${ACCOUNT_LIMITS.models} distinct model ids`)
      return
    }
    if (!ctx.catalog || !region) return
    const stale = (msg: string) => (ctx.staleModel ? ctx.staleModel(`${msg} (skipped for this Account)`) : issues.push(msg))
    for (const id of models as string[]) {
      const m = byId.get(id)
      const shown = id.slice(0, 80)
      if (!m) { stale(`${at}.models: '${shown}' is not in the catalog`); continue }
      if ((m.provider ?? 'bedrock') !== 'bedrock' || id.includes('/')) { stale(`${at}.models: '${shown}' is not a Bedrock model`); continue }
      // Outside the deploy Region the private path reaches bedrock-mantle only (ADR 0007): runtime models stay Home-Region.
      if (region !== ctx.deployRegion && serviceOf(m) !== 'mantle') stale(`${at}.models: '${shown}' is a bedrock-runtime model; an Account outside ${ctx.deployRegion} serves Mantle models only`)
      else if (!modelRegions(m, ctx.deployRegion).includes(region)) stale(`${at}.models: '${shown}' is not offered in ${region}`)
      else if (apiKey && !apiKeyServable(m)) stale(`${at}.models: '${shown}' is not a Mantle model of the OpenAI dialects only (an API key Account serves Chat Completions and Responses on Mantle)`)
    }
  })
  return issues
}

/** The section's Accounts as given (call accountsIssues first); absent section = none. */
export const accountsOf = (section: AccountsSection | undefined): BedrockAccount[] => section?.accounts ?? []
export const homeWeightOf = (section: AccountsSection | undefined): number => section?.homeWeight ?? DEFAULT_ACCOUNT_WEIGHT
