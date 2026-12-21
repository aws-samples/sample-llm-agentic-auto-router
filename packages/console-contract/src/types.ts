// Console API contract (admin-console design v1 §2.4). Types only: console-api (handlers) and console-web (SPA and its
// mock API) both implement these shapes. Every route answers JSON; errors are ApiErrorBody with a stable code.
//
// Conventions
// - Money is list-price USD as a JSON number, unrounded (the API may round to 6 decimals). Never an invoice amount.
// - Days are UTC calendar days 'YYYY-MM-DD'; timestamps are ISO 8601 UTC strings.
// - A principal key is 'user:<sub>', 'client:<clientId>' or 'none' (unattributed). Members never receive another
//   principal's key, name or totals: /api/me/* derives the principal from the verified token.
// - No prompt, card or output text exists in any response. Ids, codes and numbers only (plus admin-visible
//   member names and e-mail addresses resolved from Cognito by the console API).

export type Tier = 'fast' | 'standard' | 'frontier'
export type Dialect = 'anthropic-messages' | 'openai-chat' | 'openai-responses'
export type CacheTtl = '5m' | '30m' | '1h' | '12h'
export type Role = 'admin' | 'member'
export type RouterMode = 'observe' | 'auto'
export type IdentityMode = 'off' | 'observe' | 'require'
export type PrincipalKind = 'user' | 'client' | 'none'
/** 'user:<sub>' | 'client:<clientId>' | 'none' */
export type PrincipalKey = string
export type StatusClass = '2xx' | '4xx' | '5xx' | '499'
export type Baseline = 'static' | 'standard' | 'frontier' | 'observe-default'
export type DecisionAction = 'initialize' | 'retain' | 'switch' | 'pin'
export type DecisionPoint =
  | 'pinned' | 'hard-lock-tool-loop' | 'hard-lock-response-chain' | 'hard-lock-state'
  | 'session-start' | 'subagent-start' | 'idle-expired' | 'compaction' | 'user-turn' | 'failover'
  | 'task-start' | 'prefix-reset'
export type MissReason = 'model_changed' | 'ttl_expired' | 'prefix_changed' | 'unknown'
export type AssessmentStatus = 'ok' | 'unavailable' | 'timeout' | 'error' | 'invalid'
export type RecordKind = 'model' | 'rejected' | 'error'

// ---------------------------------------------------------------------------------------------------- errors

export interface ApiErrorBody {
  error: {
    code: ErrorCode | (string & {})
    /** English developer text; the UI shows its own copy for known codes. */
    message: string
    /** The console API request id (for support), not a router reqId. */
    requestId?: string
    /** validation-failed: the issues; the UI lists them. */
    issues?: ValidationIssue[]
    /** A machine reason for some codes; identity-keys-not-loaded: an IdentityKeysReason. */
    reason?: string
  }
}

/** Stable error codes. Adding a code is compatible; renaming one is not. */
export type ErrorCode =
  | 'unauthorized'            // 401: missing / invalid token (normally the JWT authorizer answers first)
  | 'forbidden'               // 403: valid token, route needs another group
  | 'not-found'               // 404: also for another principal's reqId or session (ids cannot be probed)
  | 'bad-request'             // 400: malformed query or body
  | 'validation-failed'       // 422: config or settings document invalid (issues[])
  | 'config-version-moved'    // 409: optimistic lock: someone activated another version first
  | 'disruptive-unconfirmed'  // 409: activation moves sessions and confirmDisruptive was not set
  | 'outside-universe'        // 422: a model outside the deployment's allowed model universe
  | 'email-exists'            // 409
  | 'invite-failed'           // 502: Cognito refused (message carries the Cognito error code)
  | 'cannot-disable-self'     // 409
  | 'last-admin'              // 409: would leave no admin
  | 'not-disabled'            // 409: delete needs a disabled member / client
  | 'gateway-unavailable'     // 502: AgentCore control API error
  | 'metrics-unavailable'     // 502: CloudWatch error
  | 'delivery-failed'         // 502: writing config/active.json to S3 failed; admin.config.redeliver repeats it
  | 'provider-dns-sync-failed' // 502: nat-dns (ADR 0003): the DNS Firewall provider list could not be updated, so nothing was activated (or delivered)
  | 'identity-delivery-failed' // 502: writing identity/blocks.json or principals.json failed; admin.identity.republish
  | 'rate-limited'            // 429
  | 'internal'                // 500
  | 'identity-keys-not-loaded' // 422: identity require refused until every running task reports its signing keys (reason: IdentityKeysReason)
  | 'config-unavailable'      // 503: no active console version and config/baked.json unreadable, or ACTIVE names a missing version
  | 'translate-unavailable'   // 503: admin.config.translateRules: translation is off, or the model failed or timed out (20 s)
  // ---- dynamic catalog (C3): admin.models.* and admin.catalog.*
  | 'catalog-unavailable'     // 503: the dynamic catalog is not deployed (no refresh/grant function), catalog/models.json is absent, or no catalog can be read
  | 'conflict'                // 409: catalog/models.json or catalog/current.json changed during the write twice in a row; reload and retry
  | 'model-not-confirmable'   // 409: confirm refused (checkConfirmable); issues[] carry the problems, rule = their code (needs-price, unclassified, retired, metadata)
  | 'model-state'             // 409: admin.models.unconfirm of a retired or unclassified model (discovery owns those states)
  | 'model-exists'            // 409: admin.models.add: the id is already in catalog/models.json or a curated exclusion
  | 'model-not-offered'       // 422: admin.models.add: the published catalog's capture snapshot (before any publish: the newest one) does not offer the id in this Region
  | 'snapshot-unavailable'    // 503: admin.models.add: no capture snapshot yet, the published catalog's snapshot is missing or invalid, or the published catalog cannot be read (run a refresh)
  | 'rollback-unavailable'    // 409: admin.catalog.rollback: no older version in the pointer history, or the target is not in it
  | 'invoke-failed'           // 502: the refresh or grant function could not be invoked; the models.json change (if any) is kept
  | 'lane-binding-invalid'    // 422 (ADR 0004): a member or client binding names no sealed lane of the effective policy, or identity is not 'require'
  | 'lane-binding-identity'   // 422 (ADR 0004): config.activate would leave identity below 'require' while callers are bound to lanes
  | 'model-in-policy'         // 409: admin.models.unconfirm of a model the active or deploy-time configuration uses (pool model, failover, observe default, assessor model)
  | 'catalog-held'            // 409: admin.models.confirm while the catalog is held after a rollback (resume with admin.catalog.refresh resumeAfterRollback first)
  | 'rollback-invalid'        // 409: admin.catalog.rollback: the configuration in force does not validate against the target version (issues[])
  // ---- console-managed providers (ADR 0002): admin.providers.key.*
  | 'provider-keys-unavailable' // 503: the deployment gives the console no provider secret prefix (PROVIDER_SECRET_PREFIX), so it cannot store keys
  | 'account-keys-unavailable' // 503: the deployment allows no API key Accounts (-c mantleApiKeys=on; ADR 0008), so it cannot store their keys
  | 'account-outside-boundary' // 400: an API key Account's Region or account is outside the Account boundary (the message names the deploy setting to change: accountIds / accountOrgIds, or accountRegions), or its account is the Home AWS account (the message says so)
  | 'bad-key' // 400: not a Bedrock API key (ABSK… or bedrock-api-key-…); the message never quotes it
  | 'key-region-mismatch' // 400: a short-term key made in another Region than the Account's
  | 'key-expired' // 400: a short-term key that has already expired
  | 'key-account-mismatch' // 400: a key whose account (sts:GetAccessKeyInfo, or a long-term key's alias) is not the one given
  | 'account-in-force' // 409: a key for an API key Account in force whose account or Region differs from that Account's (ADR 0009)
  | 'sts-unavailable' // 502: sts:GetAccessKeyInfo failed (its error code only)
  | 'secrets-unavailable'     // 502: Secrets Manager refused or failed (message carries its error name, never a key)

export interface ValidationIssue {
  /** JSON pointer into the submitted document ('/policy/pools/openai-chat/models/0/model'), '' for the root. */
  path: string
  /** Validator text, English, shown verbatim as "Router detail". */
  message: string
  code?: 'schema' | 'catalog' | 'universe' | 'assessor' | 'access' | 'identity' | 'providers' | 'accounts'
  /** The validator's specific code (e.g. validateAssessorSettings 'pack-version-drift'). */
  rule?: string
}

// ---------------------------------------------------------------------------------------------------- shared shapes

export interface CatalogRef {
  region: string
  version: string
  /**
   * Dynamic catalog (C3): 'bucket' = the config bucket's current catalog (catalog/current.json), 'bundled' = the
   * catalog shipped for the Region (no catalog objects yet, or the bucket's could not be read). Absent from older APIs.
   */
  source?: 'bucket' | 'bundled'
}

