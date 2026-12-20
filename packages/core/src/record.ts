// record(): usage feedback → cache state, counters, miss attribution (core design.md §7; research C M3).
import type { Policy } from './policy.ts'
import type { CacheTtl, Dialect, ModelPrice } from './pricing-types.ts'
import type {
  CacheState, Decision, MissAttribution, PrefixRecord, RecordOutcome, RecordResult, RequestSummary, SessionState, StateStore,
} from './types.ts'
import { turnKeyOf } from './assess.ts'
import { serial, sharedOf, type Carried, type DeferredField, type Late, type LateRegistry } from './deferred.ts'
import { laneRootOf } from './decide.ts'
import { parseReason } from './reason.ts'
import { blockSetOf, entryFrom, isRecordLive, recordsOf, recordTtlMs, TTL_MS, warmTokens, writeTtlFor } from './warmth.ts'

export interface RecordContext {
  policy: Policy
  catalog: ReadonlyMap<string, ModelPrice>
  store: StateStore
  /** Late parts of deferred decisions (deferred.ts); absent = every decision is complete when recorded. */
  late?: LateRegistry
}

/** Stable reason code of a decision (observe prefixes removed). */
export function reasonCode(reason: string): string {
  return parseReason(reason).code
}

const NONE: ReadonlySet<DeferredField> = new Set()

/** Runs after every earlier record() and late write of the lineage on this store (deferred.ts serial). */
export function record(
  ctx: RecordContext,
  s: RequestSummary,
  decision: Decision,
  outcome: RecordOutcome,
  nowMs: number,
): Promise<RecordResult> {
  return serial(ctx.store, s.session.lineage, () => recordNow(ctx, s, decision, outcome, nowMs))
}

