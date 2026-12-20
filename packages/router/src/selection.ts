// Account selection (ADR 0006; design Q5, Q6, Q9-Q18): which Account serves a lineage, failure classification,
// cooldowns, and the Mantle output-TPM cutoff.
// - Weighted, sticky assignment: one weight per Account (the Home account's is homeWeight). A lineage keeps its
//   assignment (lineage state, so every task sees it) until its (Account, model) is in cooldown, or at a cold-cache
//   break point (idle expiry, compaction, prefix reset), where it is drawn again by weight. A response chain stays on
//   its Account whatever happens.
// - Failures are classified by the x-amzn-errortype header, then the error body's error.type / code, then the status:
//   capacity (throttling, quota, unavailable, not ready, overloaded; 429) or access (denied, not found; 403). A capacity
//   failure cools the (Account, model) for 30-60 s, an access failure for 10 min with an alert line. Cooldowns are per
//   process.
import { accountServes, HOME_ACCOUNT_CODE, homeWeightOf, modelRegions, type AccountsSection, type ModelPrice } from '@auto-router/pricing'
import type { AccountChoice } from './accounts.ts'

export type FailureKind = 'capacity' | 'access'

const CAPACITY_TYPES = new Set(['ThrottlingException', 'ServiceQuotaExceededException', 'ServiceUnavailableException', 'ModelNotReadyException',
  'rate_limit_error', 'overloaded_error', 'rate_limit_exceeded', 'TooManyRequestsException'])
const ACCESS_TYPES = new Set(['AccessDeniedException', 'ResourceNotFoundException', 'UnrecognizedClientException', 'permission_error', 'not_found_error'])

/** The error type of an AWS `x-amzn-errortype` header value (`ThrottlingException:http://…` → `ThrottlingException`). */
const headerType = (v: string | null | undefined): string | undefined => (v ? v.split(':', 1)[0]?.split('#').pop()?.trim() || undefined : undefined)

/**
 * The kind of a failed upstream answer, or undefined (a failure that moves nothing, e.g. a 400 validation error).
 * Order: the `x-amzn-errortype` header, then the body's code (error.code, else error.type), then the status.
 */
export function classifyFailure(status: number, errType?: string | null, bodyCode?: string): FailureKind | undefined {
  for (const t of [headerType(errType), bodyCode]) {
    if (t === undefined) continue
    if (CAPACITY_TYPES.has(t)) return 'capacity'
    if (ACCESS_TYPES.has(t)) return 'access'
  }
  if (status === 429 || status === 529) return 'capacity'
  if (status === 403) return 'access'
  return undefined
}

export const COOLDOWN = { capacityMinMs: 30_000, capacityMaxMs: 60_000, accessMs: 10 * 60_000 } as const

/** Per-process cooldowns of (Account, model) pairs. */
export class Cooldowns {
  private readonly until = new Map<string, { atMs: number; kind: FailureKind }>()
  private readonly now: () => number
  private readonly random: () => number
  private readonly alert: (line: Record<string, unknown>) => void
  // No parameter properties: the router runs under Node's type stripping.
  constructor(now: () => number = Date.now, random: () => number = Math.random, alert: (line: Record<string, unknown>) => void = () => undefined) {
    this.now = now
    this.random = random
    this.alert = alert
  }
  /** Cools (code, model): capacity 30-60 s, access 10 min plus an alert line (codes only). */
  cool(code: string, model: string, kind: FailureKind, reason: string): void {
    const ms = kind === 'access' ? COOLDOWN.accessMs : COOLDOWN.capacityMinMs + Math.floor(this.random() * (COOLDOWN.capacityMaxMs - COOLDOWN.capacityMinMs))
    const atMs = this.now() + ms
    const key = `${code}|${model}`
    const cur = this.until.get(key)
    if (!cur || cur.atMs < atMs) this.until.set(key, { atMs, kind })
    if (kind === 'access') this.alert({ kind: 'account-access', account: code, model, reason, cooldownMs: ms })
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

/** Break points where the lineage's cache is cold anyway: the assignment is drawn again (by weight). */
export const COLD_POINTS: ReadonlySet<string> = new Set(['idle-expired', 'compaction', 'prefix-reset'])

export interface Candidate { choice: AccountChoice; weight: number }

/**
 * Every Account that serves `model`, with its weight: the Home account (when the deploy Region offers the model) and
 * each enabled Account that lists it. Weight 0 included (fallback only).
 */
export function candidatesFor(model: string, entry: ModelPrice | undefined, section: AccountsSection | undefined, deployRegion: string): Candidate[] {
  const out: Candidate[] = []
  // A model without a catalog entry (a hard-locked lineage's model that left the catalog) is a bedrock-runtime id: the
  // Home account serves it, as before Accounts (PR #11 review S1).
  if (entry === undefined || modelRegions(entry, deployRegion).includes(deployRegion)) out.push({ choice: { code: HOME_ACCOUNT_CODE, region: deployRegion }, weight: homeWeightOf(section) })
  // An Account skips a model the catalog no longer offers it (S2: a stale model list warns, never blocks a catalog).
  for (const a of section?.accounts ?? []) if (a.enabled && accountServes(a, model, entry, deployRegion)) out.push({ choice: { code: a.code, region: a.region, account: a }, weight: a.weight })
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
}

export type ChooseResult = { choice: AccountChoice; how: 'kept' | 'drawn' | 'fallback' | 'cooling' }

/**
 * The Account for this call. Kept: the assignment while it serves the model and its (Account, model) is not cooling,
 * outside a cold break point (a chain always keeps it). Drawn: by weight among the Accounts that serve the model and
 * are not cooling. Fallback: a weight-0 Account (the Home account first) when no weighted one is free. Cooling: every
 * Account that serves the model is cooling; the one free soonest is tried (its answer passes through).
 */
export function chooseAccount(o: ChooseOptions): ChooseResult | undefined {
  const all = candidatesFor(o.model, o.entry, o.section, o.deployRegion).filter((c) => !o.exclude?.has(c.choice.code))
  if (all.length === 0) return undefined
  const cooling = (c: Candidate) => o.cooldowns.active(c.choice.code, o.model)
  const mine = o.assigned !== undefined ? all.find((c) => c.choice.code === o.assigned) : undefined
  if (mine && o.chainLocked) return { choice: mine.choice, how: 'kept' }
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
export function isOutputCutoff(finish: string | undefined, outputTokens: number | undefined, maxOutputTokens: number | undefined): boolean {
  if (finish === undefined || !CUTOFF_FINISH.has(finish)) return false
  return maxOutputTokens === undefined || outputTokens === undefined || outputTokens < maxOutputTokens
}