export interface TokenClasses {
  uncached: number
  cacheRead: number
  cacheWrite: Partial<Record<CacheTtl, number>>
  output: number
  /** Of which reasoning (already inside output). */
  reasoning: number
}

export interface CostClasses { input: number; cacheRead: number; cacheWrite: number; output: number; total: number }

/** Per-principal tier limit (design 0.16). */
export interface Cap { maxTier?: Tier; allowPins?: string[] }

/** Spend against a budget = ΣA + ΣX (actual plus assessor cost) for the UTC month (design §2.3a). */
export interface Budget {
  monthlyUsd: number
  /** Soft alert at this fraction of monthlyUsd (0..1). */
  alertAt: number
  /** Router answers 429 budget-exceeded above the budget (bound: ingest delay + 30 s). */
  hardStop: boolean
}

export interface BudgetStatus extends Budget { spentUsd: number; month: string }

/** Admin views only: how a principal is shown. Members only ever see themselves ('You'). */
export interface CallerRef {
  key: PrincipalKey
  kind: PrincipalKind
  name?: string
  email?: string
  /** The member or client was deleted; records remain. */
  deleted?: true
}

export interface Page<T> { items: T[]; nextCursor?: string }

/** Whether the latest S3 object reached the router's bucket (config/active.json or identity/*.json, design §2.3a). */
export type DeliveryState = 'delivered' | 'pending' | 'notDelivered'
export interface Delivery { state: DeliveryState; at?: string; errorCode?: string }

/** Common range query: UTC days, inclusive. */
export interface DayRange { from: string; to: string }

// ---------------------------------------------------------------------------------------------------- /api/me/profile

// ---------------------------------------------------------------------------------------------------- effective config
// 0d-effective-config.md: per section, effective = active document ?? baked (config/baked.json). Never a guessed
// default: when the baked document cannot be read, a baked-sourced value is 'unknown' (value absent).

/** `providers` (ADR 0002) is optional in a document: absent = the deploy-time registry (providersFile), if any. */
export type ConfigSectionName = 'policy' | 'identity' | 'assessor' | 'access' | 'providers'
export type SettingSource = 'document' | 'baked' | 'unknown'
/** One effective setting. `version`: the config version for 'document', the baked version ("0-baked.<sha8>") for 'baked'. */
export interface EffectiveSetting<T> { value?: T; source: SettingSource; version?: string }
export interface EffectiveSettings {
  identityMode: EffectiveSetting<IdentityMode>
  routerMode: EffectiveSetting<RouterMode>
  policyVersion: EffectiveSetting<string>
  assessorMode: EffectiveSetting<'off' | 'observe' | 'auto'>
  assessorPack: EffectiveSetting<string>
  assessorModel: EffectiveSetting<string>
}
/** The latest router `kind:"config"` line of one task: what it really runs (0d §3). */
export interface ReportedConfig {
  task: string
  at: string
  configVersion?: string
  effective?: { identityMode?: string; assessorMode?: string; policyVersion?: string; mode?: string }
  sources?: Partial<Record<ConfigSectionName, 'document' | 'baked'>>
  /** Every reported value equals the configured one; absent when not comparable (configured value unknown). */
  matches?: boolean
}

/** Why identity keys do not count as loaded, in this order: no state line ≤ 15 min; fewer reporting than running tasks
 * (or the running count unreadable); a task without identity configured; a task with identity but no keys loaded. */
export type IdentityKeysReason = 'no-fresh-task' | 'partial' | 'not-configured' | 'task-without-keys'
export interface IdentityKeysState {
  loaded: boolean
  /** Absent when loaded. */
  reason?: IdentityKeysReason
  /** Tasks with a state line in the last 15 min. */
  fresh: number
  /** ECS runningCount of the router service (absent when it could not be read). */
  running?: number
  /** Fresh tasks reporting identityKeys configured and loaded. */
  withKeys: number
  /** The first offending fresh task (not-configured / task-without-keys). */
  task?: string
}

export interface DeploymentInfo {
  prefix: string
  region: string
  /** Effective router mode ('unknown' when the baked document is unreadable and no document sets it). */
  mode: RouterMode | 'unknown'
  /** Effective identity mode; never a guessed 'off' (0d-effective-config). */
  identityMode: IdentityMode | 'unknown'
  /** Always set by console-api (optional until the mock API fills it). */
  effective?: EffectiveSettings
  catalog: CatalogRef
  retentionDays: number
  rollupDays: number
  defaultBaseline: Baseline
  /** Ingest lag behind the router; the UI shows "data delayed" above 300 s. */
  ingestLagSeconds?: number
  /** Latest record time ingested ("Records up to …"). */
  dataAsOf?: string
}

/** ADR 0004: a caller's lane binding as the caller sees it: the lane and its models per dialect. */
export interface LaneBinding { name: string; models: Partial<Record<Dialect, string[]>> }

export interface Profile {
  principal: PrincipalKey
  username: string
  name?: string
  email?: string
  role: Role
  /** Raw Cognito groups from the token (admin, member). */
  groups: string[]
  budget?: BudgetStatus
  tierLimit?: Cap
  /** ADR 0004: the caller is bound to this sealed lane: every request is served by its models only. */
  lane?: LaneBinding
  /** First request ever attributed to this caller; absent → first sign-in lands on Get started. */
  firstRequestAt?: string
  deployment: DeploymentInfo
}

// ---------------------------------------------------------------------------------------------------- usage

/** 'lane' (ADR 0004): the lane a request was served in, '-' outside lanes; in 'tier', a lane row is `lane:<name>`. */
export type UsageDimension = 'model' | 'tier' | 'dialect' | 'day' | 'caller' | 'lane'

/** Query of GET /api/me/usage and /api/admin/usage. 'caller' dimension and filter: admin only (else 400). */
export interface UsageQuery extends DayRange {
  groupBy?: UsageDimension                // default 'model'
  /** Daily chart series dimension. */
  stackBy?: Exclude<UsageDimension, 'day'> // default 'model'
  caller?: PrincipalKey[]
  model?: string[]
  tier?: Tier[]
  dialect?: Dialect[]
  status?: StatusClass[]
}

export interface UsageRow {
  key: string
  /** Admin, caller dimension: display data for key. */
  caller?: CallerRef
  requests: number
  errors: number
  tokens: TokenClasses
  cost: CostClasses
  /** cache read ÷ prompt tokens; absent when no prompt tokens. */
  hitRate?: number
  longContextRequests: number
  unmetered: Unmetered
}

/** Calls whose stream ended before usage arrived: never part of cost (4f §1.3). */
export interface Unmetered { count: number; upperBoundUsd: number; partial: boolean }

export interface DailyPoint { day: string; series: string; costUsd: number; tokens: TokenClasses }

export interface UsageReport {
  range: DayRange
  catalog: CatalogRef
  groupBy: UsageDimension
  stackBy: Exclude<UsageDimension, 'day'>
  rows: UsageRow[]
  totals: UsageRow
  daily: DailyPoint[]
  /** Admin, caller dimension: display data for every caller key in rows/daily. */
  callers?: CallerRef[]
  dataAsOf?: string
}

// ---------------------------------------------------------------------------------------------------- savings
// GET /api/me/usage?view=savings and /api/admin/usage?view=savings (same route, design §2.4). Figures per 0d §1.

export interface SavingsQuery extends DayRange {
  view: 'savings'
  baseline?: Baseline       // default: deployment default
  groupBy?: Exclude<UsageDimension, 'tier' | 'day'>
  caller?: PrincipalKey[]
  dialect?: Dialect[]
}

export interface SavingsFigures {
  requests: number
  /** Actual list-price spend ΣA. */
  A: number
  /** Baseline ΣB_K. */
  B: number
  /** Routing effect ΣR = B − A*. */
  R: number
  /** Switch penalty ΣS = A − A* on routing switches. */
  S: number
  /** Assessor overhead ΣX. */
  X: number
  /** Net saving ΣN = B − A − X = R − S − X (signed). */
  N: number
  /** N ÷ B; absent when B = 0. */
  rate?: number
}

export interface SavingsRow extends SavingsFigures { key: string; caller?: CallerRef }

export interface TierMatrixCell { from: Tier; to: Tier; n: number; R: number }

export interface SavingsBlock {
  kpis: SavingsFigures
  matrix: TierMatrixCell[]
  daily: Array<{ day: string; N: number }>
  rows: SavingsRow[]
}

