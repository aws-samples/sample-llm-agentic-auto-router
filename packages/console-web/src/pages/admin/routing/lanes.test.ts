// @vitest-environment node
// Lanes (ADR 0004): the routing page's lane patches, name checks against core, rules that target a lane (editor,
// reader, sentences), and the lane-binding choice for members and clients. Documents the patches produce are
// checked with core's own validatePolicy.

import { loadCatalog } from '@auto-router/pricing'
import { validatePolicy } from '@auto-router/core/policy'
import type { CatalogModelView, ConfigDocument, ConfigState, Dialect, Tier } from '@auto-router/console-contract'
import { beforeAll, describe, expect, it } from 'vitest'
import { createTranslator, loadMessages, type Translate } from '../../../i18n/messages.ts'
import { laneChoice, lanePatch } from '../lane-binding.tsx'
import { rulesOfBlock } from '../assessor/admin-rules.ts'
import { v11 } from './fixtures.ts'
import { addLane, LANE_LIMITS, laneModelOptions, laneNameIssue, laneRefs, lanesOf, missingDialects, removeLane, sealedLaneNames, setLaneModels, setLaneSealed } from './lanes.ts'
import { policyOf, readRules, type RoutingCtx } from './model.ts'
import { buildRule, ruleTarget } from './rule-build.ts'
import { render, renderSummary, ruleSentence, summary } from './sentences.ts'

const catalog: CatalogModelView[] = loadCatalog('ap-southeast-1').models.map((m) => ({ modelId: m.modelId, tier: m.tier as Tier, dialects: m.dialects as Dialect[], contextWindow: m.contextWindow }))
const ctx: RoutingCtx = { catalog, universe: catalog.map((m) => m.modelId) }
const SONNET = 'global.anthropic.claude-sonnet-5-5'
const OPUS = 'global.anthropic.claude-opus-5-5'
const AM: Dialect = 'anthropic-messages'
let en: Translate
let zh: Translate
beforeAll(async () => {
  en = createTranslator('en', await loadMessages('en'))
  zh = createTranslator('zh-CN', await loadMessages('zh-CN'))
})

/** v11 with lane hr (sealed, Sonnet for Claude clients). */
function withHr(): ConfigDocument {
  return setLaneModels(addLane(v11(), 'hr', true), 'hr', AM, [SONNET])
}

describe('lane names (core LANE_NAME_RE, LANE_RESERVED)', () => {
  it('lower-case code starting with a letter, never a tier or default, distinct', () => {
    expect(laneNameIssue('hr', [])).toBeUndefined()
    expect(laneNameIssue('hr-eu-2', [])).toBeUndefined()
    expect(laneNameIssue('HR', [])).toBe('pattern')
    expect(laneNameIssue('2hr', [])).toBe('pattern')
    expect(laneNameIssue('a'.repeat(25), [])).toBe('pattern')
    for (const n of ['fast', 'standard', 'frontier', 'default']) expect(laneNameIssue(n, [])).toBe('reserved')
    expect(laneNameIssue('hr', ['hr'])).toBe('taken')
  })
})

describe('lane patches', () => {
  it('add, seal, pick models: the result validates with core; unchanged patches return the document itself', () => {
    const d0 = v11()
    const d1 = addLane(d0, 'hr', true)
    expect(policyOf(d1).lanes).toEqual({ hr: { sealed: true, models: {} } })
    expect(() => validatePolicy(policyOf(d1))).toThrow(/at least one dialect with a model/)
    const d2 = setLaneModels(d1, 'hr', AM, [SONNET])
    expect(validatePolicy(policyOf(d2)).lanes?.hr).toEqual({ sealed: true, models: { [AM]: [{ model: SONNET }] } })
    // core adds auto:<lane> itself; the document does not need it
    expect(validatePolicy(policyOf(d2)).aliases['auto:hr']).toBe('lane:hr')
    expect(setLaneModels(d2, 'hr', AM, [SONNET])).toBe(d2)
    expect(setLaneSealed(d2, 'hr', true)).toBe(d2)
    expect(policyOf(setLaneSealed(d2, 'hr', false)).lanes?.hr?.sealed).toBe(false)
    expect(addLane(d2, 'hr', false)).toBe(d2) // taken
    expect(addLane(d2, 'fast', false)).toBe(d2) // reserved
    expect(d0).toEqual(v11()) // inputs are never mutated
  })

  it('kept entries keep their failover profiles; an empty list drops the dialect; at most maxLanes lanes', () => {
    const d = withHr()
    policyOf(d).lanes!.hr!.models[AM] = [{ model: SONNET, failover: ['apac.anthropic.claude-sonnet-5-5'] }]
    const two = setLaneModels(d, 'hr', AM, [SONNET, OPUS])
    expect(policyOf(two).lanes?.hr?.models[AM]).toEqual([{ model: SONNET, failover: ['apac.anthropic.claude-sonnet-5-5'] }, { model: OPUS }])
    expect(policyOf(setLaneModels(two, 'hr', AM, [])).lanes?.hr?.models).toEqual({})
    let many = v11()
    for (const n of ['a', 'b', 'c', 'd', 'e', 'f']) many = addLane(many, n, false)
    expect(lanesOf(policyOf(many)).length).toBe(LANE_LIMITS.maxLanes)
  })

  it('missing dialects and the model sources (universe ∩ catalog ∩ dialect, as the pools)', () => {
    const lane = policyOf(withHr()).lanes!.hr!
    expect(missingDialects(lane)).toEqual(['openai-responses', 'openai-chat'])
    const opts = laneModelOptions(ctx, AM)
    expect(opts).toContain(SONNET)
    expect(opts.every((m) => catalog.find((c) => c.modelId === m)?.dialects.includes(AM))).toBe(true)
    expect(laneModelOptions({ ...ctx, universe: [SONNET] }, 'openai-chat')).toEqual([])
  })

  it('removing a lane removes the rules, aliases and admin rules that point at it, so the document still validates', () => {
    const d = withHr()
    const p = policyOf(d)
    p.rules = [{ id: 'r-hr', when: { agentId: ['hr'] }, lane: 'hr' }, { id: 'r-fast', when: { lineageKind: 'subagent' }, tier: 'fast' }]
    p.aliases = { ...p.aliases, 'hr-work': 'lane:hr' }
    d.assessor = { ...d.assessor!, customRules: [{ id: 'x-hr', lane: 'hr', instruction: 'HR work.', state: 'observe' }, { id: 'x-ui', tier: 'frontier', instruction: 'UI work.', state: 'observe' }] } as never
    expect(validatePolicy(p).rules.map((r) => r.id)).toEqual(['r-hr', 'r-fast'])
    expect(laneRefs(d, 'hr')).toEqual({ rules: ['r-hr'], aliases: ['hr-work'], adminRules: ['x-hr'] })
    const gone = removeLane(d, 'hr')
    expect(policyOf(gone).lanes).toBeUndefined()
    expect(readRules(policyOf(gone).rules)?.map((r) => r.id)).toEqual(['r-fast'])
    expect(policyOf(gone).aliases).not.toHaveProperty('hr-work')
    expect(rulesOfBlock(gone.assessor).map((r) => r.id)).toEqual(['x-ui'])
    expect(() => validatePolicy(policyOf(gone))).not.toThrow()
    expect(removeLane(gone, 'hr')).toBe(gone)
  })
})

