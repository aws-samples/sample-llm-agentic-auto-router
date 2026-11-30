// ADR 0004 (lanes), phase P1: a caller bound to a sealed lane is decided inside it; nothing is ever served elsewhere.
import { describe, expect, it } from 'vitest'
import { fixtureCatalog, HAIKU, OPUS, priceOf, SOL, SONNET } from './__fixtures__/catalog.ts'
import { assistantText, assistantThinking, assistantToolUse, Conversation, filler, Harness, SEC, T0, testPolicy, toolResult, userText } from './__fixtures__/traces.ts'
import { LaneError, laneRootOf } from './decide.ts'
import { createEngine } from './engine.ts'
import { InMemoryStateStore } from './store-memory.ts'
import { checkPolicyAgainstCatalog, laneModelIds, PolicyError, validatePolicy, type PolicyInput } from './policy.ts'
import type { ModelPrice, PriceCatalog } from './pricing-types.ts'
import { parseReason } from './reason.ts'
import { policySwapEffects } from './swap-effects.ts'
import type { AssessorResult, DecideExtras, TierAssessor } from './types.ts'

const HR_L = 'hrco/hr-large'
const HR_L2 = 'hrco/hr-large-eu'
const HR_S = 'hrco/hr-small'
const hr = (modelId: string, contextWindow: number, input: number): ModelPrice => ({
  ...priceOf(SONNET), modelId, provider: 'hrco', family: 'other', contextWindow, dialects: ['anthropic-messages', 'openai-chat', 'openai-responses'],
  price: { ...priceOf(SONNET).price, input },
} as ModelPrice)
const catalog: PriceCatalog = { ...fixtureCatalog, models: [...fixtureCatalog.models, hr(HR_L, 1_000_000, 3), hr(HR_L2, 1_000_000, 3), hr(HR_S, 200_000, 1)] }

const lanes = { hr: { sealed: true, models: { 'anthropic-messages': [{ model: HR_L, failover: [HR_L2] }, { model: HR_S }] } } }
const lanePolicy = (over: Partial<PolicyInput> = {}) => testPolicy({ lanes, ...over } as Partial<PolicyInput>)
const bound: DecideExtras = { lane: 'hr' }
const harness = (over: Partial<PolicyInput> = {}, extras: DecideExtras = bound) => new Harness(lanePolicy(over), { catalog }, extras)

describe('lanes in the policy', () => {
  it('validates names, keys and models; absent lanes leave the policy as it was', () => {
    expect(testPolicy().lanes).toBeUndefined()
    expect(lanePolicy().lanes).toEqual(lanes)
    const bad = (l: unknown) => { try { testPolicy({ lanes: l } as Partial<PolicyInput>); return [] } catch (e) { return (e as PolicyError).issues } }
    expect(bad({ frontier: lanes.hr })[0]).toMatch(/^lanes\.frontier: name must match/)
    expect(bad({ 'HR': lanes.hr })[0]).toMatch(/^lanes\.HR: name/)
    expect(bad({ hr: { sealed: 'yes', models: lanes.hr.models } })).toEqual(['lanes.hr.sealed: boolean required'])
    expect(bad({ hr: { sealed: true, models: {} } })).toEqual(['lanes.hr.models: at least one dialect with a model required'])
    expect(bad({ hr: { sealed: true, models: { 'anthropic-messages': [{ model: HR_L }, { model: HR_L }] } } })).toEqual([`lanes.hr.models.anthropic-messages[1].model: duplicate '${HR_L}'`])
    expect(bad({ hr: { ...lanes.hr, sealedd: true } })[0]).toMatch(/^lanes\.hr\.sealedd: unknown key/)
    expect(bad({ a: lanes.hr, b: lanes.hr, c: lanes.hr, d: lanes.hr, e: lanes.hr, f: lanes.hr })).toContain('lanes: at most 5 lanes (got 6)')
    expect(laneModelIds(lanePolicy().lanes!.hr!)).toEqual([HR_L, HR_L2, HR_S])
  })

  it('checks lane models against the catalog and dialect', () => {
    expect(() => checkPolicyAgainstCatalog(lanePolicy(), catalog)).not.toThrow()
    try {
      checkPolicyAgainstCatalog(lanePolicy(), fixtureCatalog)
      expect.unreachable()
    } catch (e) {
      expect((e as PolicyError).issues[0]).toMatch(/^lanes\.hr\.models\.anthropic-messages\[0\]: model 'hrco\/hr-large' not in catalog/)
    }
    const chat = validatePolicy({ ...lanePolicy(), lanes: { hr: { sealed: true, models: { 'openai-responses': [{ model: OPUS }] } } } })
    expect(() => checkPolicyAgainstCatalog(chat, catalog)).toThrow(/does not support openai-responses/)
  })

  it('swap effects: removing or unsealing a sealed lane, or one of its models, is disruptive', () => {
    const prev = lanePolicy()
    expect(policySwapEffects(prev, testPolicy(), catalog).filter((e) => e.lane)).toMatchObject([{ effect: 'lane-removed', severity: 'disruptive', lane: 'hr' }])
    const unsealed = lanePolicy({ lanes: { hr: { ...lanes.hr, sealed: false } } } as Partial<PolicyInput>)
    expect(policySwapEffects(prev, unsealed, catalog).map((e) => [e.effect, e.severity])).toEqual([['lane-unsealed', 'disruptive']])
    const fewer = lanePolicy({ lanes: { hr: { sealed: true, models: { 'anthropic-messages': [{ model: HR_L }] } } } } as Partial<PolicyInput>)
    expect(policySwapEffects(prev, fewer, catalog).filter((e) => e.lane).map((e) => [e.effect, e.severity, e.model])).toEqual([
      ['lane-model-removed', 'disruptive', HR_L2], ['lane-model-removed', 'disruptive', HR_S]])
    expect(policySwapEffects(testPolicy(), prev, catalog).map((e) => e.effect)).toEqual(['lane-added', 'alias-added'])
  })
})