export interface SavingsReport extends SavingsBlock {
  range: DayRange
  catalog: CatalogRef
  baseline: Baseline
  mode: RouterMode
  /** Prompt-cache saving ΣCnet (separate KPI, not a routing effect). */
  promptCacheSaving: number
  /** A − A* on non-routing switches (failover, policy-forced, client). Informational; not in N. */
  otherColdCost: number
  /** Requests a tier limit forced down (design 0.16): not a routing saving. */
  capped: { requests: number; A: number; B: number }
  /** ADR 0004: requests served in lanes and their spend; outside every savings figure. Absent when none. */
  lanes?: { requests: number; spendUsd: number }
  unmetered: Unmetered
  /**
   * Tier baselines ('standard', 'frontier') only: dialects in the range whose pool in force has no model of that
   * tier. The ingest then prices B on the nearest tier's model (`model`, `tier`), the one listed here; without any
   * model their requests have no B (see `baselineMissing`). Absent when every dialect has the tier.
   */
  baselineFallback?: Array<{ dialect: Dialect; model?: string; tier?: Tier }>
  /** Requests in the range with no price on this baseline (no baseline model, or over its context window): not in N. */
  baselineMissing?: number
  /** Observe mode only: repricing at decision.projected (indicative). */
  projected?: SavingsBlock & { differing: number }
  /**
   * Observe mode only: repricing at decision.projectedAssessed, the model auto would serve if the assessor's proposals
   * were applied (indicative). Covers `kpis.requests` of `total` projected requests (same baseline); the rest (records
   * without the field, models the catalog cannot price) are left out, never priced as `projected`. Absent until a
   * record in the range carries the field.
   */
  projectedAssessed?: SavingsBlock & {
    /** Requests whose assessed model differs from the served model. */
    differing: number
    /** Requests whose assessed model differs from decision.projected (the proposal changes auto's choice). */
    changed: number
    /** Requests in the projection (`projected.kpis.requests`): covered + left out. */
    total: number
  }
  callers?: CallerRef[]
}

// ---------------------------------------------------------------------------------------------------- records

export interface RecordQuery {
  /** ISO timestamps (inclusive from, exclusive to). */
  from: string
  to: string
  caller?: PrincipalKey[]   // admin only
  session?: string
  dialect?: Dialect[]
  action?: DecisionAction[]
  point?: DecisionPoint[]
  model?: string[]
  tier?: Tier[]
  /** ADR 0004: records of these lanes only. */
  lane?: string[]
  status?: StatusClass[]
  mode?: RouterMode
  assessor?: boolean
  failover?: boolean
  /** 'any' or a reason. */
  miss?: MissReason | 'any'
  wouldChooseDiffers?: boolean
  cursor?: string
  limit?: number            // default 50, max 200
}

/** One row of the Decisions list and the session timeline. */
export interface RecordSummary {
  ts: string
  reqId: string
  kind: RecordKind
  status: number
  caller?: CallerRef        // admin only
  session?: string
  lineage?: string
  dialect?: Dialect
  /** Known alias or model id, else 'other'. */
  requested?: string
  action?: DecisionAction
  point?: DecisionPoint
  mode?: RouterMode
  servedModel?: string
  tier?: Tier
  wouldChoose?: string
  promptTokens?: number
  outputTokens?: number
  costUsd?: number
  hitRate?: number
  /** Request-level error code ('identity-blocked', 'budget-exceeded', 'access-cap', 'pin-not-allowed', …). */
  errorCode?: string
  /**
   * A client's side call: 'thread-title' = the Codex TUI's title request (router ≥ 2026-11-22), 'auto-review' = a Codex
   * guardian review of an approval request (router ≥ 2026-12-10).
   */
  sideCall?: 'thread-title' | 'auto-review'
  /** ADR 0004: the lane the request was served in, else the caller's binding (e.g. on a refusal). */
  lane?: string
  flags: {
    failover?: true
    miss?: MissReason
    assessor?: Tier | 'no-opinion'
    hint?: true
    aborted?: true
    unmetered?: true
    capped?: true
    switch?: true
  }
  /** Cache bar: read / write / uncached tokens. */
  bar?: { read: number; write: number; uncached: number }
}

/**
 * Query of GET …/records/{reqId}: both optional hints from the list row. A record whose ts or owner differs answers
 * 404, like an unknown one. `caller` is admin only (a member's own principal comes from the token).
 */
export interface RecordLookup { ts?: string; caller?: PrincipalKey }

/** The assessor's task facts as the router logs them (codes only: account.ts AssessorFacts). */
export interface AssessorFacts { editsCode?: boolean; scope?: string; specification?: string; depth?: string; priorFailures?: number }

export interface AssessorRecord {
  id: string
  mode: RouterMode
  autoRules: 'pack' | 'all'
  status: AssessmentStatus
  packVersion?: string
  tier?: Tier
  proposedTier?: Tier
  confidence?: number
  threshold?: number
  basis?: string[]
  /** Rule ids the model judged as matched (router ≥ 2026-11-17): shows both sides of a `conflict` outcome. */
  matched?: string[]
  /** The model's task facts as codes (enums, a flag, a count; router ≥ 2026-11-17). */
  facts?: AssessorFacts
  outcome?: string
  latencyMs: number
  costUsd?: number
  called?: boolean
  applied: boolean
  cached?: true
  /** Observe mode: the consultation ran in the background and did not delay the request (decideMs leaves it out). */
  deferred?: true
  /** The tier came from the lineage's earlier (held) opinion; this turn's consultation gave none. */
  held?: true
  guard?: string
  /** Tiers a held opinion may stand in with (deploy setting; [] = none; absent on records before 2026-11-17). */
  holdTiers?: Tier[]
  // ---- Admin rules (task 11-18): only on fresh consultations with admin rules configured. Ids, hashes and tiers only;
  // the rule text is in the config document of `configVersion`.
  /** `sha256(admin section)[:12]`: with packVersion, the prompt this consultation used. */
  rulesVersion?: string
  /** Every configured admin rule id → its rule hash (`sha256(id|tier|instruction)[:8]`). Matched ones are in `matched`, acting ones in `basis`. */
  custom?: Record<string, string>
  /** Admin rule ids the model did not judge (counted as not matched). */
  customMissing?: string[]
  /** The tier with every admin rule acting (observe ones as if on), when it differs from `proposedTier`. */
  shadowTier?: Tier
  /** The card's lineage kind: admin rules never raise a sub-agent's tier. */
  lineageKind?: 'root' | 'subagent'
  /** The lineage's held opinion before this turn: its tier and the admin rule ids that produced it. */
  prev?: { tier: Tier; mark?: string[] }
}

/** Full stored record (GET …/records/{reqId}): the router log line's fields plus ingest additions. */
export interface RecordDetail extends RecordSummary {
  identity?: 'verified' | 'missing' | `invalid:${string}`
  requestedLength?: number
  stream?: boolean
  bodyBytes?: number
  hints?: string[]
  sanitized?: string[]
  /** OpenAI shapes: the Bedrock service tier that served the request (a code as logged; absent = default). */
  serviceTier?: string
  clientAborted?: boolean
  /** The client marked this request as its own compaction call (Codex; router ≥ 2026-11-18). */
  compactionRequest?: true
  decision?: {
    action: DecisionAction
    point: DecisionPoint
    mode: RouterMode
    model: string
    /** Raw '<code>: <text>' (router detail, untranslated). */
    reason: string
    /** parseReason output stored by ingest (73 §3.1). */
    code?: string
    variant?: string
    source?: string
    reasonFlags?: string[]
    policyVersion: string
    wouldChoose?: string
    projected?: { model: string; switch: boolean }
    /** Observe mode: the model auto would serve with the assessor's proposal applied (router log field, optional). */
    projectedAssessed?: { model: string; switch: boolean }
    estimate?: { stayUsd: number; switchUsd: number; horizonCalls: number }
  }
  configVersion?: string
  catalogVersion?: string
  servedDiffers?: true
  switchedFrom?: { model: string; warmTokens: number }
  failoverDetail?: { from: string; to: string; status: number | string }
  tierLimit?: { from: string; to: string; maxTier?: Tier }
  usage?: {
    uncachedInputTokens: number
    cacheReadTokens: number
    cacheWriteTokens: Partial<Record<CacheTtl, number>>
    outputTokens: number
    reasoningTokens?: number
    promptTokens: number
  }
  /** `tierUnpriced`: served at a service tier the catalog has no price for (priced at the base price). */
  cost?: CostClasses & { tier: 'base' | 'long'; tierUnpriced?: true }
  unmeteredBound?: { upperBoundUsd: number; partial: boolean }
  missDetail?: { reason: MissReason; expectedTokens: number; readTokens: number }
  assessorDetail?: AssessorRecord
  timing?: { bodyReadMs?: number; decideMs?: number; overheadMs?: number; upstreamTtfbMs?: number; durationMs?: number }
}

/** kind is derived from the lineage's first decision point when known (design §2.3a), else absent. */
export interface SessionLineage { lineage: string; kind?: 'root' | 'subagent'; requests: number }

export interface SessionDetail {
  session: string
  caller?: CallerRef
  first: string
  last: string
  requests: number
  lineages: SessionLineage[]
  models: string[]
  switches: number
  misses: number
  failovers: number
  costUsd: number
  hitRate?: number
  /** Last request within the live window: new requests appear after the ingest delay. */
  live: boolean
  items: RecordSummary[]
}

export interface LatestResponse {
  /** The caller's latest request in the last 10 minutes. */
  record?: Pick<RecordSummary, 'ts' | 'reqId' | 'dialect' | 'requested' | 'servedModel' | 'status' | 'errorCode'>
}

