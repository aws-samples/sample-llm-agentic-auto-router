// ADR 0004 (lanes), phase P1, end to end through the router: a caller bound to a sealed lane reaches the lane's
// provider only (every upstream call), anything the lane cannot serve is refused with a 4xx before any upstream call,
// and a binding the policy cannot honour is refused rather than dropped.
import { afterEach, describe, expect, it } from 'vitest'
import type { Dialect } from '@auto-router/pricing'
import { createHash } from 'node:crypto'
import { loadPack, packDirs } from '@auto-router/assessor'
import { assessorLog, settingsFingerprint } from './assessor.ts'
import { betaVeto } from './beta.ts'
import { failoverTargets } from './failover.ts'
import { laneTiers } from './models.ts'
import { createRuntime } from './runtime.ts'
import { bakedDocument, INVALID_LANE, resolveLane, validatePrincipals, validateConfigDocument } from './settings.ts'
import { compatReply, HAIKU, HAIKU_JP, hopHeaders, LUNA, startFakeBedrock, startFakeCompatible, startRouter, testPolicy, testRegistry, type TestRouter } from './test-helpers.ts'
import { loadCatalog, mergeRegistry } from '@auto-router/pricing'
import { InMemoryStateStore } from '@auto-router/core'

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => { while (cleanups.length) await (cleanups.pop() as () => Promise<void>)() })

const SONNET = 'global.anthropic.claude-sonnet-5-5'
const lanes = { hr: { sealed: true, models: { 'anthropic-messages': [{ model: 'compat/haiku-x' }], 'openai-chat': [{ model: 'compat/luna-x' }], 'openai-responses': [{ model: 'compat/luna-x' }] } } }
const lanePolicy = () => testPolicy({ lanes } as Parameters<typeof testPolicy>[0])
const PRINCIPALS = { 'user:hr1': { lane: 'hr' }, 'user:bad': { lane: 'HR!', group: 'nope' }, 'user:legal': { lane: 'legal' }, 'user:plain': { group: 'member' } }

async function setup(who: () => string | undefined, policy = lanePolicy(), shared?: InMemoryStateStore) {
  const compat = await startFakeCompatible()
  const bedrock = await startFakeBedrock((r) => compatReply(r.path.includes('/anthropic/') ? 'anthropic-messages' : r.path.endsWith('/responses') ? 'openai-responses' : 'openai-chat', r.json))
  const providers = testRegistry(new URL('/api', compat.url))
  const router = await startRouter(bedrock.url, {
    policy, providers, deps: { principalOf: who }, ...(shared ? { store: shared } : {}),
    runtime: ({ catalog, registry, store, sink }) => {
      const rt = createRuntime(bakedDocument(policy), { catalog, ...(registry ? { registry } : {}), store, sink, buildAssessor: () => ({ ok: true }) })
      rt.applyPrincipals(PRINCIPALS, '"p1"')
      return rt
    },
  })
  cleanups.push(compat.close, bedrock.close, router.close)
  return { compat, bedrock, router }
}

const PATH: Record<Dialect, string> = { 'anthropic-messages': '/v1/messages', 'openai-chat': '/v1/chat/completions', 'openai-responses': '/v1/responses' }
function body(d: Dialect, model: string, extra: Record<string, unknown> = {}): string {
  if (d === 'anthropic-messages') return JSON.stringify({ model, max_tokens: 16, messages: [{ role: 'user', content: 'payroll' }], ...extra })
  if (d === 'openai-chat') return JSON.stringify({ model, messages: [{ role: 'user', content: 'payroll' }], ...extra })
  return JSON.stringify({ model, input: 'payroll', store: false, ...extra })
}
const post = (r: TestRouter, d: Dialect, b: string, headers: Record<string, string> = {}) =>
  fetch(r.url + PATH[d], { method: 'POST', body: b, headers: { 'content-type': 'application/json', 'anthropic-version': '2023-06-01', ...hopHeaders(), ...headers } })
const reqs = (r: TestRouter) => r.logs.filter((l) => l.kind !== 'config')