describe('a caller bound to a sealed lane', () => {
  it('starts on the first lane model; tier hints, tier aliases and rules do not apply', async () => {
    const rules = [{ id: 'big', when: { minPromptTokens: 0 }, tier: 'frontier' as const }]
    const hz = harness({ rules })
    for (const [model, headers] of [['auto', {}], ['auto:frontier', {}], ['auto', { 'x-router-tier': 'fast' }]] as const) {
      const conv = new Conversation({ model }).push(userText('payroll question'))
      const d = (await hz.cc(conv.body(), { ...headers, 'x-claude-code-session-id': `s-${model}-${Object.keys(headers).length}` })).decision
      expect(d).toMatchObject({ action: 'initialize', model: HR_L, point: 'session-start', lane: { name: 'hr', sealed: true, source: 'binding' } })
      expect(parseReason(d.reason)).toMatchObject({ code: 'session-start', lane: 'hr' })
    }
  })

  it('serves the lane in observe mode too', async () => {
    const hz = harness({ mode: 'observe', observeDefaults: { 'anthropic-messages': SONNET, 'openai-chat': SOL, 'openai-responses': SOL } } as Partial<PolicyInput>)
    const d = (await hz.cc(new Conversation().push(userText('hi')).body())).decision
    expect(d).toMatchObject({ model: HR_L, mode: 'observe', wouldChoose: HR_L, projected: { model: HR_L, switch: false } })
  })

  it('keeps its lane model through user turns; a break point takes the first lane model again', async () => {
    const hz = harness()
    const conv = new Conversation().push(userText('a'))
    await hz.cc(conv.body())
    conv.push(assistantText('b'), userText('c'))
    expect((await hz.cc(conv.body(), {}, { at: T0 + 5 * SEC })).decision).toMatchObject({ action: 'retain', model: HR_L, point: 'user-turn' })
  })

  it('pins: a lane model is a pin, any other model is refused with lane-pin-outside', async () => {
    const hz = harness()
    const inLane = await hz.cc(new Conversation({ model: HR_S }).push(userText('a')).body())
    expect(inLane.decision).toMatchObject({ action: 'pin', model: HR_S, lane: { name: 'hr' } })
    await expect(hz.cc(new Conversation({ model: OPUS }).push(userText('a')).body(), { 'x-claude-code-session-id': 's2' }))
      .rejects.toMatchObject({ name: 'LaneError', code: 'lane-pin-outside', lane: 'hr' })
    await expect(hz.cc(new Conversation().push(userText('a')).body(), { 'x-claude-code-session-id': 's3', 'x-router-pin': SONNET }))
      .rejects.toBeInstanceOf(LaneError)
  })

  it('fails over inside the lane only: the other profile, then another lane model, then retain', async () => {
    const hz = harness()
    const conv = new Conversation().push(userText('a'))
    await hz.cc(conv.body())
    conv.push(assistantText('b'), userText('c'))
    await hz.cc(conv.body(), {}, { at: T0 + 1 * SEC, status: 429 })
    expect((await hz.cc(conv.body(), {}, { at: T0 + 2 * SEC, status: 429 })).decision).toMatchObject({ model: HR_L2, point: 'failover', lane: { name: 'hr' } })
    expect((await hz.cc(conv.body(), {}, { at: T0 + 3 * SEC, status: 503 })).decision).toMatchObject({ model: HR_S, point: 'failover' })
    // every lane model failed within the window: the lineage keeps its model (failures never move `current`), never a pool model
    expect((await hz.cc(conv.body(), {}, { at: T0 + 4 * SEC })).decision).toMatchObject({ action: 'retain', model: HR_L, point: 'failover', lane: { name: 'hr' } })
  })

  it('refuses a dialect the lane has no model for', async () => {
    const hz = harness()
    await expect(hz.step('openai-chat', { model: 'auto', messages: [{ role: 'user', content: 'hi' }] })).rejects.toMatchObject({ code: 'lane-no-model' })
  })

  it('a Codex thread-title side call is served in the lane, whatever body model it names', async () => {
    const hz = harness({ lanes: { hr: { sealed: true, models: { 'openai-responses': [{ model: HR_S }] } } } } as Partial<PolicyInput>)
    const meta = { 'x-codex-turn-metadata': JSON.stringify({ session_id: 'T', thread_source: 'thread_title', request_kind: 'turn' }) }
    const body = (model: string) => ({ model, tools: [], input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'title?' }] }], client_metadata: meta, store: false })
    for (const model of ['auto', 'gpt-6-mini', 'global.openai.gpt-6-luna']) {
      const st = await hz.step('openai-responses', body(model), { session_id: `T-${model}` })
      expect(st.summary.hints.sideCall).toBe('thread-title')
      expect(st.decision).toMatchObject({ model: HR_S, lane: { name: 'hr' } })
    }
  })

  it('a prompt only the large model fits goes there; none fits → lane-context', async () => {
    const hz = harness({ lanes: { hr: { sealed: true, models: { 'anthropic-messages': [{ model: HR_S }, { model: HR_L }] } } } } as Partial<PolicyInput>)
    const big = new Conversation().push(userText(filler(300_000)))
    expect((await hz.cc(big.body())).decision).toMatchObject({ model: HR_L })
    const small = new Harness(testPolicy({ lanes: { hr: { sealed: true, models: { 'anthropic-messages': [{ model: HR_S }] } } } } as Partial<PolicyInput>), { catalog }, bound)
    await expect(small.cc(big.body())).rejects.toMatchObject({ code: 'lane-context' })
  })

  it('a lineage outside the lane (bound mid-session) moves in at once; thinking signatures across providers cannot', async () => {
    const free = new Harness(lanePolicy(), { catalog })
    const conv = new Conversation().push(userText('a'))
    expect((await free.cc(conv.body())).decision.model).toBe(SONNET)
    conv.push(assistantToolUse('t1', 'ls'), toolResult('t1', 'ok'))
    const moved = await free.engine.decide(free.engine.summarize('anthropic-messages', conv.body(), { 'x-claude-code-session-id': 'sess-1' }, T0 + SEC), bound)
    expect(moved).toMatchObject({ action: 'switch', model: HR_L, reason: expect.stringMatching(/^lane-enter: /) })

    const thinking = new Conversation().push(userText('a'), assistantThinking('hmm'), userText('b'))
    const s2 = free.engine.summarize('anthropic-messages', thinking.body(), { 'x-claude-code-session-id': 'sess-1' }, T0 + 2 * SEC)
    s2.prefix.blockHashes = [] // a new prefix: not the tool loop above
    expect(s2.nonPortableState).toContain('anthropic-thinking-signature')
    await expect(free.engine.decide(s2, bound)).rejects.toMatchObject({ code: 'lane-not-portable', tags: ['anthropic-thinking-signature'] })
  })

  it('an unknown or unsealed lane is refused before anything is chosen', async () => {
    await expect(harness({}, { lane: 'legal' }).cc(new Conversation().push(userText('a')).body())).rejects.toMatchObject({ code: 'lane-unavailable' })
    const unsealed = harness({ lanes: { hr: { ...lanes.hr, sealed: false } } } as Partial<PolicyInput>)
    await expect(unsealed.cc(new Conversation().push(userText('a')).body())).rejects.toMatchObject({ code: 'lane-unavailable' })
  })

  it('records the lane on the lineage; an unbound caller is untouched by lanes', async () => {
    const hz = harness()
    const st = await hz.cc(new Conversation().push(userText('a')).body())
    expect((await hz.store.get(st.summary.session.lineage))!.lane).toEqual({ name: 'hr', sealed: true, atMs: T0 })
    const free = new Harness(lanePolicy(), { catalog })
    const d = (await free.cc(new Conversation().push(userText('a')).body())).decision
    expect(d.lane).toBeUndefined()
    expect([OPUS, SONNET, HAIKU]).toContain(d.model)
  })
})