// ---------------------------------------------------------------------------------------------------- /api/me/setup

export interface PoolView { dialect: Dialect; defaultTier: Tier; tiers: Array<{ tier: Tier; models: string[] }> }

/** `llmar configure --from` input (17's tools/llmar KEYS). No secrets: the cli client is public. */
export interface ConfigureJson {
  schemaVersion: 1
  region?: string
  cognitoDomain: string
  /** Explicit endpoints; llmar derives them from cognitoDomain when absent. */
  authorizeEndpoint?: string
  tokenEndpoint?: string
  revokeEndpoint?: string
  clientId: string
  scope: string
  /** 1–10 registered ports (1024–65535). */
  redirectPorts: number[]
  codexOauthPort?: number
  gatewayUrl?: string
  /** Header the identity token rides in (default x-api-key; null: none). */
  identityHeader?: string | null
  refreshDays?: number
}

export interface SetupInfo {
  gatewayUrl?: string
  inferenceUrl?: string
  cognitoDomain?: string
  tokenEndpoint?: string
  authorizeEndpoint?: string
  /** The public `cli` app client (no secret). */
  clientId?: string
  scope?: string
  /** Registered loopback callback ports of the `cli` client (http://127.0.0.1:<port>/callback). */
  redirectPorts?: number[]
  codexOauthPort?: number
  /** The non-secret block for `llmar configure --from '<json>'` (17 §3, 4f §6.3). */
  configureJson?: ConfigureJson
  mode: RouterMode | 'unknown'
  identityMode: IdentityMode | 'unknown'
  /** Always set by console-api (optional until the mock API fills it). */
  effective?: EffectiveSettings
  observeDefaults: Partial<Record<Dialect, string>>
  /** `lane:<name>` targets: lanes (ADR 0004; every lane has `auto:<lane>`). */
  aliases: Record<string, Tier | 'default' | `lane:${string}`>
  /** Filtered to the caller's tier limit. */
  pools: PoolView[]
  tierLimit?: Cap
  /** ADR 0004: the caller's lane binding (then `pools` is empty: the lane's models serve every request). */
  lane?: LaneBinding
  budget?: BudgetStatus
  refreshDays: number
  /** Request headers the gateway forwards (README "Endpoints and headers", incl. x-api-key). */
  forwardedHeaders?: string[]
  /** Names of values the deployment is missing (admin sees them; member sees a generic message). */
  missing?: string[]
}

// ---------------------------------------------------------------------------------------------------- members

export type MemberStatus = 'active' | 'invited' | 'disabled'

export interface Member {
  id: string                // Cognito sub
  username: string
  name?: string
  email: string
  role: Role
  status: MemberStatus
  mfa: 'enrolled' | 'not-enrolled'
  createdAt: string
  lastRequestAt?: string
  costThisMonthUsd: number
  budget?: Budget
  tierLimit?: Cap
  /** ADR 0004: the sealed lane every request of the member is served in. */
  lane?: string
  /** A change (disable, enable, role, limit) waits for the router's next poll. */
  applying?: true
}

/** GET /api/admin/members: the list plus the delivery state of identity/principals.json and blocks.json. */
export interface MembersResponse { items: Member[]; identity: Delivery }

export interface MemberDetail extends Member {
  history: Array<{ ts: string; status: MemberStatus | 'role'; by?: string; detail?: string }>
  sessions: Array<{ session: string; last: string; requests: number; costUsd: number }>
  budgetStatus?: BudgetStatus
}

export interface InviteRequest { email: string; name: string; role: Role; budget?: Budget; tierLimit?: Cap; lane?: string }
/** `lane`: a sealed lane of the effective policy, under identity require (422 lane-binding-invalid otherwise); null unbinds. */
export interface MemberPatch { role?: Role; budget?: Budget | null; tierLimit?: Cap | null; lane?: string | null }
/** No reset-mfa: the user pool has MFA off (user decision 2026-11-08). */
export type MemberAction = 'resend-invite' | 'disable' | 'enable' | 'sign-out'
export interface ActionRequest<A extends string> { action: A }

// ---------------------------------------------------------------------------------------------------- service clients

export interface ServiceClient {
  id: string                // Cognito app client id
  name: string
  description?: string
  status: 'active' | 'disabled'
  createdAt: string
  lastUsedAt?: string
  costThisMonthUsd: number
  scope: string
  budget?: Budget
  tierLimit?: Cap
  /** ADR 0004: the sealed lane every request of the client is served in. */
  lane?: string
}

export interface CreateClientRequest { name: string; description?: string; budget?: Budget; tierLimit?: Cap; lane?: string }
export interface ClientsResponse { items: ServiceClient[]; identity: Delivery }

/** The secret is returned once, on create and on rotate, and never stored by the console. */
export interface ClientSecretResponse { client: ServiceClient; secret: string; tokenEndpoint: string; scope: string }
export interface ClientPatch { name?: string; description?: string; budget?: Budget | null; tierLimit?: Cap | null; lane?: string | null }
export type ClientAction = 'rotate-secret' | 'disable' | 'enable'

// ---------------------------------------------------------------------------------------------------- config

/** Principal groups for tier limits (design 0.16). Members are admin | member; service clients are service. */
export type GroupName = 'admin' | 'member' | 'service'

/** observe: judged and recorded, never changes the served tier; act: takes part in the mapping like a pack rule. */
export type CustomRuleState = 'observe' | 'act'

/**
 * An admin-written assessor rule (task 11-18; @auto-router/assessor/custom CustomRule). Judged in the same assessor
 * call as the pack's rules. id `x-<slug>` (CUSTOM_RULE_ID_RE), single-line instruction of 1–600 characters, at most
 * MAX_CUSTOM_RULES per document. Never raises a sub-agent's tier.
 */
export interface CustomRuleView {
  id: string
  /** Exactly one of tier and lane (ADR 0004: a lane rule sends matching conversations into a lane, best effort). */
  tier?: Tier
  lane?: string
  instruction: string
  state: CustomRuleState
}

/** The assessor block when active: every field present (73 A1, router/settings ActiveAssessorSettings). */
export interface ActiveAssessorSettings {
  mode: 'observe' | 'auto'
  pack: string
  /** The pack's version when saved (the console fills it); checked against the running image's packs. */
  packVersion?: string
  model: string
  threshold: number
  timeoutMs: number
  autoRules: 'pack' | 'all'
  /** Admin rules (task 11-18). Absent or empty = the pack-only assessor. Kept with mode 'off' like the other fields. */
  customRules?: CustomRuleView[]
}

/** One shape: with mode 'off' the other fields are kept (off → observe restores them) and may be absent. */
export type AssessorSettingsDoc = ActiveAssessorSettings | ({ mode: 'off' } & Partial<Omit<ActiveAssessorSettings, 'mode'>>)

/** Group defaults only; per-principal limits live in identity/principals.json (PrincipalEntry). */
export interface AccessBlock { groups: Partial<Record<GroupName, Cap>> }

/** identity/principals.json: "<kind>:<id>" → entry (written by the console, read by the router). */
export interface PrincipalEntry { group?: GroupName; cap?: Cap }

/**
 * config/active.json (design v1 §2.1; router/settings validateConfigDocument). `version` is "<n>-<compact ISO time>",
 * e.g. "3-20261108T031500Z" (the router rejects other forms); order versions by n, never by string compare.
 * `policy` is the router policy document (core PolicyInput).
 */
export interface ConfigDocument {
  schemaVersion: 1
  version: string
  policy: Record<string, unknown>
  assessor?: AssessorSettingsDoc
  identity?: { mode: IdentityMode }
  access: AccessBlock
  /**
   * The provider registry (ADR 0002): providers other than Bedrock and their models. Absent = the deploy-time registry
   * (providersFile) applies; `{ providers: [] }` = none. Pools may reference its models as `<id>/<upstreamModel>`.
   */
  providers?: ProvidersSectionDoc
  /**
   * Bedrock Accounts (ADR 0006, 0007): Accounts beside the implicit Home account (the deploy account in the deploy
   * Region), and the Home account's weight. Absent = the Home account only, weight 100.
   */
  accounts?: AccountsSectionDoc
}

// ---------------------------------------------------------------------------------------------------- Bedrock accounts
// Mirrors @auto-router/pricing BedrockAccount / AccountsSection (accountsIssues is the validator).

export interface BedrockAccountDoc {
  /** Short name shown in logs and metrics instead of the account id. */
  code: string
  accountId: string
  region: string
  /** Account auth (ADR 0008): `role` (absent) or `apiKey` (a Bedrock API key, stored apart; Mantle OpenAI dialects). */
  auth?: 'role' | 'apiKey'
  /** The role the router assumes; absent for an Account in the Home AWS account (the task role signs) and for `apiKey`. */
  roleArn?: string
  externalId?: string
  enabled: boolean
  weight: number
  models: string[]
}
export interface AccountsSectionDoc { homeWeight?: number; accounts: BedrockAccountDoc[] }

