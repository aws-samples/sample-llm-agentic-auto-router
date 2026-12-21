// Accounting and observability (design §2.8): one JSON log line per request plus one EMF document.
// Never logs bodies, prompts, raw session ids or header values outside LOGGED_HEADERS.
import { createHash } from 'node:crypto'
import type { AssessmentStatus, Decision, RecordResult, RequestSummary, SideCall, Tier } from '@auto-router/core'
import { costOf, findModel, priceIn, tierPrice, type CostBreakdown, type Dialect, type NormalizedUsage, type PriceCatalog } from '@auto-router/pricing'
import type { IdentityStatus, Principal } from './identity.ts'

export const LOGGED_HEADERS = ['anthropic-version', 'anthropic-beta', 'openai-beta', 'content-type'] as const

export interface RequestLog {
  ts: string
  reqId: string
  kind: 'model' | 'rejected' | 'error'
  status: number
  dialect?: Dialect
  /** A known model id or alias, else 'other' (client-controlled text is never logged as is). */
  requested?: string
  requestedLength?: number
  lineage?: string
  /**
   * lineageLabel(session root): sha256(root)[:16], never the raw value. The root is x-router-parent-session, else
   * the session id (Codex turn-metadata session_id, else x-router-session, ...; core summarize), else the fingerprint
   * id. Lets a client join its runs to log lines (see also clientSession).
   * A side call (sideCall) is a session of its own: its root is `<session id>/side:<side call>`, parent header ignored.
   * A log property only: never an EMF dimension (one value per session).
   */
  session?: string
  /**
   * lineageLabel(x-router-session) when the request sent that header but its session id came from elsewhere (task
   * 11-23: Codex's own session id in its turn metadata wins). Absent when the header set the session id: then
   * `session` is already its label (or, with x-router-parent-session, the parent's). A log property only.
   */
  clientSession?: string
  decision?: Pick<Decision, 'action' | 'point' | 'mode' | 'model' | 'reason' | 'policyVersion'> & Partial<Pick<Decision, 'wouldChoose' | 'estimate' | 'projected' | 'projectedAssessed' | 'lane'>>
  /** ADR 0004: the lane the caller is bound to (a code), on every line of a bound caller, refusals included. */
  lane?: string
  servedModel?: string
  /**
   * The provider of the request's model (11-28 external providers): 'bedrock' or a registry provider id (a code). An
   * EMF property, never a dimension. Never the provider's baseUrl or key.
   */
  provider?: string
  /** The Bedrock service of the served model when it is not bedrock-runtime: 'mantle' (absent = runtime). A code. */
  bedrockService?: 'mantle'
  /** The Account that served a Bedrock request (its code, never an account id); `accountFallback`: a Home account at weight 0. */
  account?: string
  /** The x-amzn-requestid of a failed Bedrock answer (its body is redacted for the client; the request id is kept). */
  upstreamRequestId?: string
  /** The serving Account's Region when it is not the deploy Region (a Region code). */
  accountRegion?: string
  accountFallback?: true
  /** AssumeRole into the Account failed: the STS error code (e.g. AccessDenied), never its message; `account-key`: an API key Account had no usable key. */
  accountError?: string
  /** An API key Account served the call (ADR 0008): its key's fingerprint (first 8 hex of its sha256), never the key. */
  accountKey?: string
  /**
   * An API key Account refused the call and no other Account could serve: Mantle's status and error code. The client
   * got 502 `account-key-refused` (the key itself: 401, invalid_api_key, authentication_error) or `account-refused`
   * (another access refusal, e.g. the model not enabled there).
   */
  accountKeyRefused?: { status: number; code: string }
  /** Every Account that serves the model is cooling: the one whose cooldown ends first was used. */
  accountCooling?: true
  /** In-request retries on another Account before the first byte (codes and the classified error type only). */
  accountRetries?: Array<{ from: string; to: string; status: number | string; code?: string }>
  /** The lineage's stored Account when this request was served by another one (drawn anew or retried). */
  accountFrom?: string
  /** Core moved the lineage to another Account (its cache records were left behind: priced cold). */
  accountSwitchedFrom?: string
  /** The switch carried Account-bound state (Claude thinking signatures, OpenAI encrypted reasoning), unchanged. */
  accountSwitchBound?: true
  /** A Mantle 200 ended on a length finish below the client's limit (output-TPM cutoff): relayed as is. */
  outputCutoff?: true
  stream?: boolean
  usage?: NormalizedUsage
  costUsd?: CostBreakdown
  hitRate?: number
  miss?: RecordResult['miss']
  /**
   * Timing (ms, router clock). bodyReadMs: request start → body parsed. decideMs: time in engine.decide() for the
   * served decision; it includes an assessor consultation only when the request waited for it (policy auto + assessor
   * auto; `assessor.deferred` absent), the consultation's own time is assessor.latencyMs. overheadMs: body parsed →
   * upstream send, plus writing the response head (so it includes decideMs). upstreamTtfbMs: upstream send →
   * response headers (failover included). durationMs: request start → last byte relayed (or the error answer).
   * Router pre-upstream time = bodyReadMs + overheadMs (minus the head write, under 1 ms).
   */
  bodyReadMs?: number
  decideMs?: number
  overheadMs?: number
  upstreamTtfbMs?: number
  durationMs?: number
  bodyBytes?: number
  hints?: string[]
  /** The client marked this request as its own compaction call (Codex `request_kind: compaction`, core hints). */
  compactionRequest?: true
  /** The request is a client's side call (core hints): 'thread-title' = the Codex TUI's title request, 'auto-review' = a Codex guardian review. */
  sideCall?: SideCall
  /** A side call's body model was neither an alias nor an allowed model, so it was dropped, not refused (fast tier). */
  bodyModelIgnored?: true
  failover?: { from: string; to: string; status: number | string }
  /**
   * 400 `pin-not-portable` (11-28 external providers): the state tags that kept a cross-provider pin from being served
   * (e.g. 'anthropic-thinking-signature', 'previous-response-id'). Codes only.
   */
  pinNotPortable?: string[]
  betaVeto?: string
  headers?: Partial<Record<(typeof LOGGED_HEADERS)[number], string>>
  reason?: string
  error?: string
  clientAborted?: boolean
  /**
   * How x-amz-security-token arrived (the value is never logged). The hop's integration mapping overwrites it with
   * 'redacted'; 'other' means the mapping is missing and the gateway's session token reached the router.
   */
  hopToken?: HopToken
  /** Set when x-amz-source-arn was not this gateway's ARN (model discovery allows that; inference rejects it). */
  sourceArn?: SourceArnLog
  /** SSE comment heartbeats the router wrote during upstream silence. */
  heartbeats?: number
  /** Set only when an E2E fault is configured (ROUTER_FAULT_INJECT). */
  fault?: string
  /** Present only when core consulted the tier assessor (or reused its answer) for this decision. */
  assessor?: AssessorLog
  /** Bedrock-compat edits made to this request (bedrock-compat.ts): 'user_id' and/or 'beta:<name>'. Absent when none. */
  sanitized?: string[]
  /**
   * Body edits for the served model's dialect (bedrock-compat.ts chatTokenLimit, chatToolsReasoning: `reasoning_effort+none`,
   * serviceTierFor: `service_tier+flex`),
   * codes only. Absent when none.
   */
  bodyEdits?: string[]
  /**
   * Task 11-20 (portability 'strip-upgrade'): the decision named items of `tag` to drop; `dropped` = the items removed
   * from this request's body, `keys` = the size of the lineage's strip set. Counts only, never keys or content.
   */
  strip?: { tag: string; dropped: number; keys: number }
  /**
   * The relayed upstream answer was not 2xx: its error code, never the message (stream.ts errorCode/bodyErrorCode).
   * From `x-amzn-errortype`, else the JSON body's `error.code` / `error.type`; 'other' when the value is not a code.
   * Absent when the answer carried neither (e.g. an SSE or non-JSON body). An EMF property, never a dimension.
   */
  upstreamError?: string
  /**
   * OpenAI shapes: the Bedrock service tier that served the request (the response's `service_tier`; else the tier the
   * relayed attempt asked for). `costUsd` is priced at it; `costUsd.tierUnpriced` when the catalog has no price for it.
   */
  serviceTier?: string
  /** Runtime configuration generation that served this request (settings.ts; "0-baked" without a document). */
  configVersion?: string
  /** Price catalog behind `costUsd` (savings repricing must use the same one, 0d §1.2). */
  catalogVersion?: string
  /** The lineage moved off `model` on this call; `warmTokens` = its prefix still warm there (switch penalty, 0d §1.2). */
  switchedFrom?: RecordResult['switchedFrom']
  /**
   * 0.3c: the upstream answered 2xx but no usage event arrived at all (e.g. a stream cut before its usage). The call
   * was billed; `costBoundUsd` is an approximate upper bound (estimated prompt × the highest input-side rate, plus the
   * output cap × the output rate). `boundPartial`: no output cap was set, so the output term is missing. Never in
   * `costUsd`, which stays "metered".
   */
  usageMissing?: true
  costBoundUsd?: number
  boundPartial?: true
  /**
   * Identity gate (identity.ts; absent when the mode is off): the verified principal, ids and the group from
   * principals.json only, and how the identity header verified. Never a username, e-mail or token.
   */
  principal?: Principal
  identity?: IdentityStatus
}