describe('principals.json lane bindings', () => {
  it('keeps a binding whatever else is wrong with the entry; resolveLane refuses what the policy cannot honour', () => {
    const p = validatePrincipals(PRINCIPALS)
    expect(p.ok).toBe(true)
    if (!p.ok) return
    expect(p.value.get('user:hr1')).toEqual({ lane: 'hr' })
    expect(p.value.get('user:bad')).toEqual({ lane: INVALID_LANE }) // bad group dropped, binding kept (fail closed)
    expect(p.warnings?.join()).toMatch(/user:bad\.lane: a lane name required/)
    const policy = lanePolicy()
    expect(resolveLane(policy, p.value, 'user:hr1')).toEqual({ lane: 'hr' })
    expect(resolveLane(policy, p.value, 'user:bad')).toEqual({ refuse: 'lane-unavailable', named: INVALID_LANE })
    expect(resolveLane(policy, p.value, 'user:legal')).toEqual({ refuse: 'lane-unavailable', named: 'legal' })
    expect(resolveLane(policy, p.value, 'user:plain')).toEqual({})
    expect(resolveLane(policy, p.value, undefined)).toEqual({})
    const unsealed = testPolicy({ lanes: { hr: { ...lanes.hr, sealed: false } } } as Parameters<typeof testPolicy>[0])
    expect(resolveLane(unsealed, p.value, 'user:hr1')).toEqual({ refuse: 'lane-unavailable', named: 'hr' })
    // without a lane key an invalid entry is still skipped, as before
    const q = validatePrincipals({ 'user:x': { group: 'nope' } })
    expect(q.ok && q.value.has('user:x')).toBe(false)
  })

  it('a document with a sealed lane warns when identity is not require', () => {
    const catalog = mergeRegistry(loadCatalog('ap-northeast-1'), testRegistry('http://127.0.0.1:9/api'))
    const doc = (mode: string) => ({ schemaVersion: 1, version: '1-t', policy: JSON.parse(JSON.stringify(lanePolicy())), identity: { mode } })
    const w = validateConfigDocument(doc('observe'), catalog)
    expect(w.ok && w.warnings?.join()).toMatch(/lane-binding-unenforced/)
    const ok = validateConfigDocument(doc('require'), catalog)
    expect(ok.ok && ok.warnings).toBeFalsy()
  })

  it('failover targets and the beta veto pool of a lane are its own', () => {
    const policy = testPolicy({ pools: { 'anthropic-messages': { defaultTier: 'fast', models: [{ model: HAIKU, failover: [HAIKU_JP] }] } },
      lanes: { hr: { sealed: true, models: { 'anthropic-messages': [{ model: HAIKU }, { model: 'compat/haiku-x' }] } } } } as Parameters<typeof testPolicy>[0])
    expect(failoverTargets(policy, 'anthropic-messages', HAIKU)).toEqual([HAIKU_JP])
    expect(failoverTargets(policy, 'anthropic-messages', HAIKU, 'hr')).toEqual([])
    const pool = laneTiers(policy, 'hr', 'anthropic-messages')
    const d = { action: 'initialize' as const, model: HAIKU, point: 'session-start' as const, reason: 'x', policyVersion: 'v', mode: 'auto' as const, lane: { name: 'hr', sealed: true, source: 'binding' as const } }
    const v = betaVeto(d, ['b1'], { current: SONNET, pool }, { b1: [HAIKU] })
    expect(v.decision).toMatchObject({ model: 'compat/haiku-x', lane: { name: 'hr' } }) // never the current pool model
    expect(betaVeto(d, ['b1'], { pool }, { b1: ['*'] }).decision.model).toBe(HAIKU) // nothing in the lane takes it: kept
  })
})