/**
 * The deployment's Account boundary (a deploy decision, read-only in the console). `apiKeyAccounts: 'any'`
 * (-c mantleApiKeyAccounts=any; ADR 0009): API key Accounts may be in any AWS account but the Home one; absent = inside
 * the boundary's accounts.
 */
export interface AccountBoundaryView { accountIds: string[]; orgIds: string[]; rolePrefix: string; regions: string[]; apiKeyAccounts?: 'any' }

/** GET /api/admin/accounts: the Accounts in force and what they are checked against. */
export interface AccountsView {
  boundary: AccountBoundaryView
  /** The Home account: the deploy account in the deploy Region; it serves every catalog model its Region offers. */
  home: { code: 'home'; accountId: string; region: string; weight: number }
  accounts: BedrockAccountDoc[]
  /** Where the section came from: the active document, or none (Home only). */
  source: 'document' | 'none'
  /** The deployment allows API key Accounts and their keys can be stored (-c mantleApiKeys=on; ADR 0008). */
  apiKeys: boolean
}

/**
 * GET/PUT /api/admin/accounts/:code/key: what the console knows about an API key Account's key, never the key. `last4`:
 * its last 4 characters; `kind`: a short-term key is temporary; `expiresAt`: its decoded expiry, or the date the admin
 * entered for a long-term key (absent = none); `accountId` / `region`: what the key was checked against (the router
 * uses it only for an Account with the same ones).
 */
export interface AccountKeyStatus {
  set: boolean
  updatedAt?: string
  last4?: string
  kind?: 'long-term' | 'short-term'
  expiresAt?: string
  accountId?: string
  region?: string
}
/**
 * PUT /api/admin/accounts/:code/key body: the key (write-only), the account and Region of the Account it is for (the
 * Account may be a draft), and for a long-term key an optional expiry date (ISO 8601, in the future). `accountId`
 * (ADR 0009): needed only when the key names no account (a long-term key without the alias suffix); given and named
 * different is refused (key-account-mismatch). The answer's accountId is the one the key was stored for.
 */
export interface AccountKeyRequest { key: string; accountId?: string; region: string; expiresAt?: string }
/**
 * POST /api/admin/accounts/key-info (ADR 0009): what a pasted key is, never stored. `accountSource`: `sts`
 * (sts:GetAccessKeyInfo on a short-term key's access key id), `alias` (a long-term key's alias ends in
 * `-at-<account id>`; undocumented, unverified) or `none` (the admin types the account id). A short-term key also
 * carries its Region and expiry.
 */
export interface AccountKeyInfo {
  kind: 'long-term' | 'short-term'
  accountId?: string
  accountSource: 'sts' | 'alias' | 'none'
  region?: string
  expiresAt?: string
}

// ---------------------------------------------------------------------------------------------------- provider registry
// Mirrors @auto-router/pricing ProviderDef (validateRegistry, providersIssues are the validators; this package has no
// runtime dependencies). A section holds no secret values: `managed` keys live in Secrets Manager.

export interface ProvidersSectionDoc { providers: ProviderDefDoc[] }

export type ProviderSecretRef =
  /** The key the console writes (`<prefix>/providers/<id>`, PUT /api/admin/providers/:id/key). */
  | { managed: true }
  /** A deployer's secret from providersFile; the console cannot add new ones. */
  | { arn: string; field?: string }
  /** Local runs with a loopback baseUrl only. */
  | { env: string }

export type ProviderAuthDoc =
  | { scheme: 'none' }
  | { scheme: 'bearer' | 'header'; header?: string; secret: ProviderSecretRef }

export interface UsdPerMTokDoc { input: number; output: number; cacheRead: number; cacheWrite: Partial<Record<CacheTtl, number>> }

export interface ProviderModelDoc {
  upstreamModel: string
  family: 'claude' | 'gpt' | 'kimi' | 'glm' | 'nova' | 'other'
  tier: Tier
  dialects: Dialect[]
  contextWindow: number
  price: UsdPerMTokDoc
  longContext?: { aboveTokens: number; price: UsdPerMTokDoc }
  cache: { mode: 'explicit' | 'implicit' | 'both' | 'none'; minTokens: number; ttls: CacheTtl[]; defaultTtl: CacheTtl }
  notes?: string
}

export interface ProviderDefDoc {
  /** ^[a-z0-9][a-z0-9-]{0,31}$, never 'bedrock'. */
  id: string
  /** https (http for a loopback host only); no trailing '/'. Must lie inside the deployment's egress boundary. */
  baseUrl: string
  paths?: Partial<Record<Dialect, string>>
  auth: ProviderAuthDoc
  headerTimeoutMs?: { stream?: number; nonStream?: number }
  quirks?: { anthropicBetaDeny?: string[]; forwardOpenaiBeta?: boolean; usage?: { cacheReadTokens?: string; cacheWriteTokens?: string } }
  models: ProviderModelDoc[]
}

/** Where a deployment lets prompts go to providers other than Bedrock (deploy-time; the network enforces it). */
export interface EgressBoundaryView {
  mode: 'none' | 'private' | 'firewall' | 'nat-dns' | 'bring-your-own'
  /** Lowercase hostname patterns: exact, or `*.example.com` (not the apex). */
  hosts: string[]
  /** IPv4 CIDRs. */
  cidrs: string[]
}

/**
 * GET/PUT/DELETE /api/admin/providers/:id/key. Never the key itself: whether one is stored and when it last changed
 * (Secrets Manager DescribeSecret; a key pending deletion counts as not set).
 */
export interface ProviderKeyStatus { set: boolean; updatedAt?: string }
/** PUT /api/admin/providers/:id/key body: the key, write-only (printable, 1-4096 characters). */
export interface ProviderKeyRequest { key: string }

export interface ConfigVersionMeta {
  version: string
  n: number
  author: string
  createdAt: string
  comment: string
  /** Top-level sections that differ from the previous version. */
  changed: string[]
  /** This version restored an older one. */
  rollbackOf?: string
}

export interface RouterConfigState {
  status: 'active' | 'pending' | 'rejected'
  /** Every running task reports the identity signing keys (JWKS) loaded; Require is refused until then. */
  identityKeysLoaded?: boolean
  /** How identityKeysLoaded was decided (0d-effective-config §7), from the router state lines. */
  identityKeys?: IdentityKeysState
  /** The version the router last reported (kind: "config" line). */
  reportedVersion?: string
  since?: string
  issues?: string[]
}

/**
 * GET /api/admin/providers: the provider registry in force (ADR 0002: the effective document's providers section),
 * for display. Hosts only: no paths, auth headers or secret references. Editing goes through the config document.
 */
export interface ProviderRegistryView {
  /** Registry version; absent when the deployment has no providers. */
  version?: string
  providers: ProviderView[]
  /**
   * ADR 0002: where the registry in force comes from: the active document's providers section, or the deploy-time
   * registry (config/baked.json, else the legacy providers/active.json). Absent from older APIs.
   */
  source?: 'document' | 'baked'
  /** The deployment's egress boundary (read-only; `mode: 'none'` = no providers other than Bedrock). Absent from older APIs. */
  boundary?: EgressBoundaryView
  /** The console can store provider keys (the deployment gave it a secret prefix). Absent from older APIs. */
  managedKeys?: boolean
}
export interface ProviderView {
  id: string
  /** Host (and port) of the base URL. */
  host: string
  auth: 'none' | 'bearer' | 'header'
  /** Union of the models' dialects. */
  dialects: Dialect[]
  models: ProviderModelView[]
}
export interface ProviderModelView {
  /** Router model id: `<provider>/<upstreamModel>`. */
  modelId: string
  upstreamModel: string
  family: string
  tier: Tier
  dialects: Dialect[]
  contextWindow: number
  /** USD per 1M tokens. */
  price: { input: number; output: number; cacheRead: number }
  cacheMode: 'explicit' | 'implicit' | 'both' | 'none'
}

export interface CatalogModelView {
  modelId: string; tier: Tier; dialects: Dialect[]; contextWindow: number
  /** A provider registry model (`<provider>/<upstream model>`): its provider id. Absent = Bedrock. */
  provider?: string
  /** List price, USD per 1M input / output tokens (catalog price.input / price.output). */
  price?: { input: number; output: number }
  /** The Bedrock service tier the router asks for on OpenAI-compatible APIs when the client sends none (absent = default). */
  serviceTier?: ServiceTierView
  /** The Bedrock service the model is called on: 'mantle' (absent = runtime), and a Mantle model's route prefix. */
  service?: 'runtime' | 'mantle'
  pathPrefix?: '/v1' | '/openai/v1'
}

