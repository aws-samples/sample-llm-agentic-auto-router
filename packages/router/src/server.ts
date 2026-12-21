// Request pipeline (design §2.2): inbound check -> route -> summarize/decide -> beta veto -> body hints + model
// splice -> SigV4 forward (+ failover) -> relay -> record + log.
// A registry model (11-28 external providers, providers.ts) goes to its provider unsigned, with the provider's auth
// header and its upstream model name; Bedrock compatibility and profile rotation stay Bedrock-only.
import { randomUUID } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { Cap, CardContext, Decision, DecisionPatch, DeferredField, Engine, RecordOutcome, RequestSummary, StateStore } from '@auto-router/core'
import { AccessCapError, LaneError, PinNotPortableError, pinAllowedByCap, RETRYABLE_STATUS, tierOfPoolModel, tierWithinCap } from '@auto-router/core'
import { accountServes, API_KEY_DIALECTS, BEDROCK_PROVIDER, isApiKeyAccount, providerOf, serviceOf, splitModelId, type BedrockAccount, type ModelPrice, type PriceCatalog } from '@auto-router/pricing'
import { ASSESSOR_GRACE_MS, type AssessorTrace, type RouterAssessor } from './assessor.ts'
import { costBound, costFor, emit, hitRate, hopTokenOf, lineageLabel, loggedHeaders, stdoutSink, type LogSink, type RequestLog } from './account.ts'
import { betaVeto, parseBetas, type BetaTable } from './beta.ts'
import { chatTokenLimit, chatToolsReasoning, sanitizeMetadata, serviceTierFor, stripBetas } from './bedrock-compat.ts'
import { BodyError, dropArrayItems, readBody, spliceTopLevel, topLevelMembers } from './body.ts'
import { mantleUrl, type RouterConfig } from './config.ts'
import { createPrivatePath, type PrivatePath } from './private-path.ts'
import { failoverTargets, jitterMs, rotationTarget } from './failover.ts'
import { AccountCredentialsError, createAccountSigners, type AccountChoice, type AccountSigners } from './accounts.ts'
import type { AccountKeys } from './account-keys.ts'
import { candidatesFor, chooseAccount, classifyFailure, Cooldowns, isOutputCutoff, QUOTA_TYPE, redactIds, servingSetKey, type FailureKind } from './selection.ts'

/** In-request retries before the first byte (another Account, then another profile): at most this many (design Q12). */
export const MAX_RETRIES = 2
import { forward, upstreamHeaders, type Signer } from './forward.ts'
import { applyBodyHints, coreHeaders } from './hints.ts'
import { principalKey, type IdentityGate, type IdentityMode } from './identity.ts'
import { createInboundCheck, type InboundCheck } from './inbound.ts'
import { allowedModels, laneTiers, poolTiers } from './models.ts'
import { createProviders, headerTimeoutMs, providerHeaders, type Providers } from './providers.ts'
import { routeOf, upstreamUrl } from './routes.ts'
import { createRuntime, type Generation, type RuntimeRef } from './runtime.ts'
import { ASSESSOR_LIMITS, bakedDocument, resolveCap, resolveLane } from './settings.ts'
import { bodyErrorCode, errorCode, relay } from './stream.ts'

/**
 * Tier-assessor seam (parent design §3): core calls `extras.card(ctx)` lazily, only when it consults the assessor,
 * and passes the CardContext (current/parent tier, compactions, lineage kind). Wire `buildCard` from
 * @auto-router/assessor: `card: (summary, body, ctx) => buildCard(summary, body, ctx)`.
 */
export type CardBuilder = (summary: RequestSummary, body: unknown, ctx: CardContext, principal?: string) => unknown

export interface RouterDeps {
  config: RouterConfig
  /**
   * Generation holder (runtime.ts). Every request takes `runtime.current()` once and uses it to the end. Without it,
   * the router runs one fixed generation built from `config.policy`, `engine` and `assessor` (tests, no config source).
   */
  runtime?: RuntimeRef
  /** Engine for the fixed generation (ignored when `runtime` is given). */
  engine?: Engine
  store: StateStore
  /** SigV4 signer for bedrock-runtime (signing name `bedrock`). */
  signer: Signer
  /**
   * SigV4 signer for the Mantle Bedrock service (signing name `bedrock-mantle`), used for catalog models with service
   * `mantle`. Absent: `signer` (tests with a fake signer; main always passes one).
   */
  mantleSigner?: Signer
  /**
   * Signers of Accounts other than the Home account in the deploy Region (ADR 0006): default, built from config.accounts
   * and config.stsUrl (task-role credentials; AssumeRole for other AWS accounts). Tests inject fakes.
   */
  accountSigners?: AccountSigners
  /**
   * Bedrock API keys of API key Accounts (ADR 0008; account-keys.ts). Absent: such an Account is never usable (it
   * leaves selection; the configuration refuses them without ROUTER_ACCOUNT_KEY_PREFIX anyway).
   */
  accountKeys?: AccountKeys
  /** bedrock-mantle of another Region (tests: a fake). Default https://bedrock-mantle.<region>.api.aws. */
  mantleUpstreamFor?: (region: string) => URL
  /** Per-process (Account, model) cooldowns (tests share one between routers to stand for one task). Default: new. */
  cooldowns?: Cooldowns
  /** Random source of the weighted Account draw (tests). Default Math.random. */
  random?: () => number
  /**
   * The private-path check of another Region's bedrock-mantle (private-path.ts). Default: from
   * config.accountRegionCidrs with the system resolver; none when mantleUpstreamFor is given (tests: a fake upstream).
   */
  privatePath?: PrivatePath
  /**
   * Registry provider upstreams of generations that carry none (Generation.providers: main's runtime builds one set per
   * generation). Default: built from config.providers with process.env and no Secrets Manager reader.
   */
  providers?: Providers
  inbound?: InboundCheck
  sink?: LogSink
  fetchImpl?: typeof fetch
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  card?: CardBuilder
  /**
   * Tier assessor of the fixed generation (createRouterAssessor; ignored when `runtime` is given: the generation
   * carries its own). Supplies the card builder (unless `card` is given) and logs each consultation. The engine must
   * have been created with its `engineOptions`.
   */
  assessor?: RouterAssessor
  betaTable?: BetaTable
  /**
   * The request's verified principal key "<user|client>:<id>" (C2 identity), or undefined when unattributed. It
   * selects the access cap (design 0.16: principals.json, then the group default). Never a client-asserted header.
   */
  principalOf?: (req: IncomingMessage) => string | undefined
  /**
   * Identity gate (identity.ts): verifies the client's token from the identity header and applies blocks and budget
   * stops. Its verified principal selects the cap (principalOf is then ignored). Absent: identity off.
   */
  identity?: IdentityGate
}

export interface Router {
  server: Server
  handle(req: IncomingMessage, res: ServerResponse, slot?: LogSlot): Promise<void>
  /**
   * Shutdown (task 11-09-router-observe-assessor C(b)): a request whose assessor consultation did not block it writes
   * its log line once the consultation ends, after the response. drain() waits up to `maxMs` for those lines, then
   * writes the rest at once with the consultation logged as unavailable:shutdown (and so does any later one).
   */
  drain(maxMs?: number): Promise<void>
  /**
   * Graceful stop (design review 2026-11-17), after the server stopped accepting connections: requests in flight
   * may finish for `graceMs`; the router then ends the rest itself, so each still writes its log line with the usage
   * billed so far (reason `shutdown`) instead of being lost to SIGKILL. Ends with drain(). Resolves within
   * graceMs + SHUTDOWN_LOG_MS with the number of requests that were in flight and that were cut.
   */
  shutdown(graceMs: number): Promise<{ inFlight: number; cut: number }>
}

/** After the grace: the longest wait for deferred consultation lines, then for the lines of the cut requests. */
export const SHUTDOWN_DRAIN_MS = 2000
// A cut request still records its state, at worst a read and two writes that each time out and retry (state-store.ts).
export const SHUTDOWN_SETTLE_MS = 5000
export const SHUTDOWN_LOG_MS = SHUTDOWN_DRAIN_MS + SHUTDOWN_SETTLE_MS

/**
 * One request in flight. `cut`: shutdown() ended it (its abort then is not the client leaving). `relaying`: the answer
 * has started, so ending it means dropping the client connection (which also frees a write waiting on a slow client).
 */