describe('a bound caller through the router', () => {
  it('every dialect reaches the lane provider only, whatever model alias, tier hint or rule it names', async () => {
    const { compat, bedrock, router } = await setup(() => 'user:hr1')
    const calls: Array<[Dialect, string, Record<string, string>]> = [
      ['anthropic-messages', 'auto', {}], ['anthropic-messages', 'auto:frontier', {}], ['anthropic-messages', 'auto', { 'x-router-hint': 'tier=frontier' }],
      ['openai-chat', 'auto', {}], ['openai-responses', 'auto:fast', {}],
    ]
    for (const [d, model, h] of calls) {
      const r = await post(router, d, body(d, model), h)
      expect(r.status, `${d} ${model}`).toBe(200)
      await r.text()
    }
    expect(bedrock.requests).toHaveLength(0)
    expect(compat.requests.map((r) => (r.json as { model?: string }).model)).toEqual(['haiku-x', 'haiku-x', 'haiku-x', 'luna-x', 'luna-x'])
    const lines = reqs(router)
    expect(lines.every((l) => l.lane === 'hr' && (l.decision as { lane?: unknown }).lane !== undefined && l.provider === 'compat')).toBe(true)
  })

  it('a Codex thread-title side call stays in the lane, whatever body model it names', async () => {
    const { compat, bedrock, router } = await setup(() => 'user:hr1')
    const meta = { 'x-codex-turn-metadata': JSON.stringify({ session_id: 'T', thread_source: 'thread_title', request_kind: 'turn' }) }
    for (const model of ['gpt-6-mini', LUNA]) {
      const r = await post(router, 'openai-responses', body('openai-responses', model, { tools: [], client_metadata: meta }), { session_id: `T-${model}` })
      expect(r.status).toBe(200)
      await r.text()
    }
    expect(bedrock.requests).toHaveLength(0)
    expect(compat.requests).toHaveLength(2)
  })

  it('a pin outside the lane is refused 403 before any upstream call; a pin to a lane model is served', async () => {
    const { compat, bedrock, router } = await setup(() => 'user:hr1')
    const out = await post(router, 'anthropic-messages', body('anthropic-messages', HAIKU))
    expect([out.status, await out.json()]).toEqual([403, { error: 'the model is outside the lane this request is served in', code: 'lane-pin-outside' }])
    const hdr = await post(router, 'anthropic-messages', body('anthropic-messages', 'auto'), { 'x-router-hint': `pin=${SONNET}` })
    expect(hdr.status).toBe(403)
    await hdr.text()
    const ok = await post(router, 'anthropic-messages', body('anthropic-messages', 'compat/haiku-x'))
    expect(ok.status).toBe(200)
    await ok.text()
    expect(bedrock.requests).toHaveLength(0)
    expect(compat.requests).toHaveLength(1)
  })

  it('an upstream 429 is returned, not retried outside the lane; the next call stays in the lane', async () => {
    const { compat, bedrock, router } = await setup(() => 'user:hr1')
    compat.failNext(429)
    const sid = { 'x-claude-code-session-id': 'hr-sess' }
    const r1 = await post(router, 'anthropic-messages', body('anthropic-messages', 'auto'), sid)
    expect(r1.status).toBe(429)
    await r1.text()
    const r2 = await post(router, 'anthropic-messages', body('anthropic-messages', 'auto'), sid)
    expect(r2.status).toBe(200)
    await r2.text()
    expect(bedrock.requests).toHaveLength(0)
    expect(compat.requests).toHaveLength(2)
  })

  it('a binding the policy cannot honour is refused 403 lane-unavailable before the body; nothing goes upstream', async () => {
    for (const who of ['user:bad', 'user:legal']) {
      const { compat, bedrock, router } = await setup(() => who)
      const r = await post(router, 'anthropic-messages', body('anthropic-messages', 'auto'))
      expect([r.status, await r.json()]).toEqual([403, { error: 'your requests are bound to a lane that is not available', code: 'lane-unavailable' }])
      expect(bedrock.requests.length + compat.requests.length).toBe(0)
    }
  })

  it('an unbound caller is routed in the pool as before', async () => {
    const { compat, bedrock, router } = await setup(() => 'user:plain')
    const r = await post(router, 'anthropic-messages', body('anthropic-messages', 'auto'))
    expect(r.status).toBe(200)
    await r.text()
    expect(compat.requests).toHaveLength(0)
    expect(bedrock.requests).toHaveLength(1)
    expect(reqs(router)[0]).not.toHaveProperty('lane')
  })

  it('a dialect the lane has no model for is refused 400 lane-no-model', async () => {
    const policy = testPolicy({ lanes: { hr: { sealed: true, models: { 'anthropic-messages': [{ model: 'compat/haiku-x' }] } } } } as Parameters<typeof testPolicy>[0])
    const { compat, bedrock, router } = await setup(() => 'user:hr1', policy)
    const res = await post(router, 'openai-chat', body('openai-chat', 'auto'))
    expect([res.status, (await res.json() as { code: string }).code]).toEqual([400, 'lane-no-model'])
    expect(bedrock.requests.length + compat.requests.length).toBe(0)
  })
})

describe('P2 through the router: lane aliases, discovery, retirement', () => {
  it('/v1/models lists auto:<lane>; an unbound auto:hr request reaches the lane provider only', async () => {
    const { compat, bedrock, router } = await setup(() => 'user:plain')
    const list = await (await fetch(`${router.url}/v1/models`, { headers: hopHeaders() })).json() as { data: Array<{ id: string }> }
    expect(list.data.map((m) => m.id)).toContain('auto:hr')
    const r = await post(router, 'anthropic-messages', body('anthropic-messages', 'auto:hr'), { 'x-claude-code-session-id': 'p2-1' })
    expect(r.status).toBe(200)
    await r.text()
    expect(bedrock.requests).toHaveLength(0)
    expect(compat.requests).toHaveLength(1)
    const line = reqs(router).find((l) => l.kind === 'model')
    expect(line).toMatchObject({ decision: { lane: { name: 'hr', source: 'alias' } } })
    expect(line).not.toHaveProperty('lane') // not a binding
  })

  it('a session in a sealed lane that was removed is refused 409 lane-retired before any upstream call', async () => {
    const shared = new InMemoryStateStore()
    const one = await setup(() => 'user:plain', lanePolicy(), shared)
    const sid = { 'x-claude-code-session-id': 'p2-2' }
    expect((await post(one.router, 'anthropic-messages', body('anthropic-messages', 'auto:hr'), sid)).status).toBe(200)
    // the next generation drops the lane; the session's state says it was served in sealed lane hr
    const two = await setup(() => 'user:plain', testPolicy(), shared)
    const r = await post(two.router, 'anthropic-messages', body('anthropic-messages', 'auto'), sid)
    expect([r.status, (await r.json() as { code: string }).code]).toEqual([409, 'lane-retired'])
    expect(two.bedrock.requests.length + two.compat.requests.length).toBe(0)
  })
})