export interface ConfigState {
  active: ConfigVersionMeta & { document: ConfigDocument }
  /**
   * The saved draft, ExternalIds masked. `externalIdChanges`: codes of the Accounts whose ExternalId the draft changes
   * (masked, the change cannot be seen otherwise); absent when none.
   */
  draft?: { document: ConfigDocument; author: string; updatedAt: string; baseVersion: string; externalIdChanges?: string[] }
  router: RouterConfigState
  /** config/active.json delivery (S3 put); notDelivered → admin.config.redeliver. */
  delivery: Delivery
  /**
   * Models routing may use: the allowed model universe (deploy parameter allowedModelUniverse, granted Bedrock models)
   * plus every provider registry model (deploy parameter providersFile; outside the IAM universe by design).
   */
  universe: string[]
  /** The catalog in force; `models` includes the registry models (with `provider`). */
  catalog: CatalogRef & { models: CatalogModelView[] }
  /**
   * Effective configuration (0d-effective-config §4): per-section sources, the settings, and the complete effective
   * document a new draft starts from (absent while a section is unknown).
   */
  effective?: EffectiveSettings & {
    sources: Record<ConfigSectionName, SettingSource>; document?: ConfigDocument; bakedVersion?: string
    /**
     * ADR 0002: the deploy-time provider registry (config/baked.json's providers, else the legacy providers/active.json),
     * absent when the deployment has none. `document.providers` is set only when the active document has the section:
     * a draft that leaves providers alone keeps "absent = deploy-time registry"; the Providers editor starts from this.
     */
    bakedProviders?: ProvidersSectionDoc
  }
  /** Latest config line per router task (last 7 days), newest first. */
  reported?: ReportedConfig[]
  /** The model admin.config.translateRules calls (deploy parameter rulesModel); absent when translation is off. */
  rulesTranslator?: { model: string }
}

/** A policy rule as the console edits it (core PolicyRule): every condition present must match; first match wins. */
export interface PolicyRuleView {
  id: string
  when: {
    /** 'subagent': the lineage started at a sub-agent start; 'root' otherwise. */
    lineageKind?: 'root' | 'subagent'
    minPromptTokens?: number
    maxPromptTokens?: number
    /** Requested model names: exact, or a prefix ending in '*'. */
    requestedModel?: string[]
    agentId?: string[]
    templateFamily?: string[]
    /**
     * Client-declared permission modes (core: a non-empty array of WHEN_TOKEN_RE codes, any of them). Detectable: 'plan'
     * and 'auto'; default, acceptEdits, bypassPermissions and dontAsk send no field.
     */
    permissionMode?: string[]
    /**
     * Client-declared reasoning effort: low | medium | high | xhigh | max (Anthropic output_config.effort, which Claude
     * Code sends on every request, high by default; OpenAI Responses reasoning.effort, which Codex sends only when set).
     */
    effort?: string[]
  }
  /** Exactly one of tier and lane (ADR 0004: a rule may send matching requests into a lane). */
  tier?: Tier
  lane?: string
}

export interface TranslateRulesRequest {
  /** 1–500 characters. */
  text: string
  locale: 'en' | 'zh-CN'
}
export type UnsupportedReason =
  /** Depends on what the task is about (only the assessor reads task content). */
  | 'task-content'
  /** No rule condition expresses it (e.g. time of day, user names). */
  | 'no-condition'
  /** More than one reading; the admin should rephrase. */
  | 'ambiguous'
  /** The model proposed a rule that failed validation. */
  | 'invalid'
/**
 * A proposed admin assessor rule (task 11-18): the content-based part of a sentence, as an English single-line
 * instruction for an assessor that sees only the task card. The console adds it in observe state with a free id.
 */
export interface TranslatedAssessorRule {
  /** The words of the sentence it comes from, in the request's language. */
  source: string
  /** Exactly one of tier and lane (ADR 0004). */
  tier?: Tier
  lane?: string
  /** 1–600 characters, one line. */
  instruction: string
}
export interface TranslateRulesResponse {
  /** Validated by core; ids 'nl-1', 'nl-2', … (the client renames on clashes with existing rules). */
  rules: PolicyRuleView[]
  /** Admin assessor rules for the parts about task content (≤ 3; absent from older console-api versions). */
  assessorRules?: TranslatedAssessorRule[]
  /** ADR 0004: a proposed rule targets a sealed lane: rules are best effort; only a member binding keeps a caller inside it. */
  sealedLaneRule?: true
  /** Parts of the sentence that became no rule; `text` quotes the part, in the request's language. */
  unsupported: Array<{ text: string; reason: UnsupportedReason }>
  model: string
  costUsd: number
  latencyMs: number
}

export interface SaveDraftRequest { document: ConfigDocument; baseVersion: string }
export interface ValidateRequest { document: ConfigDocument }

export type SwapSeverity = 'info' | 'warn' | 'disruptive'

/**
 * core policySwapEffects(prev, next, catalog) (@auto-router/core/policy, design 0.9). 'disruptive' only for removals
 * that fail at once (alias, pool, pinnable model); activation then needs confirmDisruptive.
 */
export interface SwapEffect {
  effect:
    | 'mode' | 'pool-added' | 'pool-removed' | 'model-added' | 'model-removed' | 'pin-removed' | 'tier-remap' | 'default-tier'
    | 'rules' | 'alias-added' | 'alias-removed' | 'alias-retargeted' | 'observe-default' | 'failover' | 'user-turn'
    | 'session-tier' | 'portability-loosened' | 'portability-tightened' | 'tuning'
    /** console-api: the active policy no longer validates, so no diff can be computed (always disruptive). */
    | 'cannot-compare'
    /** console-api (0d review): the effective identity mode drops (require > observe > off): blocks, budgets and caps stop binding (disruptive). */
    | 'identity-weakened'
    /** console-api: the effective identity mode rises (info). */
    | 'identity-strengthened'
    /** console-api: the effective assessor mode changes (warn when leaving auto, info otherwise). */
    | 'assessor-mode'
    /** core (ADR 0004): lane changes; removing or unsealing a sealed lane, or a model of one, is disruptive. */
    | 'lane-added' | 'lane-removed' | 'lane-sealed' | 'lane-unsealed' | 'lane-model-added' | 'lane-model-removed'
    | (string & {})
  severity: SwapSeverity
  dialect?: Dialect
  model?: string
  /** The lane a lane-* effect is about. */
  lane?: string
  /** English detail; the console renders its own copy from `effect` when it has one. */
  detail: string
  /** Console-side count of affected sessions or requests, when known. */
  affected?: number
}

export interface ValidateResponse { ok: boolean; issues: ValidationIssue[]; effects: SwapEffect[]; changed: string[] }

export interface ActivateRequest {
  document: ConfigDocument
  comment: string
  /** Optimistic lock: the active version the editor started from. */
  baseVersion: string
  confirmDisruptive?: boolean
  rollbackOf?: string
}

export interface ActivateResponse { version: ConfigVersionMeta }

// ---------------------------------------------------------------------------------------------------- packs

export interface PackRuleView { id: string; tier: Tier; enabled: boolean; auto: boolean; instruction: string }

/** One pack of the image manifest (73 §2.2). */
export interface PackEntry {
  name: string
  id: string
  packVersion: string
  card: string
  output: string
  mapping: Record<string, unknown>
  mappingSource: 'pack' | 'default'
  rules: PackRuleView[]
  autoCapable: boolean
  examples: { count: number; byTier: Partial<Record<Tier, number>> }
  systemChars: number
}

export interface PacksResponse {
  schemaVersion: 1
  default: string
  packs: PackEntry[]
  stats?: AssessorStats
}

export interface AssessorStats {
  range: DayRange
  consultations: number
  share: number
  byTier: Partial<Record<Tier | 'no-opinion', number>>
  unavailableRate: number
  appliedRate: number
  cachedShare: number
  latencyP50Ms: number
  latencyP95Ms: number
  costUsd: number
}

// ---------------------------------------------------------------------------------------------------- gateway

export interface GatewayInfo {
  url: string
  id: string
  status: string
  updatedAt?: string
  authorizer: { discoveryUrl: string; allowedScopes: string[] }
  targets: Array<{ name: string; role: 'router' | 'fallback'; detail: string; models?: string[] }>
  rules: Array<{ priority: number; match: string; target: string }>
  fallbackChain: string[]
  forwardedHeaders: string[]
  /** field → CDK parameter that changes it. */
  cdkParameters: Record<string, string>
}

// ---------------------------------------------------------------------------------------------------- health

export type HealthRange = '1h' | '6h' | '24h' | '7d'

export interface Series { t: string; v: number }

export interface HealthReport {
  range: HealthRange
  tasks: { running: number; desired: number }
  requestsPerMin: Series[]
  rate4xx: Series[]
  rate5xx: Series[]
  failovers: Series[]
  overheadP50: Series[]
  overheadP99: Series[]
  ttfbP50: Series[]
  ttfbP99: Series[]
  hitRate: Series[]
  switches: Series[]
  missesByReason: Partial<Record<MissReason, number>>
  assessor: { latencyP50Ms?: number; latencyP95Ms?: number; unavailableRate?: number }
  fallbackSigns: { router5xx: number; unhealthyTargets: number; tasksBelowDesired: boolean }
  config: { activeVersion: string; reportedVersion?: string; rejections: number }
  ingestLagSeconds?: number
  alarms: Array<{ name: string; state: 'ALARM' | 'OK' | 'INSUFFICIENT_DATA'; since: string }>
}