async function recordNow(
  ctx: RecordContext,
  s: RequestSummary,
  decision: Decision,
  outcome: RecordOutcome,
  nowMs: number,
): Promise<RecordResult> {
  const { policy, catalog, store } = ctx
  const pre = await store.get(s.session.lineage)
  const state: SessionState = pre ?? { key: s.session, perModel: {}, turns: 0, switches: 0, lastSeenMs: nowMs }
  // The lineage kind is fixed when the lineage is created (rules with when.lineageKind read it). The
  // sub-agent hints count too, so a lineage whose first call was pinned or chain-locked keeps them.
  if (pre === undefined) {
    const subHint = s.hints.boundary === 'subagent-start' || s.hints.parentSession !== undefined || s.hints.agentId !== undefined || s.hints.subagent === true
    // A side call is a root of its own (task 11-22 D3), as decide() classifies it.
    state.kind = s.hints.sideCall === undefined && (decision.point === 'subagent-start' || subHint) ? 'subagent' : 'root'
  }
  // C(b) (task 11-09-router-observe-assessor): a deferred decision is merged with its late part when that has
  // resolved; otherwise the bits that read its late fields are written by a late write (below) once it does.
  const late = ctx.late?.get(s)
  const final: Decision = late?.value !== undefined ? { ...decision, ...late.value } : decision
  const waits = late !== undefined && late.value === undefined ? late.fields : NONE
  const turnKey = turnKeyOf(s, pre)
  const served = outcome.servedModel
  const code = reasonCode(decision.reason)
  const result: RecordResult = {}
  if (code === 'chain-state-missing') result.chainStateMissing = true
  const failureBound = Math.max(1, poolProfileCount(policy, s.dialect))
  // Tier assessor hook (§12): persist the consultation for this user turn, so a retry of the same turn (on any
  // engine sharing the store) reuses it. Not cache state or a counter, so failures persist it too.
  if (!waits.has('assessment')) applyAssessed(state, final, turnKey)

  // 1. Failures never touch cache state or counters; 429/5xx arm failover for the next decide().
  if (outcome.status >= 400) {
    if ((outcome.status === 429 || outcome.status >= 500 || outcome.capacity === true) && outcome.accountFailover !== true) {
      // A capacity failure with another status (ServiceQuotaExceededException, 400) is recorded as a 429.
      const status = outcome.status === 429 || outcome.status >= 500 ? outcome.status : 429
      state.lastFailure = { model: served, status, atMs: nowMs }
      state.failureStatus = { ...state.failureStatus, [served]: status }
      setFailures(state, { ...state.failures, [served]: nowMs }, nowMs, policy.failover.windowMs, failureBound)
      await store.put(state)
      if (waits.has('assessment')) writeLate(ctx, s, decision, late as Late, new Set(['assessment']), { turnKey, prev: state.current, served, nowMs, ok: false })
    }
    return result
  }

  // TTLs count from request start (Anthropic), so cache records are stamped with receivedAt.
  const at = s.receivedAt
  const blocks = blockSetOf(s)
  const marginMs = policy.cache.ttlSafetyMarginMs
  const minTokensOf = (m: string): number => catalog.get(m)?.cache.minTokens ?? 0
  const lastBlock = s.prefix.blockHashes[s.prefix.blockHashes.length - 1]

  // Pre-update view used for miss attribution.
  const expected = warmTokens(pre, decision.model, s, at, { marginMs, minTokens: minTokensOf(decision.model), blocks })
  const preEntry = pre?.perModel[decision.model]
  const matched = preEntry ? matchedRecord(preEntry, blocks, at, marginMs) : undefined
  const preLastPrefix = pre?.lastPrefixHash
  const servedWarm = warmTokens(pre, served, s, at, { marginMs, minTokens: minTokensOf(served), blocks })

  // 2. Counters. The served model wins over the decision (gateway fallback).
  const servedDiffers = served !== decision.model
  if (servedDiffers) result.servedDiffers = true
  const prev = state.current
  state.current = served
  if (prev !== undefined && prev !== served) {
    result.switchedFrom = { model: prev, warmTokens: warmTokens(pre, prev, s, at, { marginMs, minTokens: minTokensOf(prev), blocks }) }
  }
  applyProjections(state, final, { projected: !waits.has('projected'), projectedAssessed: !waits.has('projectedAssessed') })
  if (prev !== undefined && prev !== served) {
    state.switches++
    state.lastSwitchTurn = state.turns
  }
  if (!waits.has('reason')) applyCounters(state, final, prev, served, nowMs)
  if (s.lastTurn === 'user-text') state.turns++
  if (decision.point === 'compaction' && s.hints.compactionRequest !== true) state.compactions = (state.compactions ?? 0) + 1
  state.calls = (state.calls ?? 0) + 1
  state.lastSeenMs = nowMs
  if (lastBlock !== undefined) state.lastPrefixHash = lastBlock
  // Task 11-20: the items a served strip dropped stay dropped on every later request of the lineage.
  if (decision.strip !== undefined && decision.strip.keys.length > 0) state.stripKeys = unionKeys(state.stripKeys, decision.strip.keys)
  // ADR 0004: the lane this lineage was served in (kept when a later decision is outside it: the lineage was in it).
  const entered = decision.lane !== undefined && (state.lane?.name !== decision.lane.name || state.lane.sealed !== decision.lane.sealed)
  if (entered && decision.lane !== undefined) {
    state.lane = { name: decision.lane.name, sealed: decision.lane.sealed, atMs: nowMs }
    // The session root follows its first lane (sub-agents, side calls and later lineages of the root are held in it).
    await store.noteRootLane?.(laneRootOf(s.session), { name: decision.lane.name, sealed: decision.lane.sealed })
  }
  delete state.lastFailure
  if (state.failures) {
    const rest = { ...state.failures }
    delete rest[served]
    setFailures(state, rest, nowMs, policy.failover.windowMs, failureBound)
  }

  // Bedrock Accounts (ADR 0006): prompt caches are per account, so a new assignment within a serving set starts that
  // set's models cold (the served model and its set's other models); models of other serving sets keep theirs.
  // Review N2: two tasks drawing a lineage's first assignment at once both record; the last write wins (rare: the
  // other task's next call then counts one switch).
  const acct = outcome.account
  if (acct !== undefined) {
    const was = state.accounts?.[acct.set]
    if (was !== undefined && was !== acct.code) {
      result.accountSwitchedFrom = was
      for (const m of [served, ...(acct.setModels ?? [])]) delete state.perModel[m]
      state.accountSwitches = (state.accountSwitches ?? 0) + 1
    }
    if (was !== acct.code) state.accounts = { ...state.accounts, [acct.set]: acct.code }
  }

  // 3. Cache state for the served model: up to 4 prefix records (forks keep the parent's record).
  const price = catalog.get(served)
  const configuredTtlMs = TTL_MS[writeTtlFor(policy, served, price)]
  const old = state.perModel[served]
  // Every live record keeps its own TTL (task 11-16 D1), written in for records stored without one.
  const live = old ? recordsOf(old).filter((r) => isRecordLive(r, old, at, marginMs)).map((r) => ({ ...r, ttlMs: recordTtlMs(r, old) })) : []
  const inChain = (r: PrefixRecord): boolean => blocks.has(r.hash)
  // A read hits (and refreshes, under its own TTL) the longest cached prefix of the request, so only the longest
  // live in-chain record is refreshed. Older ancestors keep their touch and age out before other branches do.
  let hit: PrefixRecord | undefined
  for (const r of live) if (inChain(r) && (hit === undefined || r.tokens > hit.tokens)) hit = r
  const refresh = (r: PrefixRecord): PrefixRecord => (r === hit ? { ...r, touchMs: Math.max(r.touchMs, at) } : r)
  const store4 = (records: PrefixRecord[], ttlMs: number): void => {
    const e = entryFrom(served, records, ttlMs)
    if (e) state.perModel[served] = e
    else delete state.perModel[served]
  }
  /**
   * Upserts this request's last block with its own TTL `ttlMs`; `keep` filters the other live records (which keep
   * their TTLs), `touch` refreshes the hit record.
   */
  const upsert = (tokens: number, ttlMs: number, touch: boolean, keep: (r: PrefixRecord) => boolean = () => true): void => {
    if (lastBlock === undefined) {
      // Hand-built summaries without a chain: tokens only, never warm by hash.
      state.perModel[served] = { model: served, cachedTokens: tokens, lastTouchMs: at, ttlMs } satisfies CacheState
      return
    }
    const rest = live.filter((r) => r.hash !== lastBlock && keep(r)).map((r) => (touch ? refresh(r) : r))
    rest.sort((a, b) => b.touchMs - a.touchMs) // stable: LRU last
    store4([{ hash: lastBlock, tokens, touchMs: at, ttlMs }, ...rest], ttlMs)
  }

  const usage = outcome.usage
  if (usage) {
    const writes = (Object.entries(usage.cacheWriteTokens) as Array<[CacheTtl, number | undefined]>).filter(([, n]) => (n ?? 0) > 0)
    const cached = usage.cacheReadTokens + writes.reduce((a, [, n]) => a + (n ?? 0), 0)
    // A confirmed miss falsifies the in-chain records larger than what was read; other branches stay.
    const missed = servedWarm > 0 && servedWarm >= minTokensOf(served) && usage.cacheReadTokens < 0.5 * servedWarm
    const notFalsified = (r: PrefixRecord): boolean => !(missed && inChain(r) && r.tokens > usage.cacheReadTokens)
    if (cached > 0) {
      // The new record is the tail of the prefix: it carries the shortest TTL this response wrote (1h entries must
      // precede 5m ones). A pure read re-caches the prefix it hit, under that prefix's TTL.
      const ttlMs = writes.length > 0 ? Math.min(...writes.map(([t]) => TTL_MS[t])) : (hit?.ttlMs ?? old?.ttlMs ?? configuredTtlMs)
      upsert(cached, ttlMs, !missed, notFalsified)
    } else if (price?.cache.mode === 'implicit') {
      // Implicit caches do not always report: assume the whole prompt is cached, later usage corrects it.
      upsert(usage.promptTokens || s.prefix.estPromptTokens, configuredTtlMs, true)
    } else if (usage.promptTokens >= minTokensOf(served)) {
      // Nothing cached: every record on this chain is falsified; records of other branches stay.
      store4(live.filter((r) => !inChain(r)), old?.ttlMs ?? configuredTtlMs)
    }
  } else if (servedWarm > 0 && old) {
    // Usage unknown (e.g. Chat stream without include_usage): never a miss. The warm prefix was refreshed.
    const touched = live.map(refresh)
    touched.sort((a, b) => b.touchMs - a.touchMs)
    store4(touched, old.ttlMs)
  } else if (price?.cache.mode !== 'none' && s.prefix.estPromptTokens >= minTokensOf(served)) {
    // Predict-on-route: assume the full prompt was written with the configured TTL.
    upsert(s.prefix.estPromptTokens, configuredTtlMs, true)
  }

  // 3b. Expired entries of other models are dropped (record by record; the entry when none is left). The
  // current model's entry stays, because idle-expired detection reads it.
  pruneExpired(state, at)

  // 4. Miss attribution, only with real usage. An Account switch is reported as such, not also as a miss.
  if (usage && result.accountSwitchedFrom === undefined && expected > 0 && expected >= minTokensOf(decision.model) && usage.cacheReadTokens < 0.5 * expected) {
    const miss: MissAttribution = { reason: 'unknown', expectedTokens: expected, readTokens: usage.cacheReadTokens }
    if (servedDiffers) miss.reason = 'model_changed'
    else if (preEntry && matched && at - matched.touchMs > 0.8 * recordTtlMs(matched, preEntry)) miss.reason = 'ttl_expired'
    else if (preLastPrefix !== undefined && !blocks.has(preLastPrefix)) {
      // The expectation came from a record on this chain, but the lineage's latest write was on another
      // branch (a fork or concurrent sibling interleaved).
      miss.reason = 'prefix_changed'
    }
    result.miss = miss
    state.lastMiss = { ...miss, atMs: nowMs }
  }

  // 5. Responses aliasing (C3): chains without session headers find their state via the response id.
  if (s.dialect === 'openai-responses' && outcome.responseId) {
    const alias: SessionState = {
      key: { ...s.session, lineage: `resp:${outcome.responseId}` },
      current: served,
      perModel: {},
      turns: state.turns,
      switches: state.switches,
      lastSeenMs: nowMs,
    }
    if (state.kind !== undefined) alias.kind = state.kind
    if (state.stripKeys !== undefined) alias.stripKeys = [...state.stripKeys]
    const e = state.perModel[served]
    if (e) alias.perModel[served] = e
    if (state.lastPrefixHash !== undefined) alias.lastPrefixHash = state.lastPrefixHash
    // A chain stays on its Account: the alias carries the assignments (chains without session headers read them here).
    if (state.accounts !== undefined) alias.accounts = { ...state.accounts }
    await store.put(alias)
  }

  await store.put(state)
  if (waits.size > 0) writeLate(ctx, s, decision, late as Late, waits, { turnKey, prev, served, nowMs, ok: true })
  return result
}

