// Account selection (ADR 0006; design Q5, Q6, Q9-Q18): which Account serves a lineage, failure classification,
// cooldowns, and the Mantle output-TPM cutoff.
// - Weighted, sticky assignment: one weight per Account (the Home account's is homeWeight). A lineage keeps one
//   assignment per serving set (the Accounts that serve a model; lineage state, so every task sees it) until its
//   (Account, model) is in cooldown, or at a cold-cache break point (idle expiry, the turn after a compaction, prefix
//   reset), where it is drawn again by weight. A response chain stays on its Account whatever happens.
// - Failures are classified by the x-amzn-errortype header, then the error body's error.code / type, then the status:
//   capacity (throttling, quota, unavailable, not ready, overloaded; 429, 529) or access (AccessDeniedException, or the
//   model not found on a request naming no other resource). A capacity failure cools the (Account, model) for 30-60 s,
//   an access failure for 10 min with an alert line on a change of state. A model's only serving Account is never
//   cooled. Cooldowns are per process. The classification never changes profile rotation (profileRotateOn); it only
//   adds a move to another Account that serves the model.
import { accountServes, HOME_ACCOUNT_CODE, homeWeightOf, modelRegions, type AccountsSection, type BedrockAccount, type ModelPrice } from '@auto-router/pricing'
import type { AccountChoice } from './accounts.ts'

export type FailureKind = 'capacity' | 'access'

const CAPACITY_TYPES = new Set(['ThrottlingException', 'ServiceQuotaExceededException', 'ServiceUnavailableException', 'ModelNotReadyException',
  'rate_limit_error', 'overloaded_error', 'rate_limit_exceeded', 'TooManyRequestsException'])
/** Account-level refusals of inference: the Account may not call the model (never a client's own mistake). */
const DENIED_TYPES = new Set(['AccessDeniedException', 'permission_error', 'UnrecognizedClientException'])
/**
 * API key Accounts only (ADR 0008): a refused key (a bare 401, or these types) is the Account's access failure. Home and
 * role Accounts never use these (their 401s classify as before: nothing). Mantle's real shape for a malformed, inactive
 * or expired key (live, 2026-12-21): 401, no x-amzn-errortype, error.type permission_denied_error, error.code
 * invalid_api_key.
 */
const KEY_DENIED_TYPES = new Set(['authentication_error', 'invalid_api_key', 'permission_denied_error'])
/** Not found: an Account-level failure only for the model itself (no previous_response_id or other resource named). */
const NOT_FOUND_TYPES = new Set(['ResourceNotFoundException', 'not_found_error', 'model_not_found'])

/** The error type of an AWS `x-amzn-errortype` header value (`ThrottlingException:http://…` → `ThrottlingException`). */
const headerType = (v: string | null | undefined): string | undefined => (v ? v.split(':', 1)[0]?.split('#').pop()?.trim() || undefined : undefined)

export interface ClassifyContext {
  /** The request names another resource (a previous_response_id): a not-found is about it, not about the model. */
  namesResource?: boolean
  /** The Account authenticates with a Bedrock API key (ADR 0008): a refused key is an access failure too. */
  apiKey?: boolean
}

/**
 * The kind of a failed upstream answer, or undefined (a failure that moves nothing: validation errors, a chain's
 * unknown response id, any other client mistake). Order: the `x-amzn-errortype` header, then the body's code
 * (error.code, else error.type), then the status (429 and 529 only: a bare 403 or 404 is not enough).
 * Access: AccessDeniedException (and its body equivalents), or a not-found of the model on a request naming no other
 * resource (design Q7, review S5).
 */
export function classifyFailure(status: number, errType?: string | null, bodyCode?: string, ctx: ClassifyContext = {}): FailureKind | undefined {
  for (const t of [headerType(errType), bodyCode]) {
    if (t === undefined) continue
    if (CAPACITY_TYPES.has(t)) return 'capacity'
    if (DENIED_TYPES.has(t) || (ctx.apiKey && KEY_DENIED_TYPES.has(t))) return 'access'
    if (NOT_FOUND_TYPES.has(t)) return ctx.namesResource ? undefined : 'access'
  }
  if (status === 429 || status === 529) return 'capacity'
  if (ctx.apiKey && status === 401) return 'access'
  return undefined
}

/** A capacity failure recorded like a 429 although its status is not one (design Q6): Bedrock's daily-quota 400. */
export const QUOTA_TYPE = 'ServiceQuotaExceededException'

export const COOLDOWN = { capacityMinMs: 30_000, capacityMaxMs: 60_000, accessMs: 10 * 60_000 } as const

/** At most one access alert line per (Account, model) in this long (and only when its state changes). */
export const ALERT_EVERY_MS = 30 * 60_000

/**
 * Per-process cooldowns of (Account, model) pairs (review N1: each router task learns its own throttle; a cooldown is
 * short, so tasks converge quickly; a shared one in the state store is a possible later step). Access cooldowns write an alert line when the pair starts cooling, at most once per
 * ALERT_EVERY_MS per pair.
 */