// ---------------------------------------------------------------------------------------------------- audit

export type AuditAction =
  | 'member.invite' | 'member.role' | 'member.disable' | 'member.enable' | 'member.signOut' | 'member.delete'
  | 'client.create' | 'client.rotate' | 'client.disable' | 'client.enable' | 'client.delete'
  | 'member.update' | 'client.update'
  | 'config.draft' | 'config.discard' | 'config.activate' | 'config.rollback' | 'config.rejected' | 'config.redeliver'
  /** admin.config.translateRules: model, cost and rule count; never the sentence. */
  | 'config.translateRules'
  | 'settings.change' | 'gateway.edit'
  /** admin.providers.key.*: target `provider:<id>`; never the key. */
  | 'provider.key.set' | 'provider.key.delete'
  /** admin.accounts.key.* and activation (a removed API key Account): target `account:<code>`; the key's fingerprint at most. */
  | 'account.key.set' | 'account.key.delete'
  | CatalogAuditAction

/**
 * Audit actions of admin.models.* and admin.catalog.* (dynamic catalog C3); target `model:<id>`, `catalog:<version>`
 * or `catalog:refresh`. Part of AuditAction since console-web has their copy (audit.action.<action>, C4).
 */
export type CatalogAuditAction = 'model.add' | 'model.update' | 'model.confirm' | 'model.unconfirm' | 'catalog.rollback' | 'catalog.refresh'

export interface AuditEntry {
  id: string
  ts: string
  actor: { kind: 'user' | 'router'; key?: PrincipalKey; name?: string }
  action: AuditAction
  target: string
  summary: string
  requestId: string
  result: 'succeeded' | 'failed'
  errorCode?: string
  before?: unknown
  after?: unknown
}

export interface AuditQuery extends DayRange { actor?: string; action?: AuditAction[]; target?: string; cursor?: string; limit?: number }

// ---------------------------------------------------------------------------------------------------- budgets and settings

export interface BudgetsResponse { default?: Budget; perPrincipal: Array<{ caller: CallerRef; budget: Budget; spentUsd: number }> }
export interface BudgetsPatch { default: Budget | null }

/** Deployment settings held by the console (not in the router config document). */
export interface DeploymentSettings {
  defaultBaseline: Baseline
  /** Read-only facts shown on Settings → Deployment (deploy parameters; a CDK deploy changes them). */
  readOnly: {
    /** Deploy parameter recordRetentionDays: TTL of request records (daily rollups are kept longer). */
    retentionDays: number
    refreshDays: number
    catalog: CatalogRef
    universe: string[]
  }
  identity: Delivery
}
/** Only console settings; deploy parameters (retention, refresh days, universe) are not patchable. */
export interface SettingsPatch { defaultBaseline?: Baseline }

// ---------------------------------------------------------------------------------------------------- dynamic catalog (C3)
// admin.models.* and admin.catalog.* (docs/tasks/11-16-dynamic-catalog). Objects in the config bucket under catalog/:
// models.json (metadata + states), current.json (pointer), versions/<v>.json, changes/<v>.json, notices.json,
// universe.json, snapshots/. Every route answers 503 catalog-unavailable when the deployment has no refresh/grant
// function (CATALOG_REFRESH_FUNCTION / CATALOG_GRANT_FUNCTION unset).

export type ModelState = 'confirmed' | 'pending' | 'unclassified' | 'retired'
/** Where a metadata field's value came from: 'shipped' | 'api' | 'admin' | 'template:<model id | family | ...>'. */
export type FieldSourceView = string
/**
 * Grant state as the console shows it: 'base' = in the deploy's CloudFormation grant (allowedModelUniverse);
 * 'granted' = granted at runtime (catalog/universe.json); 'pending' = a sync was just requested (the answer of
 * confirm/unconfirm), or confirmed and eligible for the dynamic grant (not shipped, or confirmed by an admin) but not in
 * the catalog in force yet (the refresh that confirm starts publishes it, then the sync grants it; derived by
 * console-api, stored 'awaiting-catalog' after a sync); 'error' = the last sync failed (errorCode); 'none' = not
 * granted, including a confirmed model the catalog in force left out after the model's last change (see the
 * `model-excluded` notice).
 */
export type ModelGrantStatus = 'base' | 'granted' | 'pending' | 'error' | 'none'

export interface UsdPerMTokView { input: number; output: number; cacheRead?: number; cacheWrite?: Partial<Record<CacheTtl, number>> }

/**
 * Bedrock service tier (pricing ServiceTier): the body's `service_tier` on the OpenAI-compatible APIs. `default` is the
 * Standard tier; `flex` a discount, `priority` a premium, for the models that offer them.
 */
export type ServiceTierView = 'default' | 'flex' | 'priority'
/** Prices of the non-default service tiers (pricing ModelPrice.tierPrices / ModelMeta.modelCardPrice.tierPrices). */
export type TierPricesView = Partial<Record<'flex' | 'priority', { price: UsdPerMTokView; longContext?: UsdPerMTokView }>>

/** One entry of catalog/models.json with what the console derives for it. */
export interface StoredModelView {
  modelId: string
  state: ModelState
  /** needs-price | unknown-family | not-offered | reoffered | unconfirmed | … */
  stateReason?: string
  family: string
  tier: Tier
  dialects: Dialect[]
  endpointScope: 'global' | 'geo' | 'in-region'
  contextWindow: number
  /** Where the context window figure comes from (free text, e.g. 'model-card'); admin-editable, not a tracked field. */
  contextWindowSource?: string
  cache: { mode: string; minTokens: number; ttls: CacheTtl[]; defaultTtl: CacheTtl }
  longContextAboveTokens?: number
  sku?: { name: string; scheme: string; prefix?: string }
  modelCardPrice?: { price: UsdPerMTokView; longContext?: UsdPerMTokView; tierPrices?: TierPricesView }
  /** The service tier the router asks for when the client sends none (absent = default); a tracked field. */
  serviceTier?: ServiceTierView
  /** The Bedrock service: 'mantle' (absent = runtime); a Mantle model's route prefix (admin-editable, tracked). */
  service?: 'runtime' | 'mantle'
  pathPrefix?: '/v1' | '/openai/v1'
  /** Per META_FIELDS entry ('family', 'tier', 'cache.minTokens', 'serviceTier', …). */
  fieldSources: Record<string, FieldSourceView>
  displayName?: string
  /** ListFoundationModels lifecycle: status ACTIVE | LEGACY, dates as ISO strings. */
  lifecycle?: { status: string; startOfLifeTime?: string; endOfLifeTime?: string; legacyTime?: string }
  missedRefreshes?: number
  notes?: string
  addedAt: string
  updatedAt: string
  grant: { status: ModelGrantStatus; at?: string; errorCode?: string }
  /** The price in the current catalog (absent: the model is not in it). */
  price?: UsdPerMTokView
  longContext?: { aboveTokens: number; price: UsdPerMTokView }
  /** Tier prices in the current catalog (Price List tier rows, the model card, or a multiplier named in priceSource). */
  tierPrices?: TierPricesView
  priceSource?: string
  /** In the current catalog version. */
  inCatalog: boolean
  /** Problems that block confirming (checkConfirmable); empty = confirmable. English text. */
  confirmProblems: string[]
}

export type CatalogNoticeKind =
  | 'policy-model-missing' | 'policy-model-legacy' | 'model-legacy' | 'model-removed' | 'model-excluded' | 'model-pending' | 'model-unclassified'
  | 'listing-incomplete' | 'listing-incomplete-accepted' | 'update-held'

/** A notice of the latest refresh, passed through from catalog/notices.json unchanged (unknown kinds included). */
export interface CatalogNotice {
  kind: CatalogNoticeKind | (string & {})
  severity: 'block' | 'warning' | 'info'
  /** English text from the refresh; the UI renders its own copy from kind. */
  message: string
  modelId?: string
  models?: string[]
  state?: ModelState
  stateReason?: string
  [extra: string]: unknown
}

/** A catalog diff (pricing CatalogDiff): what a publish changes, or what a held refresh would have changed. */
export type CatalogDiffView = Pick<CatalogChangeLog, 'version' | 'previous' | 'prices' | 'added' | 'removed' | 'metadata' | 'alert' | 'alertThresholdPercent'>

export interface CatalogNotices {
  updatedAt: string
  /** The latest refresh did not publish because of a `block` notice. */
  blocked: boolean
  /** The version the latest refresh built (published or not). */
  attemptedVersion?: string
  notices: CatalogNotice[]
  /** What the latest refresh did (absent in notices written before C2b recorded it). */
  outcome?: 'published' | 'unchanged' | 'held' | 'blocked'
  /** How the latest refresh was started. */
  mode?: 'scheduled' | 'manual' | 'deploy'
  /** outcome 'held' (the pointer was rolled back): the diff the refresh would have published. */
  held?: CatalogDiffView
}

