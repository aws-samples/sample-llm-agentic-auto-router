// The Mantle Bedrock service in the router (task 12-20 multi-account-mantle, PR 2): a catalog model with service
// `mantle` goes to bedrock-mantle on its path prefix, signed with the bedrock-mantle signer; runtime models are
// unchanged; profile rotation never crosses services; ROUTER_MANTLE_URL only admits bedrock-mantle or loopback.
import { afterEach, describe, expect, it } from 'vitest'
import { validatePolicy } from '@auto-router/core'
import { costOf, createStreamUsageAccumulator, findModel, loadCatalog, normalizeUsage, parseSse, type Dialect, type ModelPrice, type PriceCatalog } from '@auto-router/pricing'
import { ConfigError, hasAssessorAdapter, loadConfig } from './config.ts'
import { rotationTarget } from './failover.ts'
import { COMPAT_USAGE, compatReply, hopHeaders, LUNA, startFakeBedrock, startFakeMantle, startRouter, waitForLogs } from './test-helpers.ts'

const REGION = 'ap-northeast-1'
const ASTRA = 'openai.gpt-6-astra'
const OSS = 'openai.gpt-oss-120b'
const HAIKU_M = 'anthropic.claude-haiku-4-5'
const cleanups: Array<() => Promise<void>> = []
afterEach(async () => { while (cleanups.length) await cleanups.pop()!() })

/** The region's bundled catalog plus three Mantle models cloned from runtime entries. */
function mantleCatalog(): PriceCatalog {
  const c = structuredClone(loadCatalog(REGION)) as PriceCatalog
  const clone = (from: string, id: string, pathPrefix: '/v1' | '/openai/v1'): ModelPrice =>
    ({ ...structuredClone(findModel(c, from)!), modelId: id, endpointScope: 'in-region', service: 'mantle', pathPrefix })
  c.version = `${c.version}+mantle`
  c.models.push(clone('global.openai.gpt-6-astra', ASTRA, '/v1'), clone(LUNA, OSS, '/openai/v1'), clone('global.anthropic.claude-haiku-5-5', HAIKU_M, '/v1'))
  return c
}

function mantlePolicy() {
  const openai = { defaultTier: 'standard' as const, models: [
    { model: ASTRA, tier: 'frontier' as const },
    { model: 'global.openai.gpt-6.1-sol', tier: 'standard' as const },
    { model: LUNA, tier: 'fast' as const },
    { model: OSS, tier: 'fast' as const },
  ] }
  return validatePolicy({
    schemaVersion: 1, version: 'mantle-test-v1', mode: 'auto',
    pools: {
      'anthropic-messages': { defaultTier: 'standard', models: [{ model: 'global.anthropic.claude-sonnet-5-5' }, { model: HAIKU_M }] },
      'openai-chat': openai, 'openai-responses': openai,
    },
  })
}

async function setup() {
  const runtime = await startFakeBedrock((r) => compatReply(r.path.includes('/anthropic/') ? 'anthropic-messages' : r.path.endsWith('/responses') ? 'openai-responses' : 'openai-chat', r.json))
  const mantle = await startFakeMantle({ [ASTRA]: '/v1', [OSS]: '/openai/v1' })
  const catalog = mantleCatalog()
  const router = await startRouter(runtime.url, { catalog, policy: mantlePolicy(), mantle: mantle.url })
  cleanups.push(runtime.close, mantle.close, router.close)
  return { runtime, mantle, router, catalog }
}

const post = (url: string, path: string, body: string, headers: Record<string, string> = {}) =>
  fetch(url + path, { method: 'POST', body, headers: { 'content-type': 'application/json', ...hopHeaders(), ...headers } })