describe('P3: admin lane rules in the router', () => {
  const tierRule = { id: 'x-visual', tier: 'frontier' as const, instruction: 'visual work', state: 'act' as const }
  const laneRule = { id: 'x-hr', lane: 'hr', instruction: 'employee matters', state: 'act' as const }
  const base = { model: LUNA, threshold: 0.8, autoRules: 'pack' as const }

  it('the settings fingerprint is unchanged for tier rules and follows the lane of a lane rule', () => {
    const fp = (customRules: Array<typeof tierRule | typeof laneRule>) => settingsFingerprint('p+1', { ...base, customRules })
    const golden = createHash('sha256').update(`p+1|${LUNA}|0.8|pack|${createHash('sha256').update(JSON.stringify([['x-visual', 'frontier', 'visual work', 'act']])).digest('hex').slice(0, 8)}`).digest('hex').slice(0, 8)
    expect(fp([tierRule])).toBe(golden)
    expect(fp([laneRule])).not.toBe(fp([{ ...laneRule, lane: 'legal' }]))
  })

  it('a document refuses an admin rule whose lane the policy does not have', () => {
    const catalog = mergeRegistry(loadCatalog('ap-northeast-1'), testRegistry('http://127.0.0.1:9/api'))
    const doc = (lane: string) => ({ schemaVersion: 1, version: '1-t', policy: JSON.parse(JSON.stringify(lanePolicy())), identity: { mode: 'require' },
      assessor: { mode: 'auto', pack: 'v2.5', model: LUNA, threshold: 0.8, timeoutMs: 5000, autoRules: 'pack', customRules: [{ ...laneRule, lane }] } })
    const packs = [{ name: 'v2.5', packVersion: loadPack(packDirs['v2.5']).id, autoCapable: false }]
    const ctx = { assessor: { catalog, packs, hasAdapter: () => true } }
    const bad = validateConfigDocument(doc('legal'), catalog, ctx as never)
    expect(!bad.ok && bad.issues.join()).toMatch(/assessor\.customRules\[0\]\.lane: lane-unknown/)
    const ok = validateConfigDocument(doc('hr'), catalog, ctx as never)
    expect(ok.ok ? [] : ok.issues).toEqual([])
  })

  it('the assessor log carries the lane fields (codes only)', () => {
    const decision = { action: 'initialize' as const, model: 'compat/haiku-x', point: 'session-start' as const, reason: 'x', policyVersion: 'v', mode: 'auto' as const,
      assessment: { assessorId: 'a#f', status: 'ok' as const, latencyMs: 1, applied: true, lane: 'hr' }, lane: { name: 'hr', sealed: true, source: 'assessor' as const } }
    const log = assessorLog(decision, { lane: 'hr', laneRule: 'x-hr', shadowLane: 'legal' }, { mode: 'auto', autoRules: 'pack', rulesVersion: '0123456789ab' })
    expect(log).toMatchObject({ applied: true, lane: 'hr', laneRule: 'x-hr', shadowLane: 'legal' })
  })
})

describe('router features (R1)', () => {
  it('every config line reports the lanes feature, so the console can refuse bindings on older images', async () => {
    const { router } = await setup(() => undefined)
    const t = Date.now()
    while (!router.logs.some((l) => l.kind === 'config') && Date.now() - t < 2000) await new Promise((ok) => setTimeout(ok, 10))
    const configLines = router.logs.filter((l) => l.kind === 'config')
    expect(configLines.length).toBeGreaterThan(0)
    expect(configLines.every((l) => Array.isArray(l.features) && (l.features as string[]).includes('lanes'))).toBe(true)
  })
})

describe('identity below require with bindings (R6)', () => {
  it('config and principals lines warn lane-binding-unenforced', async () => {
    const { router } = await setup(() => undefined)
    const t = Date.now()
    while (!router.logs.some((l) => l.source === 'principals') && Date.now() - t < 2000) await new Promise((ok) => setTimeout(ok, 10))
    const p = router.logs.find((l) => l.kind === 'config' && l.source === 'principals')
    expect(p?.issues).toEqual(expect.arrayContaining(['lane-binding-unenforced:off']))
  })
})