export class Cooldowns {
  private readonly until = new Map<string, { atMs: number; kind: FailureKind }>()
  private readonly alerted = new Map<string, number>()
  private readonly now: () => number
  private readonly random: () => number
  private readonly alert: (line: Record<string, unknown>) => void
  // No parameter properties: the router runs under Node's type stripping.
  constructor(now: () => number = Date.now, random: () => number = Math.random, alert: (line: Record<string, unknown>) => void = () => undefined) {
    this.now = now
    this.random = random
    this.alert = alert
  }
  /** Cools (code, model): capacity 30-60 s, access 10 min plus an alert line on a change of state (codes only). */
  cool(code: string, model: string, kind: FailureKind, reason: string): void {
    const ms = kind === 'access' ? COOLDOWN.accessMs : COOLDOWN.capacityMinMs + Math.floor(this.random() * (COOLDOWN.capacityMaxMs - COOLDOWN.capacityMinMs))
    const now = this.now()
    const atMs = now + ms
    const key = `${code}|${model}`
    const cur = this.endsAt(code, model) !== undefined ? this.until.get(key) : undefined
    if (!cur || cur.atMs < atMs) this.until.set(key, { atMs, kind: cur?.kind === 'access' ? 'access' : kind })
    if (kind === 'access' && cur?.kind !== 'access') {
      const last = this.alerted.get(key)
      if (last === undefined || now - last >= ALERT_EVERY_MS) {
        this.alerted.set(key, now)
        this.alert({ kind: 'account-access', account: code, model, reason, cooldownMs: ms })
      }
    }
  }
  /** When the cooldown of (code, model) ends, or undefined when it is not cooling. */
  endsAt(code: string, model: string): number | undefined {
    const c = this.until.get(`${code}|${model}`)
    if (!c) return undefined
    if (c.atMs <= this.now()) { this.until.delete(`${code}|${model}`); return undefined }
    return c.atMs
  }
  active(code: string, model: string): boolean { return this.endsAt(code, model) !== undefined }
}

/**
 * Break points where the lineage's cache is cold anyway: the assignment is drawn again (by weight). 'compaction' only
 * on the turn after a compaction (the compaction request itself keeps the warm model and history: chooseAccount gets
 * no point for it).
 */
export const COLD_POINTS: ReadonlySet<string> = new Set(['idle-expired', 'compaction', 'prefix-reset'])

/** The serving set's key of a model's candidates (SessionState.accounts): their codes, sorted. */
export const servingSetKey = (candidates: readonly Candidate[]): string => candidates.map((c) => c.choice.code).sort().join(',')

export interface Candidate { choice: AccountChoice; weight: number }

/**
 * Every Account that serves `model`, with its weight: the Home account (when the deploy Region offers the model) and
 * each enabled Account that lists it. Weight 0 included (fallback only). `usable` leaves out Accounts that cannot be
 * called now (an API key Account without a usable key: none saved, or expired; ADR 0008); absent = every Account.
 */
export function candidatesFor(model: string, entry: ModelPrice | undefined, section: AccountsSection | undefined, deployRegion: string,
  usable?: (a: BedrockAccount) => boolean): Candidate[] {
  const out: Candidate[] = []
  // A model without a catalog entry (a hard-locked lineage's model that left the catalog) is a bedrock-runtime id: the
  // Home account serves it, as before Accounts (PR #11 review S1).
  if (entry === undefined || modelRegions(entry, deployRegion).includes(deployRegion)) out.push({ choice: { code: HOME_ACCOUNT_CODE, region: deployRegion }, weight: homeWeightOf(section) })
  // An Account skips a model the catalog no longer offers it (S2: a stale model list warns, never blocks a catalog).
  for (const a of section?.accounts ?? []) if (a.enabled && accountServes(a, model, entry, deployRegion) && (usable?.(a) ?? true)) out.push({ choice: { code: a.code, region: a.region, account: a }, weight: a.weight })
  return out
}

/** A weighted draw (weights > 0); undefined for an empty list. */
export function weightedPick<T extends { weight: number }>(list: readonly T[], random: () => number): T | undefined {
  const total = list.reduce((s, c) => s + c.weight, 0)
  if (total <= 0) return undefined
  let r = random() * total
  for (const c of list) { r -= c.weight; if (r < 0) return c }
  return list[list.length - 1]
}

export interface ChooseOptions {
  model: string
  entry: ModelPrice | undefined
  section: AccountsSection | undefined
  deployRegion: string
  /** The lineage's current assignment (an Account code), if any. */
  assigned?: string
  /** The decision's break point (a cold one re-draws). */
  point?: string
  /** A previous_response_id chain: stays on its Account. */
  chainLocked?: boolean
  cooldowns: Cooldowns
  random: () => number
  /** Account codes already tried in this request. */
  exclude?: ReadonlySet<string>
  /** candidatesFor's `usable`. */
  usable?: (a: BedrockAccount) => boolean
}

export type ChooseResult = { choice: AccountChoice; how: 'kept' | 'drawn' | 'fallback' | 'cooling' }