// ---------------------------------------------------------------- P2: aliases, rules, held lanes, fallback, retirement

const openLanes = { ...lanes, side: { sealed: false, models: { 'anthropic-messages': [{ model: HR_S }] } } }
const p2 = (over: Partial<PolicyInput> = {}) => lanePolicy({ lanes: openLanes, ...over } as Partial<PolicyInput>)
const free = (over: Partial<PolicyInput> = {}) => new Harness(p2(over), { catalog })
const sess = (id: string) => ({ 'x-claude-code-session-id': id })

describe('entering a lane without a binding', () => {
  it('every lane has auto:<lane>; lane aliases and lane rules are validated', () => {
    expect(p2().aliases).toMatchObject({ auto: 'default', 'auto:hr': 'lane:hr', 'auto:side': 'lane:side' })
    const bad = (over: Record<string, unknown>) => { try { p2(over as Partial<PolicyInput>); return [] } catch (e) { return (e as PolicyError).issues } }
    expect(bad({ aliases: { auto: 'default', 'auto:hr': 'frontier' } })).toEqual(['aliases.auto:hr: reserved for lane hr (lane:hr)'])
    expect(bad({ aliases: { auto: 'default', hr: 'lane:legal' } })).toEqual(["aliases.hr: no lane 'legal'"])
    expect(bad({ rules: [{ id: 'r', when: {}, lane: 'legal' }] })).toEqual(["rules[0].lane: no lane 'legal'"])
    expect(bad({ rules: [{ id: 'r', when: {}, lane: 'hr', tier: 'fast' }] })).toEqual(['rules[0]: either tier or lane, not both'])
    expect(p2({ aliases: { auto: 'default', people: 'lane:hr' } }).aliases.people).toBe('lane:hr')
  })

  it('an auto:<lane> alias enters the lane; the session stays in it whatever it names later, sub-agents included', async () => {
    const hz = free()
    const conv = new Conversation({ model: 'auto:hr' }).push(userText('payroll'))
    const first = await hz.cc(conv.body(), sess('s1'))
    expect(first.decision).toMatchObject({ model: HR_L, lane: { name: 'hr', sealed: true, source: 'alias' } })
    expect(await hz.store.rootLane(first.summary.session.root)).toEqual({ name: 'hr', sealed: true })
    conv.push(assistantText('ok'), userText('more'))
    const later = await hz.cc(conv.body('auto:frontier'), sess('s1'), { at: T0 + SEC })
    expect(later.decision).toMatchObject({ model: HR_L, lane: { name: 'hr', source: 'held' } })
    // a sub-agent of the same root (parent session header) is held by the root's lane
    const sub = await hz.cc(new Conversation({ model: 'auto' }).push(userText('explore')).body(), { 'x-claude-code-session-id': 's1-sub', 'x-router-parent-session': 's1' }, { at: T0 + 2 * SEC })
    expect(sub.summary.session.root).toBe(first.summary.session.root)
    expect(sub.decision).toMatchObject({ model: HR_L, lane: { name: 'hr', source: 'held' } })
    // a pin outside a sealed lane the session is held in is refused (L8)
    await expect(hz.cc(conv.body(SONNET), sess('s1'), { at: T0 + 3 * SEC })).rejects.toMatchObject({ code: 'lane-pin-outside' })
  })

  it('a lane rule enters the lane where a rule would set the tier; a tier hint or tier alias wins', async () => {
    const hz = free({ rules: [{ id: 'hr-agent', when: { minPromptTokens: 0 }, lane: 'hr' }] } as Partial<PolicyInput>)
    const d = (await hz.cc(new Conversation().push(userText('a')).body(), sess('r1'))).decision
    expect(d.lane).toEqual({ name: 'hr', sealed: true, source: 'rule:hr-agent' })
    const tierAlias = (await hz.cc(new Conversation({ model: 'auto:fast' }).push(userText('a')).body(), sess('r2'))).decision
    expect(tierAlias.lane).toBeUndefined()
    expect(tierAlias.model).toBe(HAIKU)
  })

  it('observe mode: an alias or rule never moves a session into a lane', async () => {
    const hz = free({ mode: 'observe', observeDefaults: { 'anthropic-messages': SONNET, 'openai-chat': SOL, 'openai-responses': SOL } } as Partial<PolicyInput>)
    const st = await hz.cc(new Conversation({ model: 'auto:hr' }).push(userText('a')).body(), sess('o1'))
    expect(st.decision).toMatchObject({ model: SONNET })
    expect(st.decision.lane).toBeUndefined()
    expect(await hz.store.rootLane(st.summary.session.root)).toBeUndefined()
  })

  it('a best-effort entry waits out a tool loop, then enters at the next user turn', async () => {
    const hz = free()
    const conv = new Conversation().push(userText('a'))
    expect((await hz.cc(conv.body(), sess('t1'))).decision.model).toBe(SONNET)
    conv.push(assistantToolUse('t1', 'ls'), toolResult('t1', 'ok'))
    const inLoop = await hz.cc(conv.body('auto:hr'), sess('t1'), { at: T0 + SEC })
    expect(inLoop.decision).toMatchObject({ model: SONNET, point: 'hard-lock-tool-loop' })
    expect(inLoop.decision.lane).toBeUndefined()
    conv.push(assistantText('done'), userText('next'))
    const turn = await hz.cc(conv.body('auto:hr'), sess('t1'), { at: T0 + 2 * SEC })
    expect(turn.decision).toMatchObject({ action: 'switch', model: HR_L, reason: expect.stringMatching(/^lane-enter: /), lane: { source: 'alias' } })
  })

  it('a lane that is not sealed hands what it cannot serve back to the pool', async () => {
    const hz = free()
    const chat = await hz.step('openai-chat', { model: 'auto:side', messages: [{ role: 'user', content: 'hi' }] })
    expect(chat.decision.lane).toBeUndefined()
    expect(parseReason(chat.decision.reason).laneFallback).toBe('side')
    // and a pin may leave it
    const conv = new Conversation({ model: 'auto:side' }).push(userText('a'))
    expect((await hz.cc(conv.body(), sess('n1'))).decision.lane).toMatchObject({ name: 'side', sealed: false })
    conv.push(assistantText('b'), userText('c'))
    expect((await hz.cc(conv.body(OPUS), sess('n1'), { at: T0 + SEC })).decision).toMatchObject({ action: 'pin', model: OPUS })
  })
})