/** GET /api/admin/models */
export interface ModelsResponse {
  /** The catalog in force (current.json's version, else the bundled one). */
  catalog: CatalogRef
  models: StoredModelView[]
  /** Curated exclusions of models.json (never discovered, never routed). */
  excluded: Array<{ modelId: string; reason: string }>
  /** catalog/notices.json; absent before the first refresh. */
  notices?: CatalogNotices
  /** The effective universe: the deploy's grant ∪ granted models in the current catalog. */
  universe: string[]
  /** Etag of catalog/universe.json, 'none' when absent. */
  universeVersion: string
}

/** POST /api/admin/models */
export interface ModelAddBody { modelId: string }

/**
 * PATCH /api/admin/models/:modelId (pricing ModelEdit). `null` removes an optional field; every edited field becomes
 * source 'admin'. Setting `family` of an unclassified model makes it pending.
 */
export interface ModelEditBody {
  family?: string
  tier?: Tier
  dialects?: Dialect[]
  contextWindow?: number
  contextWindowSource?: string | null
  cache?: Partial<StoredModelView['cache']>
  longContextAboveTokens?: number | null
  sku?: { name: string; scheme: string; prefix?: string } | null
  modelCardPrice?: { price: UsdPerMTokView; longContext?: UsdPerMTokView; tierPrices?: TierPricesView } | null
  /** `null` removes it (= default). */
  serviceTier?: ServiceTierView | null
  notes?: string | null
}

/** Answer of add, update, confirm and unconfirm. */
export interface ModelMutationResponse {
  model: StoredModelView
  /** confirm/unconfirm: the grant function was asked to sync (async); the Models page polls admin.models.list. */
  grantSync?: 'requested'
}

export interface CatalogPriceChange { modelId: string; field: string; old: number | null; new: number | null; percent: number | null; alert: boolean }

/** catalog/changes/<version>.json */
export interface CatalogChangeLog {
  version: string
  previous: string | null
  region: string
  publishedAt: string
  prices: CatalogPriceChange[]
  added: string[]
  removed: string[]
  /** Models in both versions whose non-price fields changed. */
  metadata: Array<{ modelId: string; fields: string[] }>
  /** Some price moved by more than alertThresholdPercent, or a price field appeared or disappeared. */
  alert: boolean
  alertThresholdPercent: number
  notices: CatalogNotice[]
}

export interface CatalogVersionEntry {
  version: string
  current: boolean
  /** Absent when the change log cannot be read (e.g. the deploy-time version). */
  changes?: CatalogChangeLog
}

/** GET /api/admin/catalog/versions */
export interface CatalogVersionsResponse {
  /** catalog/current.json; absent before the first publish (the bundled catalog is in force). */
  pointer?: { version: string; previous: string | null; history: string[]; publishedAt: string; by: string }
  /** pointer.history, newest first. */
  versions: CatalogVersionEntry[]
  catalog: CatalogRef
}

/**
 * POST /api/admin/catalog/rollback. `expectVersion`: the current version the admin saw (409 conflict when it moved).
 * `target`: a version of the history; default the version the last publish replaced.
 */
export interface CatalogRollbackBody { expectVersion: string; target?: string }

/** POST /api/admin/catalog/refresh: a manual refresh (async). */
export interface CatalogRefreshBody {
  /** "Refresh and accept removals": apply a listing that misses > 20 % of the confirmed models. */
  acceptIncomplete?: boolean
  /** Publish again after a rollback (a refresh otherwise holds price updates while a rollback is in force). */
  resumeAfterRollback?: boolean
}
export interface CatalogRefreshResponse { requested: true; mode: 'manual'; acceptIncomplete: boolean; resumeAfterRollback: boolean }

// ---- Template-family fast rules (task brief B; GET /api/admin/config/family-rules). Evidence is the versioned proxy
// of family-proxy.ts over the F# rollups; no user text exists in them.

/**
 * candidate: meets both thresholds and no rule names the family; below: does not (yet); active: a fast rule of the
 * active version names it; inDraft: only the saved draft's fast rule names it; ruled: a non-fast rule names it.
 */
export type FamilyStatus = 'candidate' | 'below' | 'active' | 'inDraft' | 'ruled'

export interface FamilySample {
  reqId: string
  ts: string
  /** The same caller reference the record detail page shows. */
  caller: CallerRef
  /** The turn counted as fast under the proxy. */
  proxyFast: boolean
}

export interface FamilyEvidence {
  /** 12 hex characters (core templateFamilyOf). */
  family: string
  /** The rule id an approval adds (fast-family-<first 8>). */
  ruleId: string
  status: FamilyStatus
  /** Ids of the rules that name the family (active version), when any. */
  rules?: string[]
  dialects: Dialect[]
  /** Lines in the window and their share of all family lines. */
  requests: number
  share: number
  spendUsd: number
  spendShare: number
  userTurns: number
  /** Consulted turns with fresh, complete facts: the proxy's n. */
  n: number
  /** Of n, turns the proxy counts as fast. */
  proxyFast: number
  /** Wilson lower bound of proxyFast / n. */
  lowerBound: number
  /** Consulted turns whose facts were incomplete (not in n). */
  unknownFacts: number
  /** The assessor's actionable tier on the fact turns ('none' = no opinion). */
  opinions: Record<Tier | 'none', number>
  /** Health, for active rules (their evidence stops: a rule decides before the assessor is consulted). */
  health: { errors: number; clientErrors: number; failovers: number; hints: number; userTurnsByTier: Record<Tier, number> }
  /** Up to 3 proxy-fast and 3 other turns, newest first. */
  samples: FamilySample[]
}

export interface FamilyRulesResponse {
  proxy: { version: string }
  /** Inclusive days (UTC). */
  window: { from: string; to: string; days: number }
  thresholds: { minN: number; minLb: number }
  totals: { requests: number; factTurns: number; families: number }
  /** Candidates, rule-named families, then the rest by requests (at most 100 rows). */
  families: FamilyEvidence[]
}

// ---- Admin assessor rules (task 11-18; GET /api/admin/assessor/custom-rules). Evidence from the R# rollups
// (usage-ingest rules.ts, counter names in custom-rules.ts), per (rule id, rule hash): editing a rule's text or tier
// starts its evidence afresh. Ids, counts and the admin's own rule text only; no card or model text exists in them.

/**
 * current: the (id, hash) of a rule in the effective active document; draft: only the saved draft has it; old: an
 * earlier text or a removed rule (its text is shown when an older version that had it could be read).
 */
export type CustomRuleEvidenceStatus = 'current' | 'draft' | 'old'

export interface CustomRuleSample {
  reqId: string
  ts: string
  /** The same caller reference the record detail page shows. */
  caller: CallerRef
  /** matched: the day's last request the rule matched; dropped: the day's last follow-up served below the rule's tier. */
  kind: 'matched' | 'dropped'
}

/** A rate k / n with its 95% Wilson interval; absent when n = 0. */
export interface RateInterval { k: number; n: number; rate: number; lower: number; upper: number }

export interface CustomRuleEvidence {
  id: string
  /** 8 hex characters: sha256(id|tier|instruction)[:8]. */
  hash: string
  status: CustomRuleEvidenceStatus
  /** The rule's text, tier and state when a document that has this (id, hash) could be read. */
  tier?: Tier
  instruction?: string
  state?: CustomRuleState
  /** The version the text came from, for an old rule. */
  foundIn?: string
  /** Days with evidence (inclusive; absent when none in the window). */
  seen?: { from: string; to: string }
  counters: {
    /** Fresh, answered consultations that had the rule configured; of them on sub-agent lineages. */
    judged: number; judgedSub: number
    /** The model judged it matched; of them on sub-agent lineages (never raises the tier there). */
    matched: number; matchedSub: number
    /** The model left it out of its answer (counted as not matched). */
    missing: number
    /** It was in the served mapping's basis: it acted. */
    applied: number
    /** Root user turns after an opinion it produced; of them served below its tier. */
    followed: number; dropped: number
    /** Matched requests that failed upstream / were served by a failover. */
    errors: number; failovers: number
  }
  /** Matched requests whose shadow mapping (observe rules as if on) gave another tier, by that tier. */
  wouldChange: Record<Tier, number>
  /** Matched root user turns by served tier. */
  servedTiers: Record<Tier, number>
  /** matched / judged. */
  matchRate?: RateInterval
  /** dropped / followed (R11: how often a follow-up fell below the rule's tier). */
  dropRate?: RateInterval
  /** Up to 3 matched and 3 dropped samples, newest first. */
  samples: CustomRuleSample[]
}

export interface CustomRulesEvidenceResponse {
  /** Inclusive days (UTC). */
  window: { from: string; to: string; days: number }
  /** Current rules in document order, then draft rules, then old rows by matches. */
  rules: CustomRuleEvidence[]
}