export type HopToken = 'absent' | 'redacted' | 'other'
/** How x-amz-source-arn differed from the gateway ARN (inbound.ts sourceArnShape): shape only, never the value. */
export type SourceArnLog = 'absent' | 'gateway' | 'gateway-subresource' | 'other-agentcore' | 'other'

/**
 * One tier-assessor consultation (router assessor.ts). Codes and numbers only: never card, prompt or output text.
 * - `tier`: the opinion core saw (absent when the assessor withheld it: no opinion, or a basis that is not
 *   auto-eligible under autoRules 'pack'); `proposedTier`: what the pack's mapping proposed, whatever the flags.
 * - `basis`: rule ids and `fact:*` signals behind proposedTier, or the no-opinion code.
 * - `outcome`: map outcome (fast | standard | frontier | low-confidence | conflict | fast-unsettled | no-rule),
 *   `skipped:<precheck code>`, `unavailable:<reason code>`, or core's timeout | error | invalid.
 * - `costUsd`: this consultation's spend (absent when cached, i.e. reused for the same user turn).
 * - `packVersion`: `<pack id>+<sha256[:12]>` of the rendered pack (also when cached); resolves `basis` rule ids to
 *   the rule text of that version (console packs archive).
 */
export interface AssessorFacts { editsCode: boolean; scope: string; specification: string; depth: string; priorFailures: number }