/**
 * The Account for this call. Kept: the assignment while it serves the model and its (Account, model) is not cooling,
 * outside a cold break point (a chain always keeps it). Drawn: by weight among the Accounts that serve the model and
 * are not cooling. Fallback: a weight-0 Account (the Home account first) when no weighted one is free. Cooling: every
 * Account that serves the model is cooling; the one free soonest is tried (its answer passes through).
 */
export function chooseAccount(o: ChooseOptions): ChooseResult | undefined {
  const all = candidatesFor(o.model, o.entry, o.section, o.deployRegion, o.usable).filter((c) => !o.exclude?.has(c.choice.code))
  if (all.length === 0) return undefined
  const cooling = (c: Candidate) => o.cooldowns.active(c.choice.code, o.model)
  const mine = o.assigned !== undefined ? all.find((c) => c.choice.code === o.assigned) : undefined
  if (mine && o.chainLocked) return { choice: mine.choice, how: 'kept' }
  // A chain whose Account is unknown is never drawn: the Home account when it serves the model (where chains lived
  // before Accounts), else the first candidate.
  if (o.chainLocked && o.assigned === undefined) {
    const home = all.find((c) => c.choice.code === HOME_ACCOUNT_CODE) ?? all[0] as Candidate
    return { choice: home.choice, how: 'kept' }
  }
  if (mine && mine.weight > 0 && !cooling(mine) && !(o.point !== undefined && COLD_POINTS.has(o.point))) return { choice: mine.choice, how: 'kept' }
  const free = all.filter((c) => !cooling(c))
  const drawn = weightedPick(free.filter((c) => c.weight > 0), o.random)
  if (drawn) return { choice: drawn.choice, how: 'drawn' }
  const zero = free.find((c) => c.choice.code === HOME_ACCOUNT_CODE) ?? free[0]
  if (zero) return { choice: { ...zero.choice, fallback: true }, how: 'fallback' }
  const soonest = [...all].sort((a, b) => (o.cooldowns.endsAt(a.choice.code, o.model) ?? 0) - (o.cooldowns.endsAt(b.choice.code, o.model) ?? 0))[0] as Candidate
  return { choice: soonest.choice, how: 'cooling' }
}

/**
 * A Mantle output-TPM cutoff: a 200 that ended on a length finish reason (chat `length`, Responses incomplete
 * `max_output_tokens`, Messages `max_tokens`) before the client's own output limit (or without one). Mantle reports
 * output-TPM exhaustion this way instead of a 429 (research: quotas-mantle).
 */
export const CUTOFF_FINISH = new Set(['length', 'max_output_tokens', 'max_tokens'])
/**
 * Only with usage: absent usage is never a cutoff. The output must be below the client's limit and below the model's
 * own maximum when the catalog knows it; with neither known, a length finish cannot be told from the model's own limit.
 */
export function isOutputCutoff(finish: string | undefined, outputTokens: number | undefined, requestedMax: number | undefined, modelMax?: number): boolean {
  if (finish === undefined || !CUTOFF_FINISH.has(finish) || outputTokens === undefined) return false
  if (requestedMax === undefined && modelMax === undefined) return false
  return (requestedMax === undefined || outputTokens < requestedMax) && (modelMax === undefined || outputTokens < modelMax)
}

/** An ARN, up to the first character that cannot be in one inside a message (a quote, a backslash, whitespace, …). */
const ARN = /arn:aws[a-z-]*:[A-Za-z0-9-]*:[a-z0-9-]*:\d{0,12}:[^\s"'\\,;()<>]*/g
/** A 12-digit run on its own (not part of a longer number, a decimal or an alphanumeric id): an AWS account id. */
const ACCOUNT_ID = /(?<![\w.])\d{12}(?![\d.])/g
/** Keys whose string values are codes clients act on: never changed. */
const CODE_KEYS = new Set(['type', 'code', '__type', 'param', 'request_id', 'id'])

/** A message text with ARNs and account ids replaced. */
export const redactText = (t: string): string => t.replace(ARN, 'arn:<redacted>').replace(ACCOUNT_ID, '<account>')

/**
 * An upstream error body with account ids and ARNs replaced (review S6, R1): every Account, the Home account included,
 * may name a principal or resource in its message ("User: arn:aws:sts::<id>:assumed-role/…"). A JSON body is redacted
 * only inside its string values (never keys, numbers, or the type / code fields), and re-serialized only when something
 * changed, so it stays valid JSON with its type and code; a body that is not JSON gets the text redaction.
 */
export function redactIds(text: string): string {
  let json: unknown
  try { json = JSON.parse(text) } catch { return redactText(text) }
  let changed = false
  const walk = (v: unknown, key?: string): unknown => {
    if (typeof v === 'string') {
      if (key !== undefined && CODE_KEYS.has(key)) return v
      const r = redactText(v)
      if (r !== v) changed = true
      return r
    }
    if (Array.isArray(v)) return v.map((x) => walk(x))
    if (v !== null && typeof v === 'object') return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, walk(x, k)]))
    return v
  }
  const out = walk(json)
  return changed ? JSON.stringify(out) : text
}