/**
 * SessionState.assessed from the decision's assessment (the consultation of this user turn), and heldOpinion from a
 * fresh opinion (task 11-16 D2; a held use or no opinion leaves it as it is).
 */
function applyAssessed(state: SessionState, d: Decision, turnKey: string): void {
  const a = d.assessment
  if (a === undefined) return
  state.assessed = { turnKey, assessorId: a.assessorId, status: a.status, latencyMs: a.latencyMs }
  if (a.tier !== undefined) state.assessed.tier = a.tier
  if (a.confidence !== undefined) state.assessed.confidence = a.confidence
  if (a.lane !== undefined) state.assessed.lane = a.lane
  if (a.opinion !== undefined && a.opinion.held !== true) {
    state.heldOpinion = { tier: a.opinion.tier, confidence: a.opinion.confidence, assessorId: a.assessorId }
    // Task 11-18: the opaque mark travels with the opinion (and with the turn's record, so a reuse keeps it).
    if (a.opinion.mark !== undefined) {
      state.heldOpinion.mark = [...a.opinion.mark]
      state.assessed.mark = [...a.opinion.mark]
    }
  }
}

/** The observe projections carried in state (the masked ones only). */
function applyProjections(state: SessionState, d: Decision, mask: { projected: boolean; projectedAssessed: boolean }): void {
  // Observe projection (0d research §1.6): carried in state; an auto decision ends it (auto's current is the truth).
  if (mask.projected) {
    if (d.projected) state.projected = d.projected.model
    else if (d.mode === 'auto') delete state.projected
  }
  // Assessed projection (task 11-09 C(a)): same carry; an observe alias decision without one restarts it from projected.
  if (mask.projectedAssessed) {
    if (d.projectedAssessed) state.projectedAssessed = d.projectedAssessed.model
    else if (d.projected || d.mode === 'auto') delete state.projectedAssessed
  }
}