export interface AssessorLog {
  id: string
  packVersion?: string
  mode: 'observe' | 'auto'
  autoRules: 'pack' | 'all'
  status: AssessmentStatus
  tier?: Tier
  proposedTier?: Tier
  confidence?: number
  basis?: string[]
  outcome?: string
  latencyMs: number
  costUsd?: number
  called?: boolean
  applied: boolean
  cached?: true
  guard?: string
  /** Rule ids the model judged as matched (the pack's ids), whatever the mapping then made of them. */
  matched?: string[]
  /**
   * The model's task facts: enums, a flag and a count, no text. With `matched` they show why a consultation mapped
   * the way it did (e.g. a `no-rule`) and let observe-mode records be labelled later.
   */
  facts?: AssessorFacts
  /**
   * Chars of the longest learned template at the start of a user text of the request (the router's template memory,
   * scoped to the verified principal and template family; a number, no text). Absent when none or no principal.
   */
  templateChars?: number
  /**
   * Task 11-16 D2: this consultation gave no actionable opinion, so the lineage's held opinion (its last actionable
   * one, same assessor id) was used in its place; the reason source reads `assessor:held(<confidence>)`.
   */
  held?: true
  /**
   * Tiers a held opinion may carry under this router's settings (core assessorHoldTiers; ROUTER_ASSESSOR_HOLD_TIERS,
   * default standard and frontier). `guard: 'assessor-hold-blocked'` = a held opinion outside it did not stand in.
   */
  holdTiers?: Tier[]
  /**
   * The consultation did not block the request (task 11-09-router-observe-assessor C(b): its opinion could not change
   * the served model); the request went upstream at once and this record was added after the response. Absent when
   * the request waited for it (policy auto + assessor auto). `outcome: 'unavailable:shutdown'` = the router stopped
   * before the consultation ended (no cost known).
   */
  deferred?: true
  // ---- Admin rules (task 11-18): only with admin rules configured, only on fresh (uncached) consultations.
  /** `sha256(admin section)[:12]`: with packVersion, the prompt this consultation used. */
  rulesVersion?: string
  /**
   * Every configured admin rule id → its ruleHash (`sha256(id|tier|instruction)[:8]`), present only when the model's
   * output was judged (status ok, not skipped). Matched admin ids are in `matched`, acting ones in `basis`.
   */
  custom?: Record<string, string>
  /** Admin rule ids the model did not judge (counted as not matched). */
  customMissing?: string[]
  /** The tier with every admin rule acting (observe ones as if on), when it differs from `proposedTier`. */
  shadowTier?: Tier
  /** ADR 0004: the lane an act admin lane rule named (served when `applied`), and the rule. Codes only. */
  lane?: string
  laneRule?: string
  /** ADR 0004: the lane with every admin rule acting (observe ones as if on), when it differs from `lane`. */
  shadowLane?: string
  shadowLaneRule?: string
  /** The card's lineage kind; admin rules never change a sub-agent's tier. */
  lineageKind?: 'root' | 'subagent'
  /** The lineage's held opinion before this turn (same assessor id): its tier and the admin rule ids it acted on. */
  prev?: { tier: Tier; mark?: string[] }
}