describe('a session in a lane when the lane changes', () => {
  async function inHr(policy = p2()) {
    const store = new InMemoryStateStore()
    const one = createEngine({ policy, catalog, store, now: () => T0 })
    const conv = new Conversation({ model: 'auto:hr' }).push(userText('a'))
    const s1 = one.summarize('anthropic-messages', conv.body(), sess('x1'), T0)
    const d1 = await one.decide(s1)
    await one.record(s1, d1, { servedModel: d1.model, status: 200 })
    conv.push(assistantText('b'), userText('c'))
    const next = (policy2: ReturnType<typeof p2>, extras?: DecideExtras, body = conv.body('auto')) => {
      const e = createEngine({ policy: policy2, catalog, store, now: () => T0 + SEC })
      return e.decide(e.summarize('anthropic-messages', body, sess('x1'), T0 + SEC), extras)
    }
    return { next, store }
  }

  it('a removed or unsealed sealed lane refuses its sessions (lane-retired), even with no lanes left', async () => {
    const { next } = await inHr()
    await expect(next(testPolicy())).rejects.toMatchObject({ code: 'lane-retired', lane: 'hr' })
    await expect(next(p2({ lanes: { side: openLanes.side } } as Partial<PolicyInput>))).rejects.toMatchObject({ code: 'lane-retired' })
    await expect(next(p2({ lanes: { ...openLanes, hr: { ...lanes.hr, sealed: false } } } as Partial<PolicyInput>))).rejects.toMatchObject({ code: 'lane-retired' })
    await expect(next(testPolicy(), undefined, new Conversation({ model: SONNET }).push(userText('a'), assistantText('b'), userText('c')).body())).rejects.toMatchObject({ code: 'lane-retired' })
  })

  it('a removed lane that was not sealed lets its sessions back into the pool', async () => {
    const pol = p2({ lanes: { ...openLanes, hr: { ...lanes.hr, sealed: false } } } as Partial<PolicyInput>)
    const { next } = await inHr(pol)
    const d = await next(testPolicy())
    expect(d.lane).toBeUndefined()
  })

  it('a binding to another lane than the sealed one the session is in is a conflict', async () => {
    const two = p2({ lanes: { ...openLanes, legal: { sealed: true, models: { 'anthropic-messages': [{ model: HR_L2 }] } } } } as Partial<PolicyInput>)
    const { next } = await inHr(two)
    await expect(next(two, { lane: 'legal' })).rejects.toMatchObject({ code: 'lane-conflict', lane: 'legal' })
    expect((await next(two, { lane: 'hr' })).lane).toMatchObject({ name: 'hr', source: 'binding' })
  })
})