describe('rules that target a lane', () => {
  it('readRules takes exactly one of tier and lane; buildRule encodes `lane:<name>`', () => {
    expect(readRules([{ id: 'a', when: {}, lane: 'hr' }])).toEqual([{ id: 'a', when: {}, lane: 'hr' }])
    expect(readRules([{ id: 'a', when: {}, lane: 'hr', tier: 'fast' }])).toBeUndefined()
    expect(readRules([{ id: 'a', when: {}, lane: 'Fast' }])).toBeUndefined()
    expect(readRules([{ id: 'a', when: {} }])).toBeUndefined()
    expect(buildRule('r', 'lane:hr', [{ kind: 'agentId', text: 'hr' }]).rule).toEqual({ id: 'r', when: { agentId: ['hr'] }, lane: 'hr' })
    expect(buildRule('r', 'fast', []).rule).toEqual({ id: 'r', when: {}, tier: 'fast' })
    expect(ruleTarget({ lane: 'hr' })).toBe('lane:hr')
    expect(ruleTarget({ tier: 'frontier' })).toBe('frontier')
  })

  it('sentences name the lane and its models, never a difficulty; What happens now lists each lane', () => {
    const d = withHr()
    policyOf(d).rules = [{ id: 'r-hr', when: { agentId: ['hr'] }, lane: 'hr' }]
    const r = readRules(policyOf(d).rules)![0]!
    expect(render(en, ruleSentence(r, d, ctx))).toBe('Agent id `hr` → lane `hr` (Claude: Sonnet 5.5)')
    expect(render(zh, ruleSentence(r, d, ctx))).toBe('Agent id 是 `hr` → 通道 `hr`（Claude：Sonnet 5.5）')
    const s = Object.fromEntries(renderSummary(en, summary(d, ctx)))
    expect(s[AM]).toContain('Agent id `hr` → Sonnet 5.5 (lane `hr`)')
    expect(s['openai-chat']).toContain('Agent id `hr` → — (lane `hr`)')
    expect(s.shared).toContain('lane `hr` (sealed): requests for `auto:hr`, matching rules and bound callers are served by Claude: Sonnet 5.5 only; what it cannot serve is refused.')
  })
})

describe('lane binding choice (members and service clients)', () => {
  const state = (doc: ConfigDocument, identity: 'off' | 'observe' | 'require' | undefined): ConfigState =>
    ({ active: { document: doc }, effective: { identityMode: identity ? { source: 'document', value: identity } : { source: 'unknown' }, document: doc } }) as unknown as ConfigState
  it('sealed lanes only, under identity require; otherwise says why', () => {
    const d = addLane(withHr(), 'research', false)
    expect(sealedLaneNames(policyOf(d))).toEqual(['hr'])
    expect(laneChoice(state(d, 'require'))).toEqual({ sealed: ['hr'] })
    expect(laneChoice(state(d, 'observe'))).toEqual({ sealed: ['hr'], blocked: 'identity' })
    expect(laneChoice(state(d, undefined)).blocked).toBe('identity')
    expect(laneChoice(state(v11(), 'require'))).toEqual({ sealed: [], blocked: 'none' })
    expect(laneChoice(undefined)).toEqual({ sealed: [], blocked: 'unknown' })
  })
  it('patch: unchanged sends nothing (never re-validated), empty unbinds', () => {
    expect(lanePatch('hr', 'hr')).toBeUndefined()
    expect(lanePatch('', undefined)).toBeUndefined()
    expect(lanePatch('', 'hr')).toBeNull()
    expect(lanePatch('hr', undefined)).toBe('hr')
  })
})