export function hopTokenOf(v: string | string[] | undefined): HopToken {
  return v === undefined ? 'absent' : v === 'redacted' ? 'redacted' : 'other'
}

export type LogSink = (line: string) => void
export const stdoutSink: LogSink = (line) => { process.stdout.write(`${line}\n`) }

/** Short, stable, non-reversible lineage label for logs (never the raw session id). */
export function lineageLabel(lineage: string): string {
  return createHash('sha256').update(lineage).digest('hex').slice(0, 16)
}

export function loggedHeaders(h: Record<string, string | string[] | undefined>): RequestLog['headers'] {
  const out: Record<string, string> = {}
  for (const k of LOGGED_HEADERS) { const v = h[k]; if (typeof v === 'string') out[k] = v }
  return out
}

/** The call's cost; `region`: the serving Account's Region (a Mantle model is priced there when the catalog has it). */
export function costFor(catalog: PriceCatalog, model: string, usage: NormalizedUsage | undefined, serviceTier?: string, region?: string): CostBreakdown | undefined {
  const m = usage ? findModel(catalog, model) : undefined
  if (!m || !usage) return undefined
  try { return costOf(usage, priceIn(m, region), serviceTier) } catch { return undefined }
}

/**
 * 0.3c approximate bound for a billed call without usage: estPromptTokens × max(input, every cache-write rate) (the
 * long-context prices when the estimate exceeds 0.9 × their threshold, as chars/4 can undercount), plus the request's
 * output cap × the output rate. Undefined for a model the catalog does not price.
 */
export function costBound(catalog: PriceCatalog, model: string, s: RequestSummary, serviceTier?: string): { usd: number; partial: boolean } | undefined {
  const m = findModel(catalog, model)
  if (!m) return undefined
  const est = Math.max(0, s.prefix.estPromptTokens)
  // At the tier the attempt asked for (no response, so no reported tier); an unpriced tier uses the base price.
  const tp = tierPrice(m, serviceTier)
  const p = m.longContext && tp.longContext && est > 0.9 * m.longContext.aboveTokens ? tp.longContext : tp.price
  const writes = Object.values(p.cacheWrite).filter((n): n is number => typeof n === 'number')
  const inRate = Math.max(p.input, ...writes)
  const out = s.maxOutputTokens
  return { usd: (est * inRate + (out !== undefined ? out * p.output : 0)) / 1_000_000, partial: out === undefined }
}

export function hitRate(u: NormalizedUsage | undefined): number | undefined {
  return u && u.promptTokens > 0 ? u.cacheReadTokens / u.promptTokens : undefined
}

const sum = (r: Partial<Record<string, number>>): number => Object.values(r).reduce<number>((a, b) => a + (b ?? 0), 0)