describe('side calls follow their session root', () => {
  it("a Codex thread-title call of a session in a lane is served in it (its root '<sid>/side:thread-title' maps to <sid>)", async () => {
    const hz = free({ lanes: { hr: { sealed: true, models: { 'openai-responses': [{ model: HR_S }] } } } } as Partial<PolicyInput>)
    const meta = (src: string) => ({ 'x-codex-turn-metadata': JSON.stringify({ session_id: 'C1', thread_source: src, request_kind: 'turn' }) })
    const turn = { model: 'auto:hr', input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'payroll' }] }], client_metadata: meta('user'), store: false }
    const main = await hz.step('openai-responses', turn, { 'x-router-session': 'C1' })
    expect(main.decision.lane).toMatchObject({ name: 'hr', source: 'alias' })
    const title = await hz.step('openai-responses', { ...turn, model: 'gpt-6-mini', tools: [], client_metadata: meta('thread_title') }, { 'x-router-session': 'C1' })
    expect(title.summary.hints.sideCall).toBe('thread-title')
    expect(laneRootOf(title.summary.session)).toBe(main.summary.session.root)
    expect(title.decision).toMatchObject({ model: HR_S, lane: { name: 'hr', source: 'held' } })
  })
})

describe('no lanes, no cost', () => {
  it('a policy without lanes and an unbound caller make no extra store calls (no rootLane, no early get)', async () => {
    const counts: Record<string, number> = {}
    const inner = new InMemoryStateStore()
    const spy = new Proxy(inner, { get(t, k, r) { const v = Reflect.get(t, k, r); return typeof v === 'function' ? (...a: unknown[]) => { counts[String(k)] = (counts[String(k)] ?? 0) + 1; return v.apply(t, a) } : v } })
    const e = createEngine({ policy: testPolicy(), catalog, store: spy, now: () => T0 })
    const s = e.summarize('anthropic-messages', new Conversation().push(userText('a')).body(), sess('z1'), T0)
    await e.decide(s)
    expect(counts.rootLane).toBeUndefined()
    expect(counts.get).toBe(1) // decide's own read only
  })
})