interface Flight { abort: AbortController; cut: boolean; relaying: boolean; res: ServerResponse }

/** Rejects when shutdown() cuts the flight (not when its client leaves). */
class ShutdownCut extends Error {}
function cutOf(f: Flight): Promise<never> {
  return new Promise((_, reject) => {
    const check = (): void => { if (f.cut) reject(new ShutdownCut()) }
    if (f.abort.signal.aborted) check()
    else f.abort.signal.addEventListener('abort', check, { once: true })
  })
}

/**
 * Default drain bound: the longest consultation (assessor timeoutMs at its maximum plus core's grace) and a margin.
 * shutdown() uses the shorter SHUTDOWN_DRAIN_MS: it runs after the grace, when only the consultations of the most
 * recent requests can still be pending.
 */
export const DRAIN_MAX_MS = ASSESSOR_LIMITS.timeoutMaxMs + ASSESSOR_GRACE_MS + 500

/** Lets the server wrapper log a request whose handler threw (review fix 11). */
export interface LogSlot {
  log?: RequestLog
  emitted?: boolean
  /** The generation an earlier check of this request used (Expect: 100-continue), so the request keeps it (I1). */
  gen?: Generation
}

function json(res: ServerResponse, status: number, body: unknown, close = false): void {
  if (res.headersSent) { res.destroy(); return }
  const text = JSON.stringify(body)
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text), ...(close ? { connection: 'close' } : {}) })
  res.end(text)
}

/** 403: answer, then drop the connection after a short grace so an unauthenticated peer cannot keep it. */
function forbid(res: ServerResponse): void {
  json(res, 403, { error: 'forbidden' }, true)
  setTimeout(() => res.socket?.destroy(), 250).unref()
}

const MAX_REASON = 200
// Neutral wording: a request reaches a lane through its caller's binding or because its session is already in one.
const LANE_ERROR: Record<LaneError['code'], string> = {
  'lane-unavailable': 'your requests are bound to a lane that is not available',
  'lane-pin-outside': 'the model is outside the lane this request is served in',
  'lane-no-model': 'the lane this request is served in has no model for this API',
  'lane-context': 'no model of the lane this request is served in fits this request',
  'lane-not-portable': 'the conversation carries state that cannot move into the lane this request is served in',
  'lane-conflict': 'this session is in another sealed lane than the one your requests are bound to: start a new session',
  'lane-retired': 'the sealed lane this session is in was removed: start a new session',
}
const IDENTITY_ERROR: Record<401 | 403 | 429, string> = { 401: 'unauthorized', 403: 'forbidden', 429: 'budget exceeded' }

/**
 * Model discovery answer (the gateway calls GET <endpoint>/v1/models when it creates an inference provider target).
 * One list that is valid as both the OpenAI shape (object/data/id/owned_by/created) and the Anthropic shape
 * (data/id/type/display_name/created_at/has_more/first_id/last_id). It lists the router aliases only.
 */
export function modelList(aliases: Record<string, unknown>, nowMs: number): Record<string, unknown> {
  const created = Math.floor(nowMs / 1000)
  const createdAt = new Date(created * 1000).toISOString()
  const data = Object.keys(aliases).sort().map((id) => ({ id, object: 'model', type: 'model', created, created_at: createdAt, display_name: id, owned_by: 'llm-auto-router' }))
  return { object: 'list', data, has_more: false, first_id: data[0]?.id ?? null, last_id: data.at(-1)?.id ?? null }
}

const reasonCode = (reason: string): string => reason.split(':', 1)[0]?.trim() || 'unknown'

/** A Responses `input` item of type reasoning (what the strip may drop). */
const isReasoningItem = (v: unknown): boolean => typeof v === 'object' && v !== null && (v as { type?: unknown }).type === 'reasoning'

/** The logged decision: codes, models and numbers only (the reason is truncated). */
function decisionLog(d: Decision): NonNullable<RequestLog['decision']> {
  return {
    action: d.action, point: d.point, mode: d.mode, model: d.model, reason: d.reason.slice(0, MAX_REASON),
    policyVersion: d.policyVersion,
    ...(d.wouldChoose ? { wouldChoose: d.wouldChoose } : {}), ...(d.estimate ? { estimate: d.estimate } : {}),
    ...(d.projected ? { projected: d.projected } : {}),
    ...(d.projectedAssessed ? { projectedAssessed: d.projectedAssessed } : {}),
    ...(d.lane ? { lane: { ...d.lane } } : {}),
  }
}

/**
 * Response header values come from core and, for pins, from the client (body `model` or `x-router-pin`).
 * node:http throws on control or non-Latin-1 characters, which would only surface after the upstream call, so
 * anything outside visible ASCII is replaced.
 */
const headerSafe = (v: string, max = 256): string => v.slice(0, max).replace(/[^\x20-\x7e]/g, '?')