const PATHS: Record<Dialect, string> = { 'anthropic-messages': '/v1/messages', 'openai-chat': '/v1/chat/completions', 'openai-responses': '/v1/responses' }
function body(dialect: Dialect, model: string): string {
  if (dialect === 'anthropic-messages') return JSON.stringify({ max_tokens: 16, model, messages: [{ role: 'user', content: 'hi' }] })
  if (dialect === 'openai-chat') return JSON.stringify({ model, messages: [{ role: 'user', content: 'hi' }] })
  return JSON.stringify({ model, input: 'hi', store: false })
}

describe('Mantle models in the router', () => {
  it.each([
    ['openai-chat', ASTRA, '/v1/chat/completions'],
    ['openai-responses', ASTRA, '/v1/responses'],
    ['openai-chat', OSS, '/openai/v1/chat/completions'],
    ['anthropic-messages', HAIKU_M, '/anthropic/v1/messages'],
  ] as Array<[Dialect, string, string]>)('%s pin %s: bedrock-mantle %s, Mantle signer, the Mantle id upstream; priced from the catalog', async (dialect, model, path) => {
    const { runtime, mantle, router, catalog } = await setup()
    const res = await post(router.url, PATHS[dialect], body(dialect, model), { 'x-session-id': `s-${dialect}-${model}` })
    const text = await res.text()
    expect(res.status, text).toBe(200)
    expect(runtime.requests).toHaveLength(0)
    expect(mantle.requests).toHaveLength(1)
    const up = mantle.requests[0]!
    expect(up.path).toBe(path)
    expect(up.json.model).toBe(model)
    expect(up.headers.authorization).toBe('AWS4-HMAC-SHA256 FAKE-SIG bedrock-mantle')
    await waitForLogs(router, 1)
    const log = router.logs[0]!
    expect(log).toMatchObject({ status: 200, servedModel: model, provider: 'bedrock', bedrockService: 'mantle' })
    const usage = normalizeUsage(dialect, JSON.parse(text))
    expect(usage.promptTokens).toBe(COMPAT_USAGE.prompt)
    expect((log.costUsd as { total: number }).total).toBeCloseTo(costOf(usage, findModel(catalog, model)!).total, 12)
  })

  it('auto:frontier routes to the Mantle model of the pool; a runtime model still goes to bedrock-runtime with its own signer', async () => {
    const { runtime, mantle, router } = await setup()
    expect((await post(router.url, PATHS['openai-chat'], body('openai-chat', 'auto:frontier'), { 'x-session-id': 'a' })).status).toBe(200)
    expect(mantle.requests.map((r) => r.json.model)).toEqual([ASTRA])
    expect((await post(router.url, PATHS['openai-chat'], body('openai-chat', 'auto:standard'), { 'x-session-id': 'b' })).status).toBe(200)
    expect(runtime.requests.map((r) => [r.path, r.json.model, r.headers.authorization])).toEqual([
      ['/openai/v1/chat/completions', 'global.openai.gpt-6.1-sol', 'AWS4-HMAC-SHA256 FAKE-SIG']])
    await waitForLogs(router, 2)
    expect(router.logs[1]!.bedrockService).toBeUndefined()
  })

  it('a Mantle 429 is relayed: there is no profile to rotate to and never a runtime one', async () => {
    const { runtime, mantle, router } = await setup()
    mantle.failNext(429)
    const res = await post(router.url, PATHS['openai-chat'], body('openai-chat', ASTRA), { 'x-session-id': 'c' })
    expect(res.status).toBe(429)
    expect(runtime.requests).toHaveLength(0)
    await waitForLogs(router, 1)
    expect(router.logs[0]!.failover).toBeUndefined()
  })
})