// ---------------------------------------------------------------- P3: admin lane rules through the assessor

describe('an assessor lane opinion (admin lane rule)', () => {
  const laneAssessor = (lane: string | undefined, tier?: 'fast' | 'standard' | 'frontier'): TierAssessor => ({
    id: 'fake/lane',
    assess: async (): Promise<AssessorResult> => ({ status: 'ok', confidence: 0.4, audit: {}, latencyMs: 1, ...(tier ? { tier } : {}), ...(lane ? { lane } : {}) }),
  })
  const withAssessor = (mode: 'auto' | 'observe', lane: string | undefined, over: Partial<PolicyInput> = {}, tier?: 'fast' | 'standard' | 'frontier') =>
    new Harness(p2(over), { catalog, assessor: laneAssessor(lane, tier), assessorMode: mode, assessorMinConfidence: 0 }, { card: () => ({}) })

  it('assessor auto + policy auto: the request is served in the lane, and the session stays there without consulting again', async () => {
    const hz = withAssessor('auto', 'hr', {}, 'frontier')
    const conv = new Conversation().push(userText('payroll'))
    const first = await hz.cc(conv.body(), sess('a1'))
    expect(first.decision).toMatchObject({ model: HR_L, lane: { name: 'hr', sealed: true, source: 'assessor' }, assessment: { lane: 'hr', applied: true } })
    expect(await hz.store.rootLane(first.summary.session.root)).toEqual({ name: 'hr', sealed: true })
    const st = (await hz.store.get(first.summary.session.lineage))!
    expect(st.heldOpinion?.tier).toBe('frontier') // the tier part is held as usual; the lane is held by its marker
    expect(st.assessed?.lane).toBe('hr')
    conv.push(assistantText('ok'), userText('and the bonus?'))
    const next = await hz.cc(conv.body(), sess('a1'), { at: T0 + SEC })
    expect(next.decision).toMatchObject({ model: HR_L, lane: { source: 'held' } })
    expect(next.decision.assessment).toBeUndefined()
  })

  it('assessor observe: the lane is reported, never served', async () => {
    const hz = withAssessor('observe', 'hr')
    const st = await hz.cc(new Conversation().push(userText('payroll')).body(), sess('a2'))
    expect(st.decision.lane).toBeUndefined()
    await hz.engine.settle?.(st.summary)?.patch
    expect(await hz.store.rootLane(st.summary.session.root)).toBeUndefined()
  })

  it('policy observe: an assessor lane opinion does not move the session', async () => {
    const hz = withAssessor('auto', 'hr', { mode: 'observe', observeDefaults: { 'anthropic-messages': SONNET, 'openai-chat': SOL, 'openai-responses': SOL } } as Partial<PolicyInput>)
    const st = await hz.cc(new Conversation().push(userText('payroll')).body(), sess('a3'))
    expect(st.decision.lane).toBeUndefined()
    expect(st.decision.model).toBe(SONNET)
  })

  it('a lane the policy does not have is ignored; malformed lane values are dropped', async () => {
    const hz = withAssessor('auto', 'legal')
    expect((await hz.cc(new Conversation().push(userText('a')).body(), sess('a4'))).decision.lane).toBeUndefined()
    const bad = withAssessor('auto', 'Not A Lane')
    const d = (await bad.cc(new Conversation().push(userText('a')).body(), sess('a5'))).decision
    expect(d.lane).toBeUndefined()
    expect(d.assessment?.status).toBe('ok')
    expect(d.assessment?.lane).toBeUndefined()
  })
})

describe('a lane that is not sealed, every model failed', () => {
  it('hands the request back to the pool (a sealed lane keeps the lineage where it is)', async () => {
    const hz = free()
    const conv = new Conversation({ model: 'auto:side' }).push(userText('a'))
    expect((await hz.cc(conv.body(), sess('f1'))).decision.model).toBe(HR_S)
    conv.push(assistantText('b'), userText('c'))
    await hz.cc(conv.body('auto'), sess('f1'), { at: T0 + SEC, status: 503 })
    const d = (await hz.cc(conv.body('auto'), sess('f1'), { at: T0 + 2 * SEC })).decision
    expect(d.lane).toBeUndefined()
    expect(parseReason(d.reason).laneFallback).toBe('side')
    expect([OPUS, SONNET, HAIKU]).toContain(d.model)
  })
})