/**
 * CloudWatch EMF document for one request (namespace LlmAutoRouter, low-cardinality dimensions). `known` bounds the
 * ServedModel dimension (anything else is 'other'; the raw id stays a truncated property).
 */
export interface EmfOptions {
  /** The configuration has Accounts: the Account dimension set is added (a deployment without Accounts gets none). */
  accounts?: boolean
}

export function emf(log: RequestLog, nowMs: number, known?: ReadonlySet<string>, o: EmfOptions = {}): Record<string, unknown> {
  const metrics: Array<{ Name: string; Unit: string; v: number }> = [{ Name: 'Requests', Unit: 'Count', v: 1 }]
  if (log.costUsd) metrics.push({ Name: 'CostUsd', Unit: 'None', v: log.costUsd.total })
  if (log.usage) {
    metrics.push({ Name: 'PromptTokens', Unit: 'Count', v: log.usage.promptTokens },
      { Name: 'CacheReadTokens', Unit: 'Count', v: log.usage.cacheReadTokens },
      { Name: 'CacheWriteTokens', Unit: 'Count', v: sum(log.usage.cacheWriteTokens) })
  }
  if (log.decision?.action === 'switch') metrics.push({ Name: 'Switches', Unit: 'Count', v: 1 })
  if (log.miss) metrics.push({ Name: 'Misses', Unit: 'Count', v: 1 })
  if (log.overheadMs !== undefined) metrics.push({ Name: 'OverheadMs', Unit: 'Milliseconds', v: log.overheadMs })
  if (log.upstreamTtfbMs !== undefined) metrics.push({ Name: 'UpstreamTtfbMs', Unit: 'Milliseconds', v: log.upstreamTtfbMs })
  // Only statuses Bedrock (or the network to it) produced: not router 400/413s, not client aborts (499) and not
  // requests the router ended itself at shutdown (503 `shutdown`).
  if (log.status >= 400 && log.kind === 'model' && log.servedModel !== undefined && !log.clientAborted && log.reason !== 'shutdown') metrics.push({ Name: 'UpstreamErrors', Unit: 'Count', v: 1 })
  if (log.failover) metrics.push({ Name: 'Failovers', Unit: 'Count', v: 1 })
  if (log.betaVeto) metrics.push({ Name: 'BetaVetoes', Unit: 'Count', v: 1 })
  // Bedrock Accounts (PR 4): retries on another Account, lineage moves (priced cold), moves that carried Account-bound
  // state (thinking signatures, encrypted reasoning), and Mantle output-TPM cutoffs.
  if (log.accountRetries?.length) metrics.push({ Name: 'AccountRetries', Unit: 'Count', v: log.accountRetries.length })
  if (log.accountSwitchedFrom) metrics.push({ Name: 'AccountSwitches', Unit: 'Count', v: 1 })
  if (log.accountSwitchBound) metrics.push({ Name: 'AccountSwitchesBound', Unit: 'Count', v: 1 })
  if (log.outputCutoff) metrics.push({ Name: 'OutputCutoffs', Unit: 'Count', v: 1 })
  const a = log.assessor
  if (a && !a.cached) {
    metrics.push({ Name: 'AssessorConsults', Unit: 'Count', v: 1 }, { Name: 'AssessorLatencyMs', Unit: 'Milliseconds', v: a.latencyMs })
    if (a.costUsd !== undefined) metrics.push({ Name: 'AssessorCostUsd', Unit: 'None', v: a.costUsd })
    if (a.status !== 'ok') metrics.push({ Name: 'AssessorUnavailable', Unit: 'Count', v: 1 })
  }
  if (a?.applied) metrics.push({ Name: 'AssessorApplied', Unit: 'Count', v: 1 })
  const statusClass = `${Math.floor(log.status / 100)}xx`
  const directives: Array<{ Namespace: string; Dimensions: string[][]; Metrics: Array<{ Name: string; Unit: string }> }> = [
    { Namespace: NAMESPACE, Dimensions: [['Dialect', 'ServedModel'], ['Mode']], Metrics: metrics.map(({ Name, Unit }) => ({ Name, Unit })) },
    // Outcome by status class and reason code: both low-cardinality (codes only; raw status/text stay properties).
    { Namespace: NAMESPACE, Dimensions: [['StatusClass'], ['StatusClass', 'Reason']],
      Metrics: metrics.filter((m) => m.Name === 'Requests' || m.Name === 'UpstreamErrors').map(({ Name, Unit }) => ({ Name, Unit })) },
  ]
  // Per Account (its code: at most ACCOUNT_LIMITS.accounts + 1 values, never an account id), and per Account and model:
  // an additional dimension set only (the sets above keep their identity), and only when the configuration has Accounts.
  if (log.account && o.accounts === true) {
    const per = new Set(['Requests', 'CostUsd', 'PromptTokens', 'CacheReadTokens', 'CacheWriteTokens', 'UpstreamErrors', 'UpstreamTtfbMs',
      'AccountRetries', 'AccountSwitches', 'AccountSwitchesBound', 'OutputCutoffs'])
    directives.push({ Namespace: NAMESPACE, Dimensions: [['Account'], ['Account', 'ServedModel']], Metrics: metrics.filter((m) => per.has(m.Name)).map(({ Name, Unit }) => ({ Name, Unit })) })
  }
  if (log.miss) directives.push({ Namespace: NAMESPACE, Dimensions: [['MissReason']], Metrics: [{ Name: 'Misses', Unit: 'Count' }] })
  // Security signal: one series per alert reason, so an alarm can watch it directly.
  const alert = alertOf(log)
  if (alert) directives.push({ Namespace: NAMESPACE, Dimensions: [['AlertReason']], Metrics: [{ Name: 'Alerts', Unit: 'Count' }] })
  const doc: Record<string, unknown> = {
    _aws: { Timestamp: nowMs, CloudWatchMetrics: directives },
    Dialect: log.dialect ?? 'none',
    ServedModel: log.servedModel === undefined ? 'none' : !known || known.has(log.servedModel) ? log.servedModel : 'other',
    ServedModelId: log.servedModel?.slice(0, 128) ?? 'none',
    Mode: log.decision?.mode ?? 'none',
    StatusClass: statusClass,
    Reason: reasonDimension(log.reason),
    ...(log.account && o.accounts === true ? { Account: log.account } : {}),
  }
  for (const m of metrics) doc[m.Name] = m.v
  if (log.miss) doc.MissReason = log.miss.reason
  if (log.upstreamError) doc.UpstreamError = log.upstreamError
  if (log.provider) doc.Provider = log.provider
  if (alert) { doc.Alerts = 1; doc.AlertReason = alert }
  doc.Status = log.status
  return doc
}

