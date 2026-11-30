// ADR 0004 (lanes), phase P1: a caller bound to a sealed lane is decided inside it; nothing is ever served elsewhere.
import { describe, expect, it } from 'vitest'
import { fixtureCatalog, HAIKU, OPUS, priceOf, SOL, SONNET } from './__fixtures__/catalog.ts'
import { assistantText, assistantThinking, assistantToolUse, Conversation, filler, Harness, SEC, T0, testPolicy, toolResult, userText } from './__fixtures__/traces.ts'
import { LaneError } from './decide.ts'
import { checkPolicyAgainstCatalog, laneModelIds, PolicyError, validatePolicy, type PolicyInput } from './policy.ts'
import type { ModelPrice, PriceCatalog } from './pricing-types.ts'
import { parseReason } from './reason.ts'
import { policySwapEffects } from './swap-effects.ts'
import type { DecideExtras } from './types.ts'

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
    expect(policySwapEffects(testPolicy(), prev, catalog).map((e) => e.effect)).toEqual(['lane-added'])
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