describe('Mantle streams and profile rotation (review S6)', () => {
  it.each(['openai-chat', 'openai-responses', 'anthropic-messages'] as Dialect[])('%s stream from bedrock-mantle: relayed as SSE, usage read from the stream and priced', async (dialect) => {
    const { mantle, router, catalog } = await setup()
    const model = dialect === 'anthropic-messages' ? HAIKU_M : ASTRA
    const b = JSON.parse(body(dialect, model)) as Record<string, unknown>
    const res = await post(router.url, PATHS[dialect], JSON.stringify({ ...b, stream: true, ...(dialect === 'openai-chat' ? { stream_options: { include_usage: true } } : {}) }), { 'x-session-id': `st-${dialect}` })
    expect(res.headers.get('content-type')).toContain('text/event-stream')
    const text = await res.text()
    expect(res.status).toBe(200)
    expect(mantle.requests[0]?.json.stream).toBe(true)
    const acc = createStreamUsageAccumulator(dialect)
    for (const e of parseSse(text)) acc.push(e)
    await waitForLogs(router, 1)
    const log = router.logs[0]!
    expect(log).toMatchObject({ status: 200, stream: true, bedrockService: 'mantle', usage: { promptTokens: COMPAT_USAGE.prompt } })
    expect((log.costUsd as { total: number }).total).toBeCloseTo(costOf(acc.result()!, findModel(catalog, model)!).total, 12)
  })

  it('a runtime model never rotates to a Mantle model, even if a failover list named one', () => {
    const c = mantleCatalog()
    const entry = (id: string) => findModel(c, id)
    const universe = new Set(['global.openai.gpt-6-astra', ASTRA, 'jp.openai.gpt-6-astra'])
    expect(rotationTarget([ASTRA, 'jp.openai.gpt-6-astra'], 'global.openai.gpt-6-astra', universe, entry)).toBe('jp.openai.gpt-6-astra')
    expect(rotationTarget([ASTRA], 'global.openai.gpt-6-astra', universe, entry)).toBeUndefined()
    expect(rotationTarget(['global.openai.gpt-6-astra'], ASTRA, universe, entry)).toBeUndefined()
  })
})

describe('the assessor', () => {
  it('has no adapter for a Mantle model (it calls bedrock-runtime only)', () => {
    const c = mantleCatalog()
    expect(hasAssessorAdapter(findModel(c, LUNA)!)).toBe(true)
    expect(hasAssessorAdapter(findModel(c, OSS)!)).toBe(false)
  })
})

describe('ROUTER_MANTLE_URL', () => {
  const env = (extra: Record<string, string>) => ({ ROUTER_REGION: 'us-west-2', ROUTER_POLICY_JSON: JSON.stringify({ ...mantleFreePolicy() }), ...extra })
  const mantleFreePolicy = () => ({ schemaVersion: 1, version: 'v', mode: 'observe',
    pools: { 'anthropic-messages': { defaultTier: 'standard', models: [{ model: 'global.anthropic.claude-sonnet-5-5' }] } },
    observeDefaults: { 'anthropic-messages': 'global.anthropic.claude-sonnet-5-5' } })
  const issues = (extra: Record<string, string>): string[] => { try { loadConfig(env(extra)); return [] } catch (e) { return e instanceof ConfigError ? e.issues : [String(e)] } }

  it('defaults to the Region endpoint; admits bedrock-mantle hosts and loopback only', () => {
    expect(loadConfig(env({})).mantleUpstream?.href).toBe('https://bedrock-mantle.us-west-2.api.aws/')
    expect(loadConfig(env({ ROUTER_MANTLE_URL: 'http://127.0.0.1:9' })).mantleUpstream?.href).toBe('http://127.0.0.1:9/')
    expect(loadConfig(env({ ROUTER_MANTLE_URL: 'https://bedrock-mantle-fips.us-west-2.api.aws' })).mantleUpstream?.host).toBe('bedrock-mantle-fips.us-west-2.api.aws')
    for (const bad of ['https://evil.example', 'http://bedrock-mantle.us-west-2.api.aws', 'https://bedrock-mantle.us-west-2.api.aws.evil.io', 'nope',
      'https://bedrock-mantle.us-east-1.api.aws']) { // another Region than ROUTER_REGION (review N4)
      expect(issues({ ROUTER_MANTLE_URL: bad }).some((i) => i.startsWith('ROUTER_MANTLE_URL')), bad).toBe(true)
    }
  })
})