/** Counters that read the decision's action and reason code (a served move away from `prev`). */
function applyCounters(state: SessionState, d: Decision, prev: string | undefined, served: string, nowMs: number): void {
  const code = reasonCode(d.reason)
  // A cost-gated downgrade that was actually served (observe mode: only if the client happened to send
  // the model auto would have picked, so the counter matches the auto counterfactual).
  if (prev !== undefined && prev !== served && d.action === 'switch' && code === 'downgrade' && served === (d.wouldChoose ?? d.model)) {
    state.costSwitches = (state.costSwitches ?? 0) + 1
  }
  // Gate-forced moves are not sticky: remember where the lineage came from until it recovers.
  if (code === 'gate-forced' && prev !== undefined && prev !== served) state.gateForced = { from: prev, atMs: nowMs }
  else if (code === 'gate-recover') delete state.gateForced
}

/**
 * The late write of a deferred decision: once its late part resolves, applies the bits record() left out, through the
 * lineage's write queue. While it is pending, the lineage carries the decision's final projections (`carried`), so
 * the next decide() holds the right values before the write lands. Never creates a state; never rejects.
 */
function writeLate(ctx: RecordContext, s: RequestSummary, decision: Decision, late: Late, waits: ReadonlySet<DeferredField>,
  o: { turnKey: string; prev: string | undefined; served: string; nowMs: number; ok: boolean }): void {
  const { store } = ctx
  const lineage = s.session.lineage
  const sh = sharedOf(store)
  let carried: Promise<Carried> | undefined
  if (o.ok && (waits.has('projected') || waits.has('projectedAssessed'))) {
    carried = late.promise.then((p): Carried => {
      const f = { ...decision, ...p }
      return { ...(f.projected ? { projected: f.projected.model } : {}), ...(f.projectedAssessed ? { projectedAssessed: f.projectedAssessed.model } : {}) }
    })
    sh.carried.set(lineage, carried)
  }
  void late.promise
    .then((p) => serial(store, lineage, async () => {
      const st = await store.get(lineage)
      if (st === undefined) return
      const f: Decision = { ...decision, ...p }
      if (waits.has('assessment')) applyAssessed(st, f, o.turnKey)
      if (o.ok) {
        applyProjections(st, f, { projected: waits.has('projected'), projectedAssessed: waits.has('projectedAssessed') })
        if (waits.has('reason')) applyCounters(st, f, o.prev, o.served, o.nowMs)
      }
      await store.put(st)
    }))
    .catch(() => undefined)
    .finally(() => { if (carried !== undefined && sh.carried.get(lineage) === carried) sh.carried.delete(lineage) })
}