export function createRouter(deps: RouterDeps): Router {
  const { config, store, signer } = deps
  const mantleSigner = deps.mantleSigner ?? signer
  const mantleUpstream = config.mantleUpstream ?? mantleUrl(config.region)
  const accountSigners = deps.accountSigners ?? (config.accounts
    ? createAccountSigners({ region: config.region, homeAccountId: config.accounts.homeAccountId, stsUrl: config.stsUrl ?? new URL(`https://sts.${config.region}.amazonaws.com`),
      ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}) })
    : undefined)
  const mantleFor = (region: string): URL => (region === config.region ? mantleUpstream : deps.mantleUpstreamFor?.(region) ?? mantleUrl(region))
  const random = deps.random ?? Math.random
  // The Bedrock service of a model, per generation catalog (an id → entry map, built once per catalog).
  const entries = new WeakMap<PriceCatalog, Map<string, ModelPrice>>()
  const entryOf = (catalog: PriceCatalog, model: string): ModelPrice | undefined => {
    let m = entries.get(catalog)
    if (!m) { m = new Map(catalog.models.map((x) => [x.modelId, x])); entries.set(catalog, m) }
    return m.get(model)
  }
  const inbound = deps.inbound ?? createInboundCheck(config.hopAuth)
  const sink = deps.sink ?? stdoutSink
  // Access failures cool an (Account, model) for 10 min and write an alert line (codes only).
  const cooldowns = deps.cooldowns ?? new Cooldowns(deps.now ?? Date.now, random, (line) => sink(JSON.stringify({ ts: new Date((deps.now ?? Date.now)()).toISOString(), ...line })))
  const now = deps.now ?? Date.now
  const privatePath = deps.privatePath ?? (deps.mantleUpstreamFor ? undefined
    : createPrivatePath({ cidrs: config.accountRegionCidrs ?? {}, now, alert: (line) => sink(JSON.stringify({ ts: new Date(now()).toISOString(), ...line })) }))
  let retainedAccounts: unknown
  let keysSeq = -Infinity
  let keysAccounts: unknown
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  // upstream-503-once[:<n>]: the n-th upstream attempt of this process (first tries and failovers alike) gets a 503.
  const faultAt = config.fault.startsWith('upstream-503-once') ? Number(config.fault.split(':')[1] ?? 1) : 0
  let upstreamAttempts = 0
  const pauseMs = config.fault.startsWith('pause-after-first-frame:') ? Number(config.fault.split(':')[1]) : 0
  const runtime: RuntimeRef = deps.runtime ?? fixedRuntime(deps, sink)
  // Generations built without upstream sets (fixed runtime, hand-built runtimes) use these.
  const fallbackProviders = deps.providers ?? createProviders(config.providers)
  // Every model a decision may name under any accepted configuration (I4: the IAM grant). Decisions, failover
  // targets and the EMF ServedModel bound use it; client-supplied concrete ids use the generation's pinAllowed.
  // The deploy's base grant, extended per generation by the models granted at runtime (catalog/universe.json) and by
  // the registry models of its catalog (never IAM-granted: the registry itself allows them).
  const baseUniverse = config.modelUniverse ?? defaultUniverse(config, runtime.current())
  const universes = new WeakMap<ReadonlySet<string>, WeakMap<ReadonlySet<string>, ReadonlySet<string>>>()
  const universeOf = (g: Generation): ReadonlySet<string> => {
    if (g.granted.size === 0 && g.external.size === 0) return baseUniverse
    let byExternal = universes.get(g.granted)
    if (!byExternal) { byExternal = new WeakMap(); universes.set(g.granted, byExternal) }
    let u = byExternal.get(g.external)
    if (!u) { u = new Set([...baseUniverse, ...g.granted, ...g.external]); byExternal.set(g.external, u) }
    return u
  }
  /** Identity mode of a generation: the document's identity.mode, else the env default (off without identity). */
  const identityMode = (g: Generation): IdentityMode => g.document.identity?.mode ?? config.identity?.mode ?? 'off'
  // Log lines waiting for a deferred assessor consultation (C(b)); drain() cuts them short at shutdown.
  const waiting = new Set<Promise<unknown>>()
  let cut: () => void = () => undefined
  const cutoff = new Promise<'cut'>((ok) => { cut = () => ok('cut') })
  async function drain(maxMs = DRAIN_MAX_MS): Promise<void> {
    if (waiting.size > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined
      await Promise.race([Promise.allSettled([...waiting]), new Promise((ok) => { timer = setTimeout(ok, maxMs) })])
      clearTimeout(timer)
    }
    cut()
    await Promise.allSettled([...waiting])
  }

  // Requests in flight (shutdown): every handler registers here until its log line is written.
  const inflight = new Set<Flight>()
  let stopping = false
  // After the cut: whatever still arrives on a kept-alive connection is refused (nobody would be left to end it).
  let closing = false
  let idleWaiters: Array<() => void> = []
  /** Resolves when nothing is in flight, or after `ms`. */
  const idleWithin = (ms: number): Promise<void> => new Promise((ok) => {
    if (inflight.size === 0) { ok(); return }
    const timer = setTimeout(done, ms)
    function done(): void { clearTimeout(timer); idleWaiters = idleWaiters.filter((w) => w !== done); ok() }
    idleWaiters.push(done)
  })
  async function shutdown(graceMs: number): Promise<{ inFlight: number; cut: number }> {
    stopping = true
    const inFlight = inflight.size
    await idleWithin(graceMs)
    closing = true
    const cutNow = [...inflight]
    for (const f of cutNow) {
      f.cut = true
      f.abort.abort()
      if (f.relaying) f.res.destroy()
    }
    await drain(SHUTDOWN_DRAIN_MS)
    await idleWithin(SHUTDOWN_SETTLE_MS)
    return { inFlight, cut: cutNow.length }
  }

  async function handle(req: IncomingMessage, res: ServerResponse, slot: LogSlot = {}): Promise<void> {
    const flight: Flight = { abort: new AbortController(), cut: false, relaying: false, res }
    inflight.add(flight)
    try {
      await serve(req, res, slot, flight)
    } finally {
      inflight.delete(flight)
      if (inflight.size === 0) for (const w of [...idleWaiters]) w()
    }
  }

  async function serve(req: IncomingMessage, res: ServerResponse, slot: LogSlot, flight: Flight): Promise<void> {
    const t0 = now()
    // Stopping: no connection is reused, so the hop opens its next one to a task that stays. Called before every
    // answer, as a request may have arrived before SIGTERM and be answered after it.
    const closeIfStopping = (): void => { if (stopping && !res.headersSent) res.setHeader('connection', 'close') }
    closeIfStopping()
    // The universe of the generation in force (the request's own once it took one, below).
    let universe = universeOf(slot.gen ?? runtime.current())
    const route = routeOf(req.method, req.url)
    if (route.kind === 'health') { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('ok'); return }
    const log: RequestLog = { ts: new Date(t0).toISOString(), reqId: randomUUID(), kind: 'rejected', status: 0 }
    slot.log = log
    if (config.fault !== 'none') log.fault = config.fault // E2E fault revisions stamp every line
    const respond = (status: number, body?: unknown) => {
      log.status = status
      log.durationMs = now() - t0
      closeIfStopping()
      if (body !== undefined) json(res, status, body)
    }
    const emitLog = () => {
      slot.emitted = true
      emit(sink, log, now(), universe, { accounts: runtime.current().document.accounts !== undefined })
    }
    const finish = (status: number, body?: unknown) => { respond(status, body); emitLog() }
    // After decide (C(b)): a consultation that did not block the request lands on the same line, after the response.
    let late: { fields: ReadonlySet<DeferredField>; patch: Promise<DecisionPatch> } | undefined
    let trace: AssessorTrace = {}
    let tDecide = t0
    const settleLog = async (): Promise<void> => {
      let patch: DecisionPatch | undefined
      let shutdown = false
      if (late) {
        const w = Promise.race([late.patch, cutoff])
        waiting.add(w)
        const r = await w
        waiting.delete(w)
        if (r === 'cut') shutdown = true
        else patch = r
      }
      if (patch) {
        decision = { ...decision, ...patch }
        if (log.decision) log.decision = decisionLog(decision)
      }
      const deferred = late?.fields.has('assessment') === true
      if (!assessor) return
      const d = shutdown && deferred
        ? { ...decision, assessment: { assessorId: assessor.id, status: 'unavailable' as const, latencyMs: now() - tDecide, applied: false } }
        : decision
      const a = assessor.logOf(d, trace)
      if (!a) return
      if (deferred) a.deferred = true
      if (shutdown && deferred) a.outcome = 'unavailable:shutdown'
      log.assessor = a
    }
    const finishSettled = async (status: number, body?: unknown) => { respond(status, body); await settleLog(); emitLog() }
    if (route.kind === 'not-found') { log.reason = 'not-found'; finish(404, { error: 'not found' }); return }
    if (closing) { log.reason = 'shutdown'; req.resume(); finish(503, { error: 'router shutting down' }); return }
    log.hopToken = hopTokenOf(req.headers['x-amz-security-token'])
    // Registered before the first await: a client that leaves while the body is read or core decides must not
    // trigger (and pay for) an upstream call.
    const abort = flight.abort
    res.on('close', () => { if (!res.writableFinished) abort.abort() })
    // shutdown() ended this request before any byte of an answer: 503, so the caller may retry (on another task).
    const cutBeforeAnswer = async (): Promise<void> => {
      log.reason = 'shutdown'
      await finishSettled(503, { error: 'router shutting down' })
    }

    // 1. Hop authentication, before the body is read.
    const auth = inbound(req.headers, { discovery: route.kind === 'models' })
    if (auth.sourceArn) log.sourceArn = auth.sourceArn
    if (!auth.ok) { log.reason = auth.reason; req.resume(); forbid(res); finish(403); return }
    // One generation for the whole request (I1): decide, beta veto, model checks, failover, record and the log line.
    const gen = slot.gen ?? runtime.current()
    // The generation's provider upstreams (its document's providers section, or the baked registry).
    const providers = gen.providers ?? fallbackProviders
    universe = universeOf(gen)
    const catalog = gen.catalog
    if (route.kind === 'models') { req.resume(); log.reason = 'models'; finish(200, modelList(gen.policy.aliases, now())); return }
    const { engine } = gen
    const assessor = gen.assessor
    const known = (id: string) => gen.aliases.has(id) || gen.pinAllowed.has(id)
    // 1b. Verified principal, before the body (model discovery above carries no client token). The mode is the
    // generation's (document over env). Rejections are 401/403/429, not router failures; the gateway has no fallback.
    let principal = deps.principalOf?.(req)
    if (deps.identity) {
      const id = deps.identity.check(req.headers, identityMode(gen))
      principal = id.principal?.id !== undefined ? principalKey(id.principal) : undefined
      if (id.principal) {
        const group = principal !== undefined ? gen.principals.get(principal)?.group : undefined
        log.principal = { ...id.principal, ...(group ? { group } : {}) }
      }
      if (id.identity) log.identity = id.identity
      if (!id.ok) { log.configVersion = gen.configVersion; log.reason = id.code; req.resume(); finish(id.status, { error: IDENTITY_ERROR[id.status], code: id.code }); return }
    }
    const resolved = resolveCap(gen.document.access, gen.principals, principal)
    // ADR 0004: a bound caller is served inside its sealed lane only; a binding the policy cannot honour is refused.
    const bound = resolveLane(gen.policy, gen.principals, principal)
    const laneName = bound.lane
    if (bound.refuse !== undefined) {
      log.configVersion = gen.configVersion
      log.reason = bound.refuse
      req.resume()
      finish(403, { error: 'your requests are bound to a lane that is not available', code: bound.refuse })
      return
    }
    if (laneName !== undefined) log.lane = laneName
    // A cap's maxTier does not apply inside a lane (lanes are not ranked against tiers).
    const cap: Cap | undefined = laneName === undefined && (resolved.cap?.maxTier !== undefined || resolved.cap?.allowPins?.length) ? resolved.cap : undefined
    log.configVersion = gen.configVersion
    log.catalogVersion = catalog.version
    log.kind = 'model'
    log.dialect = route.dialect
    log.headers = loggedHeaders(req.headers)
    if (config.fault === 'router-503') { log.reason = 'fault-inject:router-503'; req.resume(); finish(503, { error: 'router unavailable' }); return }

    // 2. Body.
    let raw: Buffer
    let body: Record<string, unknown>
    try {
      // A body still arriving when shutdown() cuts the request would otherwise hold it past the exit, unlogged.
      raw = await Promise.race([readBody(req, config.maxBodyBytes), cutOf(flight)])
      log.bodyBytes = raw.length
      const parsed: unknown = JSON.parse(raw.toString('utf8'))
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new BodyError(400, 'JSON object required')
      // JSON.parse keeps the last duplicate while other parsers keep the first: refuse any duplicate top-level key.
      const names = topLevelMembers(raw).members.map((m) => m.key)
      if (new Set(names).size !== names.length) throw new BodyError(400, 'duplicate top-level key')
      body = parsed as Record<string, unknown>
    } catch (e) {
      if (e instanceof ShutdownCut) {
        log.reason = 'shutdown'
        res.once('finish', () => req.destroy()) // the rest of the body is not read
        finish(503, { error: 'router shutting down' })
        return
      }
      const status = e instanceof BodyError ? e.status : 400
      log.reason = status === 413 ? 'body-too-large' : 'invalid-json'
      if (status === 413) res.setHeader('connection', 'close')
      finish(status, { error: status === 413 ? 'request body too large' : 'invalid JSON body' })
      return
    }
    const tBody = now()
    log.bodyReadMs = tBody - t0
    const stream = body.stream === true
    log.stream = stream
    if (typeof body.model === 'string') {
      log.requested = known(body.model) ? body.model : 'other'
      log.requestedLength = body.model.length
    }

    // 3. Decide.
    let summary: RequestSummary
    let decision: Decision
    try {
      summary = engine.summarize(route.dialect, body, coreHeaders(req.headers), tBody)
      log.lineage = lineageLabel(summary.session.lineage)
      log.session = lineageLabel(summary.session.root)
      // Task 11-23: a client's own session id (Codex turn metadata) can win over the x-router-session it sent; the
      // label of the header value stays on the line, so a client still joins its runs to log lines by it.
      // Trimmed as core trims it, so the label equals the one a header-keyed line carries.
      const xrs = typeof req.headers['x-router-session'] === 'string' ? req.headers['x-router-session'].trim() : ''
      if (xrs !== '' && summary.session.source !== 'cooperative') log.clientSession = lineageLabel(xrs)
      if (summary.hints.compactionRequest) log.compactionRequest = true
      if (summary.hints.sideCall) log.sideCall = summary.hints.sideCall
      // Concrete ids (body model or x-router-hint pin) are limited to the policy's models (review fix 5).
      const pin = summary.hints.pin
      const bodyKnown = gen.aliases.has(summary.requestedModel) || gen.pinAllowed.has(summary.requestedModel)
      // Fix 2026-11-29: Codex names a built-in small model of its own on the thread-title side call (a bare OpenAI id,
      // not a pool id), which core serves on the fast tier anyway. Such a body model is dropped, not refused (the title
      // request failed with 400 while its turn went through); an allowed one stays a pin, an x-router-pin is checked.
      // Fix 2026-12-10: the same for its auto-review guardian (live gpt-5.6-luna: each refusal rejected the action).
      const ignoreBodyModel = !bodyKnown && summary.hints.sideCall !== undefined
      if ((!bodyKnown && !ignoreBodyModel) || (pin !== undefined && !gen.pinAllowed.has(pin))) {
        log.reason = 'pin-not-allowed'
        finish(400, { error: 'model not allowed', code: 'pin-not-allowed' })
        return
      }
      if (ignoreBodyModel) log.bodyModelIgnored = true
      // Pins against the caller's cap (design 0.3a/0.16): checked at once (access semantics), after pin-not-allowed.
      const pinned = pin ?? (gen.aliases.has(summary.requestedModel) || ignoreBodyModel ? undefined : summary.requestedModel)
      if (cap && pinned !== undefined && !pinAllowedByCap(cap, pinned, tierOfPoolModel(gen.policy, catalog, route.dialect, pinned))) {
        log.reason = 'access-cap'
        finish(400, { error: `model above your tier limit (${cap.maxTier})`, code: 'access-cap' })
        return
      }
      tDecide = now()
      const card = deps.card ?? assessor?.card
      // deferAssessment (C(b)): core does not hold the served decision for a consultation whose opinion cannot change it.
      const extras = card || cap || assessor || ignoreBodyModel || laneName !== undefined
        ? { ...(card ? { card: (ctx: CardContext) => card(summary, body, ctx, principal) } : {}), ...(cap ? { cap } : {}), ...(assessor ? { deferAssessment: true } : {}),
            ...(ignoreBodyModel ? { ignoreBodyModel: true as const } : {}), ...(laneName !== undefined ? { lane: laneName } : {}) }
        : undefined
      if (assessor) {
        // Consultation happens inside decide() (core bounds it); the trace collects its structured audit fields, also
        // after decide() returned (AsyncLocalStorage follows the consultation).
        const r = await assessor.traced(() => engine.decide(summary, extras))
        decision = r.value
        trace = r.trace
      } else {
        decision = await engine.decide(summary, extras)
      }
      log.decideMs = now() - tDecide // the served decision; includes the consultation only when it blocked (auto + auto)
      late = engine.settle?.(summary)
    } catch (e) {
      if (e instanceof PinNotPortableError) {
        // A pin to another provider's model with state that cannot cross a provider (11-28): a client error, before any
        // upstream call. Codes only: the blocking state tags.
        log.reason = e.code
        log.pinNotPortable = e.tags
        finish(400, { error: 'the conversation carries state that cannot move to the pinned model of another provider', code: e.code })
        return
      }
      if (e instanceof LaneError) {
        // ADR 0004: what a sealed lane cannot serve is refused before any upstream call, never sent elsewhere. 4xx only.
        log.reason = e.code
        const status = e.code === 'lane-unavailable' || e.code === 'lane-pin-outside' ? 403 : e.code === 'lane-conflict' || e.code === 'lane-retired' ? 409 : 400
        finish(status, { error: LANE_ERROR[e.code], code: e.code })
        return
      }
      if (e instanceof AccessCapError) {
        // Access rejection, not a router failure: return 400 with the cap code; the gateway has no fallback.
        log.reason = e.code
        finish(400, { error: e.code === 'access-cap' ? `no model within your tier limit (${cap?.maxTier})` : `no model within your tier limit (${cap?.maxTier}) fits this request`, code: e.code })
        return
      }
      log.kind = 'error'
      log.error = (e as Error).name
      log.reason = 'decide-failed'
      finish(503, { error: 'no eligible model' }) // Returned to the client; the gateway has no fallback.
      return
    }

    // 4. Beta veto (Messages only): deny list, never in observe mode, never to a lower tier.
    // Bedrock compatibility (bedrock-compat.ts): betas Bedrock rejects are dropped from the header before the veto
    // sees them, so the veto and the upstream request use the same list. A registry provider drops its own
    // quirks.anthropicBetaDeny instead (11-28); when the veto moves to another provider's model, the header is
    // stripped again for that provider.
    const betaHeader = typeof req.headers['anthropic-beta'] === 'string' ? req.headers['anthropic-beta'] : undefined
    const stripFor = (model: string): { header: string | undefined; stripped: string[] } => {
      if (route.dialect !== 'anthropic-messages') return { header: betaHeader, stripped: [] }
      const p = providerOf(model)
      return p === BEDROCK_PROVIDER ? stripBetas(betaHeader) : stripBetas(betaHeader, providers.get(p)?.def.quirks?.anthropicBetaDeny ?? [])
    }
    let compat = stripFor(decision.model)
    if (route.dialect === 'anthropic-messages') {
      const betas = parseBetas(compat.header)
      if (betas.length) {
        const current = (await store.get(summary.session.lineage))?.current
        // A veto moves up a tier, never above the caller's cap; in a lane, only to another model of the lane.
        const pool = decision.lane !== undefined ? laneTiers(gen.policy, decision.lane.name, route.dialect)
          : poolTiers(gen.policy, catalog, route.dialect).filter((m) => tierWithinCap(cap, m.tier))
        const before = providerOf(decision.model)
        const v = betaVeto(decision, betas, { ...(current ? { current } : {}), pool }, deps.betaTable)
        decision = v.decision
        if (v.vetoed) log.betaVeto = v.vetoed
        if (providerOf(decision.model) !== before) compat = stripFor(decision.model)
      }
    }
    const sanitized: string[] = compat.stripped.map((b) => `beta:${b}`)
    // Defensive: core returns pool models, allowed pins, or a hard-locked lineage's current model, which an earlier
    // generation may have chosen (I3), so the bound is the universe, not this generation's policy.
    if (!universe.has(decision.model)) {
      log.reason = 'pin-not-allowed'
      await finishSettled(400, { error: 'model not allowed', code: 'pin-not-allowed' })
      return
    }
    log.decision = decisionLog(decision)
    // The request's provider: fixed for every attempt (profile rotation stays on Bedrock; core moves a failing
    // conversation to a sibling of any provider on its next call).
    const providerId = providerOf(decision.model)
    const bedrock = providerId === BEDROCK_PROVIDER
    const ext = bedrock ? undefined : providers.get(providerId)
    log.provider = providerId
    if (!bedrock && !ext) {
      // Not reachable with a valid configuration (the catalog's registry models come from the same registry).
      log.reason = 'provider-unknown'
      await finishSettled(502, { error: 'upstream unavailable' })
      return
    }
    // The Account that serves a Bedrock request (ADR 0006): the lineage's sticky assignment (lineage state, every task
    // sees it), drawn by weight at lineage start, after a cooldown or at a cold break point; a response chain keeps it.
    if (gen.document.accounts !== retainedAccounts) {
      retainedAccounts = gen.document.accounts
      accountSigners?.retain?.(gen.document.accounts?.accounts ?? [])
    }
    // New API key Accounts' keys are read in the background: until then such an Account is left out of the draw. Only
    // for the newest document seen: a request still on an older generation must not drop a newer one's Accounts
    // (PR #14 review N5).
    if (deps.accountKeys && gen.seq >= keysSeq && gen.document.accounts !== keysAccounts) {
      keysSeq = gen.seq
      keysAccounts = gen.document.accounts
      void deps.accountKeys.use(gen.document.accounts?.accounts ?? [])
    }
    const chainLocked = summary.previousResponseId !== undefined || decision.point === 'hard-lock-response-chain'
    const section = gen.document.accounts
    // The assignment of the model's serving set, as decide() read it from the lineage (or a chain's resp: alias): no
    // state read here. A model with another serving set has its own assignment (review S3).
    const setOf = (model: string) => { const c = candidatesFor(model, entryOf(catalog, model), section, config.region); return { cands: c, key: servingSetKey(c) } }
    const assignedFor = (model: string): string | undefined => decision.accounts?.[setOf(model).key]
    // A compaction request keeps its warm model and history: only the turn after a compaction re-draws (review S9).
    const point = decision.point === 'compaction' && summary.hints.compactionRequest ? undefined : decision.point
    // An API key Account serves only with a usable key (saved, bound to its account and Region, unexpired) and only the
    // OpenAI dialects (ADR 0008): otherwise it is left out of the draw, which is no failure (no cooldown). The serving
    // set (setOf) keeps it, so an expiring key does not change any lineage's assignment key.
    const keyUsable = (a: BedrockAccount) => !isApiKeyAccount(a) || (API_KEY_DIALECTS.includes(route.dialect) && deps.accountKeys?.get(a) !== undefined)
    /** The model's serving Accounts that can be called now (a model's only one is never cooled). */
    const usableCands = (model: string) => setOf(model).cands.filter((x) => x.choice.account === undefined || keyUsable(x.choice.account))
    const pick = (model: string, o: { exclude?: ReadonlySet<string>; sticky?: boolean } = {}) => {
      const assigned = o.sticky !== false ? assignedFor(model) : undefined
      // A response chain stays on its Account even when that is an API key Account without a usable key: the call then
      // fails as the Account's (account-key), never moves to an Account that does not hold the response.
      const locked = o.sticky !== false && chainLocked
      return chooseAccount({
        model, entry: entryOf(catalog, model), section, deployRegion: config.region, cooldowns, random, chainLocked: locked,
        ...(locked && assigned !== undefined ? {} : { usable: keyUsable }),
        ...(assigned !== undefined ? { assigned } : {}), ...(o.sticky !== false && point !== undefined ? { point } : {}), ...(o.exclude ? { exclude: o.exclude } : {}),
      })
    }
    /** What record() learns about the serving Account: its serving set, and that set's other models on a switch. */
    const accountOutcome = (model: string, code: string): Pick<RecordOutcome, 'account'> => {
      const { key } = setOf(model)
      const was = assignedFor(model)
      if (was === undefined || was === code) return { account: { set: key, code } }
      const setModels = catalog.models.filter((m) => m.modelId !== model && setOf(m.modelId).key === key).map((m) => m.modelId)
      return { account: { set: key, code, ...(setModels.length ? { setModels } : {}) } }
    }
    /** A capacity failure outside 429/5xx that core records like a 429 (design Q6): ServiceQuotaExceededException. */
    const failureFlags = (j: { code?: string }): Pick<RecordOutcome, 'capacity'> => (j.code === QUOTA_TYPE ? { capacity: true } : {})
    const isHomeHere = (c: AccountChoice) => c.account === undefined && c.region === config.region
    const usable = (c: AccountChoice | undefined): c is AccountChoice => c !== undefined && (isHomeHere(c) || accountSigners !== undefined)
    const chosen = bedrock ? pick(decision.model) : undefined
    let choice = chosen?.choice
    if (bedrock && !usable(choice)) {
      log.reason = 'no-account'
      await finishSettled(503, { error: 'no Account serves this model', code: 'no-account' })
      return
    }
    if (choice) {
      log.account = choice.code
      // The serving Account's Region when it is not the deploy Region: the call is priced there (usage-ingest too).
      if (choice.region !== config.region) log.accountRegion = choice.region
      if (chosen?.how === 'fallback') log.accountFallback = true
      if (chosen?.how === 'cooling') log.accountCooling = true
    }
    const signerOf = (model: string, c: AccountChoice): Signer => {
      const svc = serviceOf(entryOf(catalog, model)) === 'mantle' ? 'bedrock-mantle' : 'bedrock'
      if (isHomeHere(c)) return svc === 'bedrock-mantle' ? mantleSigner : signer
      return accountSigners!.signerFor(c, svc)
    }
    // External Chat streams always ask for usage (it is the only usage there is), stripped again unless the deploy
    // chose `inject` for every client.
    const hints = ext && route.dialect === 'openai-chat' && config.hints.chatIncludeUsage === 'off' ? { ...config.hints, chatIncludeUsage: 'inject-strip' as const } : config.hints

    // 5. Opt-in hints, then the model splice.
    let baseBody: Buffer
    let stripUsage = false
    try {
      const h = applyBodyHints(route.dialect, raw, body, hints)
      stripUsage = h.stripUsage
      if (h.applied.length) log.hints = h.applied
      let b = h.body
      if (route.dialect === 'anthropic-messages' && bedrock) {
        const m = sanitizeMetadata(b, body)
        if (m.edited) { b = m.body; sanitized.unshift('user_id') }
      }
      if (sanitized.length) log.sanitized = sanitized
      // Task 11-20 (portability 'strip-upgrade'): drop the previous models' encrypted reasoning items named by the
      // decision, by the summary's item keys (re-checked against the parsed body). Every attempt, failover included,
      // forwards this body. The log carries counts only.
      if (decision.strip && route.dialect === 'openai-responses') {
        const keys = new Set(decision.strip.keys)
        const input = Array.isArray(body.input) ? (body.input as unknown[]) : []
        const idx = (summary.reasoningItems ?? []).filter((r) => keys.has(r.key) && isReasoningItem(input[r.index])).map((r) => r.index)
        // Nothing to drop (e.g. a string `input` or a compacted history): the body is not rescanned or rejected.
        const d = idx.length > 0 ? dropArrayItems(b, 'input', idx) : { body: b, dropped: 0 }
        b = d.body
        log.strip = { tag: decision.strip.tag, dropped: d.dropped, keys: keys.size }
      }
      baseBody = b
    } catch (e) {
      log.reason = 'invalid-json'
      await finishSettled(e instanceof BodyError ? e.status : 400, { error: e instanceof BodyError ? e.message : 'invalid JSON body' })
      return
    }

    // The body for one attempt's model: the model splice, then the per-model edits: Chat token limit, Chat tools
    // reasoning effort, service tier (a failover to another model gets its own body). The edits of the attempt that is
    // relayed are logged; `tier` is the service tier it asks for (priced when the response reports none).
    // A registry model gets its upstream name and no edits (they are Bedrock compatibility). Mantle models get the same
    // edits as bedrock-runtime ones: the runtime 400s they work around name Mantle's own routes (/v1/chat/completions),
    // so they come from the same OpenAI-compatible engine (unverified on Mantle itself; live fixtures in PR 4).
    const bodyFor = (model: string): { body: Buffer; edits: string[]; tier?: string } => {
      if (providerOf(model) !== BEDROCK_PROVIDER) return { body: spliceTopLevel(baseBody, 'model', JSON.stringify(splitModelId(model).upstreamModel)), edits: [] }
      const b = spliceTopLevel(baseBody, 'model', JSON.stringify(model))
      const c = route.dialect === 'openai-chat' ? chatTokenLimit(b, model, catalog) : { body: b, edits: [] }
      const r = route.dialect === 'openai-chat' ? chatToolsReasoning(c.body, model, catalog) : { body: c.body, edits: [] }
      const t = serviceTierFor(r.body, route.dialect, model, catalog)
      return { body: t.body, edits: [...c.edits, ...r.edits, ...t.edits], ...(t.tier !== undefined ? { tier: t.tier } : {}) }
    }
    let first: { body: Buffer; edits: string[]; tier?: string }
    try {
      first = bodyFor(decision.model)
    } catch (e) {
      log.reason = 'invalid-json'
      await finishSettled(e instanceof BodyError ? e.status : 400, { error: e instanceof BodyError ? e.message : 'invalid JSON body' })
      return
    }
    let edits = first.edits
    let askedTier = first.tier

    // 7. Forward, with one failover before any byte reaches the client.
    if (flight.cut) { await cutBeforeAnswer(); return }
    if (abort.signal.aborted) { log.clientAborted = true; log.reason = 'client-aborted'; respond(499); res.destroy(); await settleLog(); emitLog(); return }
    let headers: Record<string, string>
    // A registry provider whose arn: or managed secret was never read: no attempt is made (upstream-secret, recorded
    // as a 502).
    let noSecret = false
    if (ext) {
      // A secret still being read (a provider the active document just added) is waited for, within the read timeout.
      const auth = ext.auth() ?? await ext.authSettled?.()
      headers = { ...providerHeaders(req.headers, route.dialect, ext.def, compat.header), ...auth }
      noSecret = auth === undefined
    } else {
      headers = upstreamHeaders(req.headers)
      if (compat.stripped.length) {
        if (compat.header === undefined) delete headers['anthropic-beta']
        else headers['anthropic-beta'] = compat.header
      }
    }
    // A provider may only shorten the first-byte timeout (checked at boot).
    const headerMs = headerTimeoutMs(ext?.def, stream, config.timeouts)
    // One header deadline for ALL attempts (first try + failover): the gateway's first-byte timeout (610 s) must
    // never fire before the router answers. Cleared once the attempt we relay has its headers.
    const deadline = new AbortController()
    const deadlineTimer = setTimeout(() => deadline.abort(), headerMs)
    const attempt = async (model: string, b: Buffer, c: AccountChoice | undefined): Promise<Response | { network: string }> => {
      if (faultAt && ++upstreamAttempts === faultAt) { return new Response('{"message":"fault-inject"}', { status: 503, headers: { 'content-type': 'application/json' } }) }
      if (deadline.signal.aborted) return { network: 'timeout' }
      if (noSecret) return { network: 'secret' }
      const url = upstreamUrl(model, route.dialect, { runtime: config.upstream, mantle: mantleFor(c?.region ?? config.region), entry: (id) => entryOf(catalog, id) }, providers.get)
      if (!url) return { network: 'network' } // not reachable: the request's provider was resolved above
      // Another Region's bedrock-mantle only over the private path (ADR 0007, fail closed): its name must resolve inside
      // that Region's VPC CIDR, or the call would leave through an egress NAT.
      if (bedrock && privatePath && c && c.region !== config.region && !(await privatePath.ok(c.region))) return { network: 'no-private-path' }
      // An API key Account (ADR 0008): its Bedrock API key as a bearer token on Mantle's OpenAI dialects, no SigV4. The
      // key is fetched per attempt (it may have expired since the draw) and never logged: its fingerprint is.
      let auth: { headers: Record<string, string> } | { signer: Signer } | undefined
      if (bedrock && c?.account && isApiKeyAccount(c.account)) {
        const k = API_KEY_DIALECTS.includes(route.dialect) && serviceOf(entryOf(catalog, model)) === 'mantle' ? deps.accountKeys?.get(c.account) : undefined
        if (!k) { delete log.accountKey; return { network: 'account-key' } }
        log.accountKey = k.fingerprint
        auth = { headers: { ...headers, authorization: `Bearer ${k.key}` } }
      } else if (bedrock && c) { delete log.accountKey; auth = { signer: signerOf(model, c) } }
      try {
        return await forward({ url, body: b, headers, ...auth,
          signal: AbortSignal.any([abort.signal, deadline.signal]), ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}) })
      } catch (e) {
        if (abort.signal.aborted) return { network: 'aborted' }
        // The Account's credentials could not be had (AssumeRole): its STS error code only (ADR 0006).
        if (e instanceof AccountCredentialsError) { log.accountError = e.code; return { network: 'account-credentials' } }
        return { network: deadline.signal.aborted ? 'timeout' : 'network' }
      }
    }
    const tUp = now()
    log.overheadMs = tUp - tBody
    let served = decision.model
    // Failure classification (header, then body code, then status) and the (Account, model) cooldown, before the first
    // byte. A non-2xx Bedrock answer's body is read here (it is small), redacted, and rebuilt for the relay.
    // A model's only serving Account is never cooled (nothing to move to; review S1), so a Home-only deployment keeps
    // today's behaviour; the classification still decides what is recorded.
    type Judged = { r: Response | { network: string }; kind?: FailureKind; code?: string; status?: number }
    const judge = async (r: Response | { network: string }, c: AccountChoice | undefined, model: string): Promise<Judged> => {
      if (!bedrock || c === undefined) return { r }
      const shared = usableCands(model).length > 1
      if (!(r instanceof Response)) {
        // The Region's private path is down (private-path.ts wrote the alert): the Account is unavailable there.
        if (r.network === 'no-private-path') { if (shared) cooldowns.cool(c.code, model, 'capacity', 'no-private-path'); return { r, kind: 'capacity', code: 'no-private-path' } }
        // An API key Account's key went missing or expired since the draw: no failure (no cooldown), but move on.
        if (r.network === 'account-key') { log.accountError = 'account-key'; return { r, kind: 'access', code: 'account-key' } }
        if (r.network !== 'account-credentials') return { r }
        if (shared) cooldowns.cool(c.code, model, 'access', 'assume-role')
        return { r, kind: 'access', code: 'assume-role' }
      }
      if (r.ok) return { r }
      const raw = await r.text().catch(() => '')
      const reqId = r.headers.get('x-amzn-requestid')
      if (reqId && /^[A-Za-z0-9-]{1,64}$/.test(reqId)) log.upstreamRequestId = reqId
      let bodyCode: string | undefined
      try { const j = JSON.parse(raw) as unknown; if (j && typeof j === 'object') bodyCode = bodyErrorCode(j as Record<string, unknown>) } catch { /* not JSON */ }
      const header = r.headers.get('x-amzn-errortype')
      const kind = classifyFailure(r.status, header, bodyCode, { namesResource: summary.previousResponseId !== undefined, ...(c.account && isApiKeyAccount(c.account) ? { apiKey: true } : {}) })
      // Account ids and ARNs never reach the client (any Account, Home included; review S6): type and code stay.
      const text = redactIds(raw)
      const headers = new Headers(r.headers)
      headers.delete('content-length')
      const rebuilt = new Response(text, { status: r.status, statusText: r.statusText, headers })
      if (kind === undefined) return { r: rebuilt }
      const code = (header ? errorCode(header) : bodyCode) ?? `http-${r.status}`
      // Access cooldown only for Account-level refusals on inference, never inside a chain (review S5).
      if (shared && !(kind === 'access' && chainLocked)) cooldowns.cool(c.code, model, kind, code)
      // A refused Bedrock API key (ADR 0008; PR #14 review S2) is the router's credential, not the client's: Mantle's 401
      // never reaches the client (OpenAI clients would take it for their own key; its text is upstream's). It becomes
      // the Account's failure, like a failed AssumeRole: a move when another Account can serve, else a fixed 502.
      // `account-key-refused` only when the key itself was refused (a 401, invalid_api_key, authentication_error);
      // another access refusal of the Account (the model not enabled there, IAM without CreateInference) is
      // `account-refused`. Both get a fixed 502 body.
      if (kind === 'access' && c.account && isApiKeyAccount(c.account)) {
        const keyRefused = r.status === 401 || code === 'invalid_api_key' || code === 'authentication_error'
        return { r: { network: keyRefused ? 'account-key-refused' : 'account-refused' }, kind, code, status: r.status }
      }
      return { r: rebuilt, kind, code }
    }
    let a = await judge(await attempt(decision.model, first.body, choice), choice, decision.model)
    // Same-model profile retry only for policy.failover.profileRotateOn (default 429; a network error counts as 502):
    // a 5xx on global. is very likely shared by the geo profile: return it to the client; core may fail over next turn.
    // The classification never changes this rule (review B1): it only adds a move to another Account.
    const rotatable = (r: Response | { network: string }) => gen.policy.failover.profileRotateOn.includes(r instanceof Response ? r.status : 502)
    const failedNow = (r: Response | { network: string }) => !(r instanceof Response) || RETRYABLE_STATUS.has(r.status)
    // In-request retry, before the first byte (design Q12), inside the one header deadline, never inside a response
    // chain: another Account on the same profile first, then another profile in the same Account. At most one profile
    // rotation, never back to an (Account, profile) already tried; two retries only when one is an Account move.
    const triedAccounts = new Map<string, Set<string>>([[decision.model, new Set(choice ? [choice.code] : [])]])
    const triedPairs = new Set(choice ? [`${choice.code}|${decision.model}`] : [])
    let rotated = false
    let moved = false
    for (let retries = 0; bedrock && retries < MAX_RETRIES && !chainLocked && !abort.signal.aborted && !deadline.signal.aborted; retries++) {
      const status = a.status ?? (a.r instanceof Response ? a.r.status : a.r.network)
      if (a.kind !== undefined && choice) {
        const tried = triedAccounts.get(served) ?? new Set<string>()
        const other = pick(served, { exclude: tried, sticky: false })
        if (other && other.how !== 'cooling' && usable(other.choice) && !triedPairs.has(`${other.choice.code}|${served}`)) {
          if (a.r instanceof Response) await a.r.body?.cancel().catch(() => undefined)
          ;(log.accountRetries ??= []).push({ from: choice.code, to: other.choice.code, status, ...(a.code ? { code: a.code } : {}) })
          choice = other.choice
          tried.add(choice.code)
          triedAccounts.set(served, tried)
          triedPairs.add(`${choice.code}|${served}`)
          moved = true
          log.account = choice.code
          if (choice.region !== config.region) log.accountRegion = choice.region; else delete log.accountRegion
          const next = bodyFor(served)
          edits = next.edits
          askedTier = next.tier
          a = await judge(await attempt(served, next.body, choice), choice, served)
          continue
        }
      }
      // An Account that is unreachable (no private path) or whose credentials failed is no model failure: no
      // profile rotation and nothing recorded for it (review S7).
      if (a.code === 'no-private-path' || a.code === 'assume-role' || a.code === 'account-key' || (!(a.r instanceof Response) && (a.r.network === 'account-key-refused' || a.r.network === 'account-refused'))) break
      // Today's rule exactly: the status (a network error as 502) in profileRotateOn; once per request; then only when
      // the second retry is an Account move's.
      if (rotated || (retries >= 1 && !moved) || !(failedNow(a.r) && rotatable(a.r))) break
      // Profiles are a Bedrock notion: no rotation from or to a registry model (core's sibling failover covers them),
      // never between the Bedrock services, and an Account other than the Home account rotates only to profiles it lists.
      const c = choice
      const to = rotationTarget(failoverTargets(gen.policy, route.dialect, served, decision.lane?.name)
        .filter((m) => (c?.account === undefined || accountServes(c.account, m, entryOf(catalog, m), config.region)) && !triedPairs.has(`${c?.code}|${m}`)),
      served, universe, (id) => entryOf(catalog, id))
      if (!to) break
      if (a.r instanceof Response) await a.r.body?.cancel().catch(() => undefined)
      // Core learns about the failed profile first, so the final record() and the next decide() see it.
      await record(engine, summary, decision, served, typeof status === 'number' ? status : 502, undefined, undefined, failureFlags(a))
      await sleep(jitterMs())
      log.failover = { from: served, to, status }
      served = to
      rotated = true
      if (c) { triedPairs.add(`${c.code}|${to}`); triedAccounts.set(to, new Set([c.code])) }
      const next = bodyFor(to) // same members as the first body: it cannot newly fail to parse
      edits = next.edits
      askedTier = next.tier
      a = await judge(await attempt(to, next.body, choice), choice, to)
    }
    let up = a.r
    // The failure the client gets is handled by the next request's Account draw when another Account serves the model.
    const accountFailover = a.kind !== undefined && choice !== undefined
      && setOf(served).cands.some((x) => x.choice.code !== choice!.code && !cooldowns.active(x.choice.code, served) && (x.choice.account === undefined || keyUsable(x.choice.account)))
    const assignedServed = assignedFor(served)
    if (choice && assignedServed !== undefined && assignedServed !== choice.code) {
      log.accountFrom = assignedServed
      // Account-bound state (Claude thinking signatures, encrypted reasoning) goes with the switch unchanged: counted.
      if (summary.nonPortableState.some((t) => t === 'anthropic-thinking-signature' || t === 'openai-encrypted-reasoning')) log.accountSwitchBound = true
    }
    clearTimeout(deadlineTimer) // headers arrived (or every attempt failed): the body is governed by the idle timeout
    log.servedModel = served
    if (bedrock && serviceOf(entryOf(catalog, served)) === 'mantle') log.bedrockService = 'mantle'
    if (edits.length) log.bodyEdits = edits
    if (!(up instanceof Response)) {
      // Nothing was served: no usage, and no failure to record (the model did not fail).
      if (flight.cut) { await cutBeforeAnswer(); return }
      log.reason = `upstream-${up.network}`
      if (up.network === 'aborted') { log.clientAborted = true; respond(499); res.destroy(); await settleLog(); emitLog(); return }
      if (up.network === 'no-private-path') {
        // Not a model failure: nothing is recorded (the Account's Region is unreachable until its private path is back).
        log.reason = 'no-private-path'
        respond(503, { error: 'no private path to this Account\'s Region', code: 'no-private-path' })
        await settleLog(); emitLog()
        return
      }
      if (up.network === 'account-key-refused' || up.network === 'account-refused') {
        // The upstream status and code stay on the line; the client gets neither (PR #14 review S2).
        log.reason = up.network
        if (a.code) log.upstreamError = a.code
        if (a.status !== undefined && a.code) log.accountKeyRefused = { status: a.status, code: a.code }
        respond(502, { error: 'upstream unavailable', code: up.network })
        await settleLog(); emitLog()
        return
      }
      respond(502, { error: 'upstream unavailable' })
      // A failed AssumeRole (or a missing API key) is the Account's, not the model's: nothing recorded (review S7).
      if (up.network !== 'account-credentials' && up.network !== 'account-key') await record(engine, summary, decision, served, 502)
      await settleLog()
      emitLog()
      return
    }
    log.upstreamTtfbMs = now() - tUp

    // 6 + 8. Decision headers, then the upstream status and content-type, then the body.
    const tHead = now()
    const ctype = up.headers.get('content-type') ?? 'application/json'
    closeIfStopping()
    flight.relaying = true
    res.writeHead(up.status, {
      'content-type': ctype,
      ...(ctype.includes('text/event-stream') ? { 'cache-control': 'no-cache' } : {}),
      'x-router-decision': headerSafe(`${decision.action};${decision.point};${decision.mode}`),
      'x-router-model': headerSafe(served),
      'x-router-reason': headerSafe(reasonCode(decision.reason)),
    })
    log.overheadMs += now() - tHead
    const usageQuirks = ext?.def.quirks?.usage
    const r = await relay(up, res, { dialect: route.dialect, stream: stream && ctype.includes('text/event-stream'), stripUsage, now, idleMs: config.timeouts.idleMs, heartbeatMs: config.timeouts.heartbeatMs,
      ...(usageQuirks ? { usageQuirks } : {}),
      ...(bedrock && serviceOf(entryOf(catalog, served)) === 'mantle' ? { finish: true } : {}),
      ...(pauseMs ? { pauseAfterFirstFrameMs: pauseMs } : {}) })
    if (r.heartbeats) log.heartbeats = r.heartbeats
    // Partial calls still cost money: the usage seen so far is logged, priced and recorded.
    // - mid-stream upstream failure: recorded to core as 502 so failover sees it (core skips cache bookkeeping);
    // - client abort: recorded with the upstream status and the partial usage (cache writes did happen).
    let status = up.status
    // shutdown() cut the relay: the usage so far is logged and recorded as for a client that left (the model did not
    // fail, so core must not see a 502 and arm failover); the line reads 503 `shutdown`.
    const cutMidRelay = flight.cut && !r.completed
    if (cutMidRelay) { log.reason = 'shutdown'; if (r.error) log.error = r.error }
    else if (r.clientAborted) {
      log.clientAborted = true
      // A close near the hop's maximum stream duration is the hop cutting the stream, not the user leaving.
      const cap = config.timeouts.streamCapMs
      log.reason = stream && now() - t0 >= cap - Math.min(10_000, cap / 10) ? 'stream-duration-cap' : 'client-abort'
      abort.abort()
    }
    else if (r.error) { log.error = r.error; log.reason = 'mid-stream'; status = 502 }
    // The relayed attempt's error code (never its message): the AWS error-type header when present, else the JSON body's.
    if (!up.ok) {
      const header = bedrock ? up.headers.get('x-amzn-errortype') : null
      const code = header ? errorCode(header) : r.errorCode
      if (code !== undefined) log.upstreamError = code
    }
    log.usage = r.usage
    const tier = r.serviceTier ?? askedTier
    if (tier !== undefined) log.serviceTier = tier
    log.costUsd = costFor(catalog, served, r.usage, tier, choice?.region)
    log.hitRate = hitRate(r.usage)
    if (r.usage === undefined && up.status < 400) {
      // No usage event at all (0.3c): the call was billed but its size is unknown, so log an approximate bound.
      log.usageMissing = true
      const b = costBound(catalog, served, summary, askedTier)
      if (b) { log.costBoundUsd = b.usd; if (b.partial) log.boundPartial = true }
    }
    // Mantle output-TPM exhaustion ends a 200 on a length finish before the client's limit (design Q14): relayed as is,
    // recorded as a capacity failure of the (Account, model).
    if (bedrock && choice && up.status === 200 && serviceOf(entryOf(catalog, served)) === 'mantle' && isOutputCutoff(r.finish, r.usage?.outputTokens, summary.maxOutputTokens)) {
      // Only with usage, a truncating finish, and output below the client's limit (review S8); never the only Account.
      log.outputCutoff = true
      if (usableCands(served).length > 1) cooldowns.cool(choice.code, served, 'capacity', 'output-cutoff')
    }
    const rec = await record(engine, summary, decision, served, status, r.usage, r.responseId,
      bedrock && choice ? { ...accountOutcome(served, choice.code), ...(status >= 400 ? failureFlags(a) : {}), ...(accountFailover ? { accountFailover: true } : {}) } : undefined)
    if (rec?.accountSwitchedFrom) log.accountSwitchedFrom = rec.accountSwitchedFrom
    if (rec?.miss) log.miss = rec.miss
    if (rec?.switchedFrom) log.switchedFrom = rec.switchedFrom
    await finishSettled(cutMidRelay ? 503 : r.clientAborted ? 499 : status)
  }

  async function record(engine: Engine, summary: RequestSummary, decision: Decision, servedModel: string, status: number,
    usage?: RequestLog['usage'], responseId?: string, acct?: Pick<RecordOutcome, 'account' | 'accountFailover' | 'capacity'>) {
    try {
      return await engine.record(summary, decision, { servedModel, status, ...(usage ? { usage } : {}), ...(responseId ? { responseId } : {}), ...acct })
    } catch {
      return undefined // state bookkeeping must never fail the request
    }
  }

  const run = (req: IncomingMessage, res: ServerResponse, slot: LogSlot = {}) => {
    handle(req, res, slot).catch((e: unknown) => {
      // Router bug: return 500 to the client (the gateway has no fallback). No details leave the process.
      if (!res.headersSent) json(res, 500, { error: 'internal error' })
      else res.destroy()
      if (slot.emitted) return
      const log: RequestLog = slot.log ?? { ts: new Date().toISOString(), reqId: randomUUID(), kind: 'error', status: 500 }
      log.kind = 'error'
      log.status = 500
      log.reason = 'internal'
      log.error = (e as Error)?.name ?? 'Error'
      emit(sink, log, now(), universeOf(slot.gen ?? runtime.current()))
    })
  }
  const server = createServer(run)
  // Expect: 100-continue: authenticate before inviting the body.
  server.on('checkContinue', (req, res) => {
    const route = routeOf(req.method, req.url)
    if (route.kind !== 'health' && route.kind !== 'not-found' && !inbound(req.headers, { discovery: route.kind === 'models' }).ok) {
      emit(sink, { ts: new Date(now()).toISOString(), reqId: randomUUID(), kind: 'rejected', status: 403, reason: 'expect-continue-forbidden' }, now(), universeOf(runtime.current()))
      forbid(res)
      return
    }
    // One generation for the identity check here and the whole request after it (I1: the mode cannot change between them).
    const gen = runtime.current()
    if (route.kind === 'model' && deps.identity) {
      const id = deps.identity.check(req.headers, identityMode(gen))
      if (!id.ok) {
        emit(sink, { ts: new Date(now()).toISOString(), reqId: randomUUID(), kind: 'rejected', status: id.status, reason: id.code,
          principal: id.principal, identity: id.identity, configVersion: gen.configVersion }, now(), universeOf(gen))
        json(res, id.status, { error: IDENTITY_ERROR[id.status], code: id.code }, true)
        return
      }
    }
    res.writeContinue()
    run(req, res, { gen })
  })
  server.requestTimeout = 15 * 60_000
  server.headersTimeout = 30_000
  server.keepAliveTimeout = 65_000
  return { server, handle, drain, shutdown }
}

/** The router without a config source: one fixed generation from the boot policy, engine and assessor. */
function fixedRuntime(deps: RouterDeps, sink: (line: string) => void): RuntimeRef {
  const { config } = deps
  if (!deps.engine) throw new TypeError('createRouter: `engine` or `runtime` required')
  const engine = deps.engine
  return createRuntime(bakedDocument(config.policy), {
    catalog: config.catalog, ...(config.providers ? { registry: config.providers } : {}), store: deps.store, sink, engineFor: () => engine,
    buildAssessor: () => ({ ok: true, ...(deps.assessor ? { assessor: deps.assessor } : {}) }),
  })
}

/**
 * Without ROUTER_MODEL_UNIVERSE: the boot generation's models plus the assessor model (today's IAM grant). Models
 * granted at runtime (Generation.granted) are added per generation.
 */
export function defaultUniverse(config: RouterConfig, g: Generation): ReadonlySet<string> {
  // Bedrock models only: registry models are added per generation (Generation.external).
  const u = new Set([...allowedModels(config.policy, g.catalog)].filter((m) => providerOf(m) === BEDROCK_PROVIDER))
  for (const m of g.pinAllowed) u.add(m)
  if (g.assessor) u.add(g.assessor.settings.model)
  return u
}