const NAMESPACE = 'LlmAutoRouter'

/** Reason code as a metric dimension: the part before ':', lower-case code characters only, else 'other'. */
export function reasonDimension(reason: string | undefined): string {
  if (!reason) return 'none'
  const code = reason.split(':', 1)[0]?.trim() ?? ''
  return /^[a-z0-9-]{1,40}$/.test(code) ? code : 'other'
}

/** Writes the log line and the EMF document; both are single-line JSON. */
export function emit(sink: LogSink, log: RequestLog, nowMs: number, known?: ReadonlySet<string>, o: EmfOptions = {}): void {
  sink(JSON.stringify(log))
  if (log.kind === 'model' || log.kind === 'error') sink(JSON.stringify(emf(log, nowMs, known, o)))
  else { const a = alertOf(log); if (a) sink(JSON.stringify(alertEmf(a, nowMs))) }
}

/** Security signals, one EMF series per reason (an alarm watches each). */
export function alertOf(log: RequestLog): string | undefined {
  if (log.hopToken === 'other') return 'hop-token-unexpected'
  if (log.identity === 'invalid:kid-unknown') return 'identity-kid-unknown'
  if (log.identity === 'invalid:keys-unavailable') return 'identity-keys-unavailable'
  return undefined
}

/** Alert-only EMF document, for rejected lines (they get no request metrics). */
export function alertEmf(reason: string, nowMs: number): Record<string, unknown> {
  return { _aws: { Timestamp: nowMs, CloudWatchMetrics: [{ Namespace: NAMESPACE, Dimensions: [['AlertReason']], Metrics: [{ Name: 'Alerts', Unit: 'Count' }] }] },
    AlertReason: reason, Alerts: 1 }
}