/**
 * Removes, for every model except `state.current`, the prefix records past their own TTL (`touchMs + ttl < nowMs`,
 * no safety margin) and the entry once no record is left. An entry without records uses `lastTouchMs`.
 */
export function pruneExpired(state: SessionState, nowMs: number): void {
  for (const [model, e] of Object.entries(state.perModel)) {
    if (model === state.current) continue
    if (e.prefixes === undefined && e.cachedPrefixHash === undefined) {
      if (e.lastTouchMs + e.ttlMs < nowMs) delete state.perModel[model]
      continue
    }
    const recs = recordsOf(e)
    const kept = recs.filter((r) => r.touchMs + recordTtlMs(r, e) >= nowMs)
    if (kept.length === recs.length) continue
    const next = entryFrom(e.model, kept, e.ttlMs)
    if (next) state.perModel[model] = next
    else delete state.perModel[model]
  }
}

/** The live record on this chain with the most tokens (the one warmTokens used). */
function matchedRecord(entry: CacheState, blocks: Set<string>, nowMs: number, marginMs: number): PrefixRecord | undefined {
  let best: PrefixRecord | undefined
  for (const r of recordsOf(entry)) {
    if (blocks.has(r.hash) && isRecordLive(r, entry, nowMs, marginMs) && (best === undefined || r.tokens > best.tokens)) best = r
  }
  return best
}

/** Stored keys first, then the new ones, without duplicates. decide() keeps a strip set within STRIP_KEYS_MAX. */
function unionKeys(stored: string[] | undefined, keys: readonly string[]): string[] {
  const out = new Set(stored ?? [])
  for (const k of keys) out.add(k)
  return [...out]
}

/** Profiles (models + failover ids) in the dialect pool and lanes: the bound on SessionState.failures. */
function poolProfileCount(policy: Policy, dialect: Dialect): number {
  const ids = new Set<string>()
  for (const e of policy.pools[dialect]?.models ?? []) {
    ids.add(e.model)
    for (const f of e.failover ?? []) ids.add(f)
  }
  // Lane models fail over among themselves (ADR 0004): their failures need room in the same map.
  for (const lane of Object.values(policy.lanes ?? {})) {
    for (const e of lane.models[dialect] ?? []) {
      ids.add(e.model)
      for (const f of e.failover ?? []) ids.add(f)
    }
  }
  return ids.size
}

/** Keeps failures within the window, newest `bound` entries, and failureStatus for the same keys; removes empty fields. */
function setFailures(state: SessionState, failures: Record<string, number>, nowMs: number, windowMs: number, bound: number): void {
  const kept = Object.entries(failures)
    .filter(([, t]) => nowMs - t <= windowMs)
    .sort((a, b) => b[1] - a[1])
    .slice(0, bound)
  if (kept.length === 0) delete state.failures
  else state.failures = Object.fromEntries(kept)
  const statuses = kept.flatMap(([m]) => {
    const st = state.failureStatus?.[m]
    return st === undefined ? [] : [[m, st] as const]
  })
  if (statuses.length === 0) delete state.failureStatus
  else state.failureStatus = Object.fromEntries(statuses)
}
