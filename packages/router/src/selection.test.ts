// Account selection (task 12-20 multi-account-mantle, PR 4): the weighted, sticky assignment, failure classification,
// cooldowns, the in-request retry order, chain locks and the Mantle output-TPM cutoff, against a fake multi-Account
// bedrock-runtime and bedrock-mantle on 127.0.0.1 (every Account's signer marks its requests).
import { afterEach, describe, expect, it } from 'vitest'
import { InMemoryStateStore, validatePolicy } from '@auto-router/core'
import { findModel, loadCatalog, type AccountBoundary, type ModelPrice, type PriceCatalog } from '@auto-router/pricing'
import type { AccountSigners } from './accounts.ts'
import { createRuntime, type RuntimeRef } from './runtime.ts'
import { ALERT_EVERY_MS, chooseAccount, classifyFailure, COOLDOWN, Cooldowns, isOutputCutoff, redactIds } from './selection.ts'
import { bakedDocument } from './settings.ts'
import { bodyErrorCode, finishOf, mayFinish } from './stream.ts'
import { compatReply, hopHeaders, HAIKU, HAIKU_JP, startFakeBedrock, startFakeMantle, startRouter, testPolicy, waitForRequests, type Recorded, type Reply } from './test-helpers.ts'

const REGION = 'ap-northeast-1'
const HOME = '111111111111'
const B = '222222222222'
const C = '333333333333'
const EAST = 'us-east-1'
const SOL = 'global.openai.gpt-6.1-sol'
const ASTRA3 = 'openai.gpt-6.3-astra'
const BOUNDARY: AccountBoundary = { accountIds: [B, C], orgIds: [], rolePrefix: 'llmar-bedrock-', regions: [EAST] }
const ACTX = { boundary: BOUNDARY, homeAccountId: HOME, deployRegion: REGION }
const cleanups: Array<() => Promise<void>> = []
afterEach(async () => { while (cleanups.length) await cleanups.pop()!() })

const acct = (code: string, id: string, weight: number, models: string[], region = REGION) => ({ code, accountId: id, region,
  roleArn: `arn:aws:iam::${id}:role/llmar-bedrock-invoke`, externalId: `ext-SECRET-${code}`, enabled: true, weight, models })
const catalogWithEast = (): PriceCatalog => {
  const c = structuredClone(loadCatalog(REGION)) as PriceCatalog
  c.version = `${c.version}+east`
  c.models.push({ ...structuredClone(findModel(c, 'global.openai.gpt-6-astra') as ModelPrice), modelId: ASTRA3, endpointScope: 'in-region', service: 'mantle', pathPrefix: '/openai/v1', regions: [EAST] })
  return c
}
const policy = () => testPolicy({ pools: {
  ...testPolicy().pools,
  'openai-chat': { defaultTier: 'standard', models: [{ model: ASTRA3, tier: 'frontier' }, { model: SOL, tier: 'standard' }] },
  'openai-responses': { defaultTier: 'standard', models: [{ model: ASTRA3, tier: 'frontier' }, { model: SOL, tier: 'standard' }] },
} } as Parameters<typeof testPolicy>[0])

/** The Account a fake upstream request came from (the Home account's signer is the helpers' fakeSigner). */
const accountOf = (r: Recorded): string => {
  const a = String(r.headers.authorization ?? '')
  return a.startsWith('FAKE ') ? a.split(' ')[1]! : 'home'
}
const throttled = (): Reply => ({ status: 400, headers: { 'x-amzn-errortype': 'ServiceQuotaExceededException:http://internal.amazon.com/coral/com.amazon.bedrock/' },
  chunks: ['{"message":"Too many tokens per day, SECRET-TEXT"}'] })
const throttle429 = (): Reply => ({ status: 429, headers: { 'x-amzn-errortype': 'ThrottlingException:http://internal.amazon.com/coral/com.amazon.bedrock/' },
  chunks: ['{"message":"Too many requests, please wait before trying again."}'] })
const denied = (): Reply => ({ status: 403, headers: { 'x-amzn-errortype': 'AccessDeniedException:http://internal.amazon.com/coral/com.amazon.coral.service/' },
  chunks: ['{"message":"not authorized SECRET-TEXT"}'] })

interface Setup { accounts: unknown; reply?: (account: string, r: Recorded) => Reply | undefined; mantleReply?: (account: string, r: Recorded) => Reply | undefined
  store?: InMemoryStateStore; random?: () => number; cooldowns?: Cooldowns; now?: () => number }
async function setup(o: Setup) {
  const runtime = await startFakeBedrock((r) => o.reply?.(accountOf(r), r) ?? compatReply(r.path.endsWith('/invoke') ? 'anthropic-messages' : r.path.endsWith('/responses') ? 'openai-responses' : 'openai-chat', r.json))
  const east = await startFakeMantle({ [ASTRA3]: '/openai/v1' }, (r) => o.mantleReply?.(accountOf(r), r))
  const accountSigners: AccountSigners = { signerFor: (choice, service) => ({ async sign({ headers }) { return { ...headers, authorization: `FAKE ${choice.code} ${service}` } } }) }
  let rt: RuntimeRef | undefined
  const store = o.store ?? new InMemoryStateStore()
  const router = await startRouter(runtime.url, { catalog: catalogWithEast(), policy: policy(), store,
    deps: { accountSigners, mantleUpstreamFor: () => east.url, ...(o.random ? { random: o.random } : {}), ...(o.cooldowns ? { cooldowns: o.cooldowns } : {}), ...(o.now ? { now: o.now } : {}) },
    runtime: ({ catalog, store: s, sink, policy: p }) => { rt = createRuntime(bakedDocument(p), { catalog, store: s, sink, buildAssessor: () => ({ ok: true }), accounts: ACTX }); return rt } })
  cleanups.push(runtime.close, east.close, router.close)
  const applied = rt!.applyDocument({ schemaVersion: 1, version: '2-20261220T000000Z', policy: policy(), access: { groups: {} }, accounts: o.accounts })
  expect(applied.outcome, JSON.stringify(applied)).toBe('applied')
  return { runtime, east, router, store }
}
const chat = (url: string, model: string, session: string, extra: Record<string, unknown> = {}) => fetch(`${url}/v1/chat/completions`, { method: 'POST',
  headers: { 'content-type': 'application/json', ...hopHeaders(), 'x-session-id': session }, body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hi' }], ...extra }) })
const messages = (url: string, model: string, session: string) => fetch(`${url}/v1/messages`, { method: 'POST',
  headers: { 'content-type': 'application/json', ...hopHeaders(), 'x-session-id': session, 'anthropic-version': '2023-06-01' },
  body: JSON.stringify({ model, max_tokens: 64, messages: [{ role: 'user', content: 'hi' }] }) })
const responses = (url: string, session: string, previous?: string) => fetch(`${url}/v1/responses`, { method: 'POST',
  headers: { 'content-type': 'application/json', ...hopHeaders(), 'x-session-id': session },
  body: JSON.stringify({ model: SOL, input: 'hi', ...(previous ? { previous_response_id: previous } : {}) }) })
/** The one lineage state of a test's store (its resp: aliases left out). */
const stateIn = (store: InMemoryStateStore) => [...(store as unknown as { map: Map<string, import('@auto-router/core').SessionState> }).map.values()].filter((x) => !x.key.lineage.startsWith('resp:'))[0]
const noIds = (router: { lines: string[] }) => expect(router.lines.join('\n').match(/.{0,80}((?<![\d.])(111111111111|222222222222|333333333333)(?!\d)|ext-SECRET|llmar-bedrock-invoke|SECRET-TEXT|arn:aws).{0,40}/)?.[0]).toBeUndefined()

describe('failure classification', () => {
  it('header first, then the body code, then the status', () => {
    expect(classifyFailure(400, 'ThrottlingException:http://internal.amazon.com/coral/com.amazon.bedrock/')).toBe('capacity')
    expect(classifyFailure(400, 'ServiceQuotaExceededException')).toBe('capacity')
    expect(classifyFailure(503, 'ServiceUnavailableException')).toBe('capacity')
    expect(classifyFailure(429, 'ModelNotReadyException')).toBe('capacity')
    expect(classifyFailure(403, 'AccessDeniedException:http://internal.amazon.com/coral/com.amazon.coral.service/')).toBe('access')
    expect(classifyFailure(404, 'ResourceNotFoundException')).toBe('access')
    // A not-found on a request that names another resource (a previous_response_id) is the client's, never access.
    expect(classifyFailure(404, 'ResourceNotFoundException', undefined, { namesResource: true })).toBeUndefined()
    expect(classifyFailure(404, undefined, 'not_found_error', { namesResource: true })).toBeUndefined()
    // The header wins over the status: a 400 validation error is not a capacity failure.
    expect(classifyFailure(400, 'ValidationException')).toBeUndefined()
    expect(classifyFailure(429, 'ValidationException')).toBe('capacity')
    // Body codes (Anthropic error.type, OpenAI error.code).
    expect(classifyFailure(429, undefined, 'rate_limit_error')).toBe('capacity')
    expect(classifyFailure(529, undefined, 'overloaded_error')).toBe('capacity')
    expect(classifyFailure(429, undefined, 'rate_limit_exceeded')).toBe('capacity')
    expect(classifyFailure(403, undefined, 'permission_error')).toBe('access')
    expect(classifyFailure(400, undefined, 'invalid_request_error')).toBeUndefined()
    expect(classifyFailure(500)).toBeUndefined()
    expect(classifyFailure(502)).toBeUndefined()
  })
})

describe('cooldowns', () => {
  it('capacity 30-60 s per (Account, model); access 10 min with an alert line', () => {
    let t = 1_000_000
    const alerts: Array<Record<string, unknown>> = []
    const cd = new Cooldowns(() => t, () => 0.5, (l) => alerts.push(l))
    cd.cool('b', SOL, 'capacity', 'ThrottlingException')
    expect(cd.endsAt('b', SOL)).toBe(t + 45_000)
    expect(cd.active('b', HAIKU)).toBe(false)
    expect(cd.active('c', SOL)).toBe(false)
    expect(alerts).toEqual([])
    t += 45_000
    expect(cd.active('b', SOL)).toBe(false)
    cd.cool('c', SOL, 'access', 'AccessDeniedException')
    expect(alerts).toEqual([{ kind: 'account-access', account: 'c', model: SOL, reason: 'AccessDeniedException', cooldownMs: COOLDOWN.accessMs }])
    // A shorter cooldown never cuts a longer one short.
    cd.cool('c', SOL, 'capacity', 'ThrottlingException')
    expect(cd.endsAt('c', SOL)).toBe(t + COOLDOWN.accessMs)
  })
})

describe('the weighted, sticky choice', () => {
  const sol = findModel(loadCatalog(REGION), SOL)
  const section = { homeWeight: 1, accounts: [acct('b', B, 1, [SOL]), acct('c', C, 2, [SOL])] }
  const base = { model: SOL, entry: sol, section, deployRegion: REGION }
  it('draws by weight; keeps the assignment; re-draws at a cold break point or while it cools; a chain keeps it', () => {
    const cd = new Cooldowns(() => 0)
    expect(chooseAccount({ ...base, cooldowns: cd, random: () => 0.1 })).toMatchObject({ choice: { code: 'home' }, how: 'drawn' })
    expect(chooseAccount({ ...base, cooldowns: cd, random: () => 0.3 })).toMatchObject({ choice: { code: 'b' }, how: 'drawn' })
    expect(chooseAccount({ ...base, cooldowns: cd, random: () => 0.9 })).toMatchObject({ choice: { code: 'c' }, how: 'drawn' })
    expect(chooseAccount({ ...base, assigned: 'b', cooldowns: cd, random: () => 0.9 })).toMatchObject({ choice: { code: 'b' }, how: 'kept' })
    expect(chooseAccount({ ...base, assigned: 'b', point: 'compaction', cooldowns: cd, random: () => 0.9 })).toMatchObject({ choice: { code: 'c' }, how: 'drawn' })
    expect(chooseAccount({ ...base, assigned: 'b', point: 'idle-expired', cooldowns: cd, random: () => 0.9 })?.how).toBe('drawn')
    expect(chooseAccount({ ...base, assigned: 'b', point: 'prefix-reset', cooldowns: cd, random: () => 0.9 })?.how).toBe('drawn')
    expect(chooseAccount({ ...base, assigned: 'b', point: 'tier-change', cooldowns: cd, random: () => 0.9 })?.how).toBe('kept')
    cd.cool('b', SOL, 'capacity', 'x')
    expect(chooseAccount({ ...base, assigned: 'b', cooldowns: cd, random: () => 0.5 })).toMatchObject({ choice: { code: 'c' }, how: 'drawn' })
    expect(chooseAccount({ ...base, assigned: 'b', chainLocked: true, cooldowns: cd, random: () => 0.9 })).toMatchObject({ choice: { code: 'b' }, how: 'kept' })
  })
  it('a weight-0 Account serves only as a fallback; with every Account cooling, the one free soonest', () => {
    let t = 0
    const cd = new Cooldowns(() => t, () => 0)
    const s = { homeWeight: 0, accounts: [acct('b', B, 0, [SOL]), acct('c', C, 1, [SOL])] }
    expect(chooseAccount({ ...base, section: s, assigned: 'b', cooldowns: cd, random: () => 0 })).toMatchObject({ choice: { code: 'c' }, how: 'drawn' })
    cd.cool('c', SOL, 'capacity', 'x') // until 30 s
    expect(chooseAccount({ ...base, section: s, cooldowns: cd, random: () => 0 })).toMatchObject({ choice: { code: 'home', fallback: true }, how: 'fallback' })
    t = 1; cd.cool('home', SOL, 'access', 'x') // until 600 s
    expect(chooseAccount({ ...base, section: s, cooldowns: cd, random: () => 0 })).toMatchObject({ choice: { code: 'b', fallback: true }, how: 'fallback' })
    cd.cool('b', SOL, 'capacity', 'x') // until 30 s + 1
    expect(chooseAccount({ ...base, section: s, cooldowns: cd, random: () => 0 })).toMatchObject({ choice: { code: 'c' }, how: 'cooling' })
    expect(chooseAccount({ ...base, section: s, exclude: new Set(['home', 'b', 'c']), cooldowns: cd, random: () => 0 })).toBeUndefined()
  })
})

describe('Mantle output-TPM cutoff', () => {
  it('a cutoff needs usage, a truncating finish, and output below the client limit and the model max (review S8)', () => {
    expect(isOutputCutoff('length', 100, 4096)).toBe(true)
    expect(isOutputCutoff('length', 100, 4096, 128_000)).toBe(true)
    expect(isOutputCutoff('length', 100, undefined, 128_000)).toBe(true)
    expect(isOutputCutoff('length', 100, undefined)).toBe(false) // neither limit known: the model's own max, maybe
    expect(isOutputCutoff('length', undefined, 4096)).toBe(false) // no usage: never a cutoff
    expect(isOutputCutoff('length', 4096, 4096)).toBe(false)
    expect(isOutputCutoff('length', 100, 4096, 100)).toBe(false)
    expect(isOutputCutoff('max_output_tokens', 4096, 4096)).toBe(false)
    expect(isOutputCutoff('stop', 100, 4096)).toBe(false)
    expect(isOutputCutoff(undefined, 100, 4096)).toBe(false)
  })
  it('finish reasons of the three dialects', () => {
    expect(finishOf('openai-chat', { choices: [{ finish_reason: 'length' }] })).toBe('length')
    expect(finishOf('openai-responses', { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } })).toBe('max_output_tokens')
    expect(finishOf('openai-responses', { type: 'response.incomplete', response: { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } } })).toBe('max_output_tokens')
    expect(finishOf('anthropic-messages', { stop_reason: 'max_tokens' })).toBe('max_tokens')
    expect(finishOf('anthropic-messages', { type: 'message_delta', delta: { stop_reason: 'max_tokens' } })).toBe('max_tokens')
  })
})

describe('Accounts in the router (fake multi-Account Bedrock)', () => {
  it('weights spread new lineages; a lineage stays on its Account across tasks that share the state store', async () => {
    const store = new InMemoryStateStore()
    const accounts = { homeWeight: 1, accounts: [acct('b', B, 1, [SOL]), acct('c', C, 1, [SOL])] }
    // Task 1 draws c (random 0.9 of weights 1/1/1); task 2 would draw home (random 0) for a new lineage.
    const t1 = await setup({ accounts, store, random: () => 0.9 })
    const t2 = await setup({ accounts, store, random: () => 0 })
    expect((await chat(t1.router.url, SOL, 'lin-1')).status).toBe(200)
    await waitForRequests(t1.router, 1)
    expect((await chat(t2.router.url, SOL, 'lin-1')).status).toBe(200)
    expect((await chat(t2.router.url, SOL, 'lin-2')).status).toBe(200)
    const reqs = await waitForRequests(t2.router, 2)
    expect(t1.runtime.requests.map(accountOf)).toEqual(['c'])
    expect(t2.runtime.requests.map(accountOf)).toEqual(['c', 'home'])
    expect(reqs.map((l) => l.account)).toEqual(['c', 'home'])
    noIds(t1.router); noIds(t2.router)
  })

  it('a capacity failure retries on another Account before the first byte, cools (Account, model), and the lineage moves (priced cold)', async () => {
    const { runtime, router } = await setup({ accounts: { homeWeight: 0, accounts: [acct('b', B, 1, [SOL]), acct('c', C, 1, [SOL])] },
      random: () => 0, reply: (a) => (a === 'b' ? throttled() : undefined) })
    expect((await chat(router.url, SOL, 'lin-3')).status).toBe(200)
    const [first] = await waitForRequests(router, 1)
    expect(runtime.requests.map(accountOf)).toEqual(['b', 'c'])
    expect(first).toMatchObject({ status: 200, account: 'c', accountRetries: [{ from: 'b', to: 'c', status: 400, code: 'ServiceQuotaExceededException' }] })
    // EMF: an Account dimension (its code) with the retry counted.
    const emfDoc = router.lines.map((l) => JSON.parse(l) as Record<string, any>).find((d) => d._aws && d.Account === 'c')
    expect(emfDoc).toMatchObject({ Account: 'c', AccountRetries: 1, Requests: 1 })
    expect(emfDoc!._aws.CloudWatchMetrics.some((m: { Dimensions: string[][] }) => JSON.stringify(m.Dimensions) === JSON.stringify([['Account'], ['Account', 'ServedModel']]))).toBe(true)
    // The lineage now sits on c; a new lineage skips b while it cools (random 0 would draw b).
    expect((await chat(router.url, SOL, 'lin-3')).status).toBe(200)
    expect((await chat(router.url, SOL, 'lin-4')).status).toBe(200)
    const reqs = await waitForRequests(router, 3)
    expect(runtime.requests.map(accountOf)).toEqual(['b', 'c', 'c', 'c'])
    expect(reqs.slice(1).map((l) => [l.account, l.accountRetries])).toEqual([['c', undefined], ['c', undefined]])
    noIds(router)
  })

  it('retry order: another Account on the same profile first, then another profile in the same Account; at most 2 retries', async () => {
    // b and Home list Haiku and its failover profile; every first attempt is throttled.
    const { runtime, router } = await setup({ accounts: { homeWeight: 0, accounts: [acct('b', B, 1, [HAIKU, HAIKU_JP])] }, random: () => 0,
      reply: (_a, r) => (r.json.model === HAIKU ? throttle429() : undefined) })
    const res = await messages(router.url, HAIKU, 'lin-5')
    const txt = await res.text()
    expect(res.status, txt).toBe(200)
    const [log] = await waitForRequests(router, 1)
    expect(runtime.requests.map((r) => [accountOf(r), r.json.model === HAIKU_JP ? 'jp' : 'global'])).toEqual([['b', 'global'], ['home', 'global'], ['home', 'jp']])
    expect(log).toMatchObject({ status: 200, account: 'home', servedModel: HAIKU_JP, failover: { from: HAIKU, to: HAIKU_JP },
      accountRetries: [{ from: 'b', to: 'home', status: 429 }] })
  })

  it('the 429 passes through when every Account is throttled; core is told another Account serves it next time', async () => {
    const { runtime, router } = await setup({ accounts: { homeWeight: 1, accounts: [acct('b', B, 1, [SOL])] }, random: () => 0,
      reply: () => ({ status: 429, headers: { 'x-amzn-errortype': 'ThrottlingException:http://internal.amazon.com/coral/com.amazon.bedrock/' }, chunks: ['{"message":"slow down"}'] }) })
    const res = await chat(router.url, SOL, 'lin-6')
    expect(res.status).toBe(429)
    expect(await res.text()).toBe('{"message":"slow down"}')
    const [log] = await waitForRequests(router, 1)
    expect(runtime.requests.map(accountOf)).toEqual(['home', 'b'])
    expect(log).toMatchObject({ status: 429, account: 'b', upstreamError: 'ThrottlingException', accountRetries: [{ from: 'home', to: 'b', status: 429 }] })
  })

  it('an access failure cools for 10 min with an alert line (codes only) and moves to another Account', async () => {
    const { runtime, router } = await setup({ accounts: { homeWeight: 0, accounts: [acct('b', B, 1, [SOL]), acct('c', C, 1, [SOL])] }, random: () => 0,
      reply: (a) => (a === 'b' ? denied() : undefined) })
    expect((await chat(router.url, SOL, 'lin-7')).status).toBe(200)
    await waitForRequests(router, 1)
    expect(runtime.requests.map(accountOf)).toEqual(['b', 'c'])
    expect(router.logs.find((l) => l.kind === 'account-access')).toMatchObject({ account: 'b', model: SOL, reason: 'AccessDeniedException', cooldownMs: 600_000 })
    noIds(router)
  })

  it('a previous_response_id chain stays on its Account: no Account retry, no re-draw', async () => {
    let fail = false
    const { runtime, router } = await setup({ accounts: { homeWeight: 1, accounts: [acct('b', B, 1, [SOL])] }, random: () => 0.9,
      reply: (a) => (fail && a === 'b' ? throttled() : undefined) })
    expect((await responses(router.url, 'lin-8')).status).toBe(200)
    await waitForRequests(router, 1)
    fail = true
    const res = await responses(router.url, 'lin-8', 'resp_fake')
    expect(res.status).toBe(400)
    const reqs = await waitForRequests(router, 2)
    expect(runtime.requests.map(accountOf)).toEqual(['b', 'b'])
    expect(reqs[1]).toMatchObject({ account: 'b', upstreamError: 'ServiceQuotaExceededException' })
    expect(reqs[1]!.accountRetries).toBeUndefined()
  })

  it('a Mantle 200 cut off by output TPM is relayed unchanged and cools (Account, model), streamed or not', async () => {
    const cut = (r: Recorded): Reply => {
      const body = { id: 'chatcmpl-cut', object: 'chat.completion', created: 1, model: ASTRA3,
        choices: [{ index: 0, message: { role: 'assistant', content: 'partial' }, finish_reason: 'length' }], usage: { prompt_tokens: 10, completion_tokens: 7, total_tokens: 17 } }
      if (r.json.stream !== true) return { chunks: [JSON.stringify(body)] }
      const chunk = (choices: unknown[], extra = {}) => `data: ${JSON.stringify({ id: 'chatcmpl-cut', object: 'chat.completion.chunk', created: 1, model: ASTRA3, choices, ...extra })}\n\n`
      return { contentType: 'text/event-stream', chunks: [chunk([{ index: 0, delta: { content: 'partial' }, finish_reason: null }]),
        chunk([{ index: 0, delta: {}, finish_reason: 'length' }]), chunk([], { usage: { prompt_tokens: 10, completion_tokens: 7, total_tokens: 17 } }), 'data: [DONE]\n\n'] }
    }
    const { east, router } = await setup({ accounts: { accounts: [acct('b', B, 1, [ASTRA3], EAST), acct('c', C, 1, [ASTRA3], EAST)] }, random: () => 0,
      mantleReply: (a, r) => (a === 'b' ? cut(r) : undefined) })
    const res = await chat(router.url, ASTRA3, 'lin-9', { max_tokens: 4096 })
    expect(res.status).toBe(200)
    expect(((await res.json()) as { choices: Array<{ finish_reason: string }> }).choices[0]!.finish_reason).toBe('length')
    const [first] = await waitForRequests(router, 1)
    expect(first).toMatchObject({ status: 200, account: 'b', outputCutoff: true })
    // b is cooling for Astra: the lineage moves to c on its next request.
    expect((await chat(router.url, ASTRA3, 'lin-9', { max_tokens: 4096, stream: true })).status).toBe(200)
    await waitForRequests(router, 2)
    expect(east.requests.map(accountOf)).toEqual(['b', 'c'])
    // Streamed: the cutoff is seen in the frames.
    const s = await setup({ accounts: { accounts: [acct('b', B, 1, [ASTRA3], EAST)] }, random: () => 0, mantleReply: (_a, r) => cut(r) })
    const sres = await chat(s.router.url, ASTRA3, 'lin-10', { max_tokens: 4096, stream: true })
    expect(await sres.text()).toContain('"finish_reason":"length"')
    expect((await waitForRequests(s.router, 1))[0]).toMatchObject({ status: 200, account: 'b', outputCutoff: true })
  })

  it('Account-bound Claude thinking: the switch is allowed, counted, and the body goes unchanged', async () => {
    const { runtime, router } = await setup({ accounts: { homeWeight: 0, accounts: [acct('b', B, 1, ['global.anthropic.claude-sonnet-5-5']), acct('c', C, 1, ['global.anthropic.claude-sonnet-5-5'])] },
      random: () => 0, reply: (a) => (a === 'b' && runtime.requests.length > 1 ? throttled() : undefined) })
    const thinking = { model: 'global.anthropic.claude-sonnet-5-5', max_tokens: 64, messages: [{ role: 'user', content: 'hi' },
      { role: 'assistant', content: [{ type: 'thinking', thinking: 'x', signature: 'sig-from-b' }, { type: 'text', text: 'ok' }] }, { role: 'user', content: 'more' }] }
    const post = () => fetch(`${router.url}/v1/messages`, { method: 'POST', headers: { 'content-type': 'application/json', ...hopHeaders(), 'x-session-id': 'lin-11', 'anthropic-version': '2023-06-01' },
      body: JSON.stringify(thinking) })
    expect((await post()).status).toBe(200)
    await waitForRequests(router, 1)
    expect((await post()).status).toBe(200)
    const reqs = await waitForRequests(router, 2)
    expect(runtime.requests.map(accountOf)).toEqual(['b', 'b', 'c'])
    expect(runtime.requests[2]!.json.messages).toEqual(thinking.messages)
    expect(reqs[1]).toMatchObject({ account: 'c', accountFrom: 'b', accountSwitchBound: true, accountSwitchedFrom: 'b' })
  })

  it('a Mantle GPT model never gets max_tokens: the compat edit only renames it to max_completion_tokens or drops it', async () => {
    const { east, router } = await setup({ accounts: { accounts: [acct('b', B, 1, [ASTRA3], EAST)] }, random: () => 0 })
    expect((await chat(router.url, ASTRA3, 'lin-12', { max_tokens: 32 })).status).toBe(200)
    expect((await chat(router.url, ASTRA3, 'lin-13', { max_tokens: 32, max_completion_tokens: 16 })).status).toBe(200)
    expect((await chat(router.url, ASTRA3, 'lin-14', { max_completion_tokens: 16 })).status).toBe(200)
    expect(east.requests.map((r) => [r.json.max_tokens, r.json.max_completion_tokens])).toEqual([[undefined, 32], [undefined, 16], [undefined, 16]])
  })
})

// ---------------------------------------------------------------- PR #12 review: Home-only behaviour, B1 and S1-S10
describe('a deployment without Accounts keeps today\'s behaviour (review B1, S1)', () => {
  async function homeOnly(reply: (r: Recorded) => Reply | undefined) {
    const runtime = await startFakeBedrock((r) => reply(r) ?? compatReply('anthropic-messages', r.json))
    const store = new InMemoryStateStore()
    const router = await startRouter(runtime.url, { store })
    cleanups.push(runtime.close, router.close)
    return { runtime, router, store }
  }
  const call = (url: string, session: string) => messages(url, HAIKU, session)

  it('a 503 ServiceUnavailableException (real header) is relayed with no profile rotation and recorded as a 503', async () => {
    const { runtime, router, store } = await homeOnly((r) => (r.json.model === HAIKU ? { status: 503, chunks: ['{"message":"Bedrock is unable to process your request."}'] } : undefined))
    const res = await call(router.url, 'h-1')
    expect(res.status).toBe(503)
    expect(runtime.requests.map((r) => r.json.model)).toEqual([HAIKU])
    expect(runtime.requests).toHaveLength(1)
    const [line] = await waitForRequests(router, 1)
    expect(line).toMatchObject({ status: 503, upstreamError: 'ServiceUnavailableException', account: 'home' })
    expect(line!.failover).toBeUndefined()
    expect(line!.accountRetries).toBeUndefined()
    expect(line!.accountCooling).toBeUndefined()
    expect(router.logs.some((l) => l.kind === 'account-access')).toBe(false)
    expect(stateIn(store)?.lastFailure).toMatchObject({ model: HAIKU, status: 503 })
  })

  it('a 429 ThrottlingException rotates once to the failover profile; a second 429 is relayed (no second rotation)', async () => {
    const { runtime, router } = await homeOnly(() => throttle429())
    const res = await call(router.url, 'h-2')
    expect(res.status).toBe(429)
    expect(runtime.requests.map((r) => r.json.model)).toEqual([HAIKU, HAIKU_JP])
    const [line] = await waitForRequests(router, 1)
    expect(line).toMatchObject({ status: 429, servedModel: HAIKU_JP, failover: { from: HAIKU, to: HAIKU_JP, status: 429 } })
  })

  it('a 400 ServiceQuotaExceededException is relayed without rotation and recorded like a 429 (design Q6)', async () => {
    const { runtime, router, store } = await homeOnly(() => throttled())
    const res = await call(router.url, 'h-3')
    expect(res.status).toBe(400)
    expect(runtime.requests).toHaveLength(1)
    const [line] = await waitForRequests(router, 1)
    expect(line).toMatchObject({ status: 400, upstreamError: 'ServiceQuotaExceededException' })
    expect(stateIn(store)?.lastFailure).toMatchObject({ model: HAIKU, status: 429 })
  })

  it('a 400 ValidationException is not recorded as a failure; a 403 AccessDenied neither cools Home nor writes an alert', async () => {
    const { router, store } = await homeOnly((r) => (r.json.max_tokens === 64 ? denied() : undefined))
    for (const s of ['h-4', 'h-5']) expect((await call(router.url, s)).status).toBe(403)
    const lines = await waitForRequests(router, 2)
    expect(lines.map((l) => [l.account, l.accountCooling, l.upstreamError])).toEqual([['home', undefined, 'AccessDeniedException'], ['home', undefined, 'AccessDeniedException']])
    expect(router.logs.some((l) => l.kind === 'account-access')).toBe(false)
    expect(stateIn(store)?.lastFailure).toBeUndefined()
  })

  it('error bodies reach the client without account ids or ARNs (any Account, Home included); the request id is logged (S6)', async () => {
    const body = '{"message":"User: arn:aws:sts::111111111111:assumed-role/llmar-router-task/abc is not authorized to perform: bedrock:InvokeModel on resource: arn:aws:bedrock:ap-northeast-1:111111111111:inference-profile/x"}'
    const { router } = await homeOnly(() => ({ status: 403, headers: { 'x-amzn-errortype': 'AccessDeniedException:http://internal.amazon.com/coral/com.amazon.coral.service/' }, chunks: [body] }))
    const res = await call(router.url, 'h-6')
    const text = await res.text()
    expect(res.status).toBe(403)
    expect(text).not.toMatch(/111111111111|arn:aws/)
    expect(JSON.parse(text)).toEqual({ message: 'User: arn:<redacted> is not authorized to perform: bedrock:InvokeModel on resource: arn:<redacted>' })
    const [line] = await waitForRequests(router, 1)
    expect(line).toMatchObject({ upstreamError: 'AccessDeniedException', upstreamRequestId: 'req-SCRUBBED' })
  })

  it('EMF: no Account dimension set without Accounts; with Accounts it is only added (the existing sets keep their identity)', async () => {
    const { router } = await homeOnly(() => undefined)
    expect((await call(router.url, 'h-7')).status).toBe(200)
    await waitForRequests(router, 1)
    const dimsOf = (lines: string[]) => lines.map((l) => JSON.parse(l) as Record<string, any>).filter((d) => d._aws).flatMap((d) => d._aws.CloudWatchMetrics.map((m: { Dimensions: string[][] }) => JSON.stringify(m.Dimensions)))
    const plain = dimsOf(router.lines)
    expect(plain).not.toContain(JSON.stringify([['Account'], ['Account', 'ServedModel']]))
    const multi = await setup({ accounts: { accounts: [acct('b', B, 1, [SOL])] }, random: () => 0.99 })
    expect((await chat(multi.router.url, SOL, 'h-8')).status).toBe(200)
    await waitForRequests(multi.router, 1)
    const withAccounts = dimsOf(multi.router.lines)
    for (const d of new Set(plain)) expect(withAccounts).toContain(d)
    expect(withAccounts).toContain(JSON.stringify([['Account'], ['Account', 'ServedModel']]))
  })
})

describe('Account rules with Accounts (review B1, S1, S3-S10)', () => {
  it('B1: an Account move plus one rotation at most; never back to a tried (Account, profile)', async () => {
    const { runtime, router } = await setup({ accounts: { homeWeight: 0, accounts: [acct('b', B, 1, [HAIKU, HAIKU_JP]), acct('c', C, 1, [HAIKU, HAIKU_JP])] }, random: () => 0,
      reply: () => throttle429() })
    expect((await messages(router.url, HAIKU, 'm-1')).status).toBe(429)
    await waitForRequests(router, 1)
    const tried = runtime.requests.map((r) => `${accountOf(r)}|${r.json.model === HAIKU_JP ? 'jp' : 'global'}`)
    expect(tried).toHaveLength(3)
    expect(new Set(tried).size).toBe(3)
    expect(tried.filter((t) => t.endsWith('|jp')).length).toBeLessThanOrEqual(1)
  })

  it('S1: the Account alert line is written once per state change, rate-limited', () => {
    let t = 0
    const alerts: Array<Record<string, unknown>> = []
    const cd = new Cooldowns(() => t, () => 0, (l) => alerts.push(l))
    cd.cool('b', SOL, 'access', 'AccessDeniedException')
    cd.cool('b', SOL, 'access', 'AccessDeniedException') // still cooling: no new state, no line
    t += COOLDOWN.accessMs + 1
    cd.cool('b', SOL, 'access', 'AccessDeniedException') // a new state, but within the alert interval: no line
    expect(alerts).toHaveLength(1)
    t += ALERT_EVERY_MS
    cd.cool('b', SOL, 'access', 'AccessDeniedException')
    expect(alerts).toHaveLength(2)
  })

  it('S1: no extra state read: a request reads the lineage as often with Accounts as without', async () => {
    const count = async (accounts: unknown) => {
      const store = new InMemoryStateStore()
      const gets: string[] = []
      const real = store.get.bind(store)
      store.get = async (k: string) => { gets.push(k); return real(k) }
      const { router } = await setup({ accounts, store, random: () => 0.99 })
      expect((await chat(router.url, SOL, 'g-1')).status).toBe(200)
      await waitForRequests(router, 1)
      gets.length = 0
      expect((await chat(router.url, SOL, 'g-1', { messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'ok' }, { role: 'user', content: 'more' }] })).status).toBe(200)
      await waitForRequests(router, 2)
      return gets.length
    }
    expect(await count({ accounts: [acct('b', B, 1, [SOL])] })).toBe(await count({ accounts: [] }))
  })

  it('S3: a lineage alternating a Home model and an east model never switches Accounts or drops the other set\'s records', async () => {
    const { router, store } = await setup({ accounts: { accounts: [acct('b-use1', B, 1, [ASTRA3], EAST)] }, random: () => 0 })
    const turns = [SOL, ASTRA3, SOL, ASTRA3]
    for (let i = 0; i < turns.length; i++) {
      expect((await chat(router.url, turns[i]!, 'alt', { messages: [{ role: 'user', content: `turn ${i} ${'x'.repeat(5000)}` }] })).status).toBe(200)
      await waitForRequests(router, i + 1)
    }
    const lines = await waitForRequests(router, 4)
    expect(lines.map((l) => l.account)).toEqual(['home', 'b-use1', 'home', 'b-use1'])
    expect(lines.map((l) => l.accountSwitchedFrom ?? l.accountFrom)).toEqual([undefined, undefined, undefined, undefined])
    const st = stateIn(store)
    expect(st?.accounts).toEqual({ home: 'home', 'b-use1': 'b-use1' })
    expect(st?.accountSwitches).toBeUndefined()
  })

  it('S4: a Responses chain goes to the Account that holds its response, with or without session headers', async () => {
    let r = 0.1
    const { east, router } = await setup({ accounts: { accounts: [acct('b-use1', B, 1, [ASTRA3], EAST), acct('c-use1', C, 1, [ASTRA3], EAST)] }, random: () => r })
    const post = (body: Record<string, unknown>, headers: Record<string, string> = {}) => fetch(`${router.url}/v1/responses`, { method: 'POST',
      headers: { 'content-type': 'application/json', ...hopHeaders(), ...headers }, body: JSON.stringify({ model: ASTRA3, ...body }) })
    expect((await post({ input: 'hi' })).status).toBe(200) // drawn: b-use1 (0.1 of 2)
    await waitForRequests(router, 1)
    r = 0.9 // a fresh draw would pick c-use1
    expect((await post({ input: [{ role: 'user', content: 'more' }], previous_response_id: 'resp_fake' })).status).toBe(200)
    expect((await post({ input: [{ role: 'user', content: 'again' }], previous_response_id: 'resp_fake' }, { 'x-session-id': 'new-session' })).status).toBe(200)
    await waitForRequests(router, 3)
    expect(east.requests.map(accountOf)).toEqual(['b-use1', 'b-use1', 'b-use1'])
  })

  it('S5: a chain\'s not-found and a validation error never cool the Account', async () => {
    let n = 0
    const { east, router } = await setup({ accounts: { accounts: [acct('b-use1', B, 1, [ASTRA3], EAST), acct('c-use1', C, 1, [ASTRA3], EAST)] }, random: () => 0,
      mantleReply: () => (n++ === 0 ? { status: 404, chunks: ['{"error":{"type":"not_found_error","code":"not_found_error","message":"response not found"}}'] }
        : n === 2 ? { status: 400, chunks: ['{"error":{"type":"invalid_request_error","code":"invalid_value","message":"bad"}}'] } : undefined) })
    const post = (body: Record<string, unknown>, session: string) => fetch(`${router.url}/v1/responses`, { method: 'POST',
      headers: { 'content-type': 'application/json', ...hopHeaders(), 'x-session-id': session }, body: JSON.stringify({ model: ASTRA3, ...body }) })
    expect((await post({ input: 'x', previous_response_id: 'resp_gone' }, 'nf-1')).status).toBe(404)
    expect((await post({ input: 'x' }, 'nf-2')).status).toBe(400)
    expect((await post({ input: 'x' }, 'nf-3')).status).toBe(200)
    await waitForRequests(router, 3)
    // b-use1 never cooled: every new lineage still draws it (random 0), and no retry moved a request.
    expect(east.requests.map(accountOf)).toEqual(['b-use1', 'b-use1', 'b-use1'])
    expect(router.logs.some((l) => l.kind === 'account-access')).toBe(false)
  })

  it('S7: a missing private path is no model failure: 503 no-private-path, no rotation, nothing recorded', async () => {
    const store = new InMemoryStateStore()
    const runtime = await startFakeBedrock((r) => compatReply('openai-chat', r.json))
    const east = await startFakeMantle({ [ASTRA3]: '/openai/v1' })
    const accountSigners: AccountSigners = { signerFor: (choice, service) => ({ async sign({ headers }) { return { ...headers, authorization: `FAKE ${choice.code} ${service}` } } }) }
    let rt: RuntimeRef | undefined
    const router = await startRouter(runtime.url, { catalog: catalogWithEast(), policy: policy(), store,
      deps: { accountSigners, mantleUpstreamFor: () => east.url, privatePath: { ok: async () => false } },
      runtime: ({ catalog, store: s, sink, policy: p }) => { rt = createRuntime(bakedDocument(p), { catalog, store: s, sink, buildAssessor: () => ({ ok: true }), accounts: ACTX }); return rt } })
    cleanups.push(runtime.close, east.close, router.close)
    expect(rt!.applyDocument({ schemaVersion: 1, version: '2-20261220T000000Z', policy: policy(), access: { groups: {} },
      accounts: { accounts: [acct('b-use1', B, 1, [ASTRA3], EAST), acct('c-use1', C, 1, [ASTRA3], EAST)] } }).outcome).toBe('applied')
    const res = await chat(router.url, ASTRA3, 'pp-1')
    expect(res.status).toBe(503)
    expect(await res.json()).toMatchObject({ code: 'no-private-path' })
    const [line] = await waitForRequests(router, 1)
    expect(line).toMatchObject({ reason: 'no-private-path' })
    expect(line!.failover).toBeUndefined()
    expect(east.requests).toHaveLength(0)
    expect(stateIn(store)?.lastFailure).toBeUndefined()
  })

  it('S8: a Mantle stream that stops on the client limit without usage is never a cutoff', async () => {
    const { router } = await setup({ accounts: { accounts: [acct('b-use1', B, 1, [ASTRA3], EAST), acct('c-use1', C, 1, [ASTRA3], EAST)] }, random: () => 0,
      mantleReply: () => ({ contentType: 'text/event-stream', chunks: [
        `data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', created: 1, model: ASTRA3, choices: [{ index: 0, delta: { content: 'x' }, finish_reason: null }] })}\n\n`,
        `data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', created: 1, model: ASTRA3, choices: [{ index: 0, delta: {}, finish_reason: 'length' }] })}\n\n`, 'data: [DONE]\n\n'] }) })
    const res = await chat(router.url, ASTRA3, 'nu-1', { max_tokens: 16, stream: true })
    expect(await res.text()).toContain('"finish_reason":"length"')
    const [line] = await waitForRequests(router, 1)
    expect(line!.outputCutoff).toBeUndefined()
  })

  it('S9: a compaction request keeps its Account; the turn after a compaction re-draws', async () => {
    let r = 0.1
    const { east, router } = await setup({ accounts: { accounts: [acct('b-use1', B, 1, [ASTRA3], EAST), acct('c-use1', C, 1, [ASTRA3], EAST)] }, random: () => r })
    const post = (input: unknown, meta?: Record<string, string>) => fetch(`${router.url}/v1/responses`, { method: 'POST',
      headers: { 'content-type': 'application/json', ...hopHeaders(), 'x-session-id': 'cmp' },
      body: JSON.stringify({ model: 'auto:frontier', input, ...(meta ? { client_metadata: { 'x-codex-turn-metadata': JSON.stringify(meta) } } : {}) }) })
    const long = [{ role: 'user', content: `work ${'x'.repeat(8000)}` }, { role: 'assistant', content: 'done' }]
    expect((await post([...long, { role: 'user', content: 'next' }])).status).toBe(200)
    await waitForRequests(router, 1)
    r = 0.9
    const cmp = await post([...long, { role: 'user', content: 'summarize' }], { request_kind: 'compaction' })
    expect(cmp.status).toBe(200)
    expect(cmp.headers.get('x-router-decision')).toContain(';compaction;')
    expect(east.requests.map(accountOf)).toEqual(['b-use1', 'b-use1'])
  })

  it('S10: an Account switch is reported once, not also as a cache miss', async () => {
    let fail = false
    const { router } = await setup({ accounts: { accounts: [acct('b-use1', B, 1, [ASTRA3], EAST), acct('c-use1', C, 1, [ASTRA3], EAST)] }, random: () => 0,
      mantleReply: (a, r) => {
        if (fail && a === 'b-use1') return throttle429()
        const usage = { prompt_tokens: 3000, completion_tokens: 5, total_tokens: 3005, prompt_tokens_details: { cached_tokens: 0 } }
        return { chunks: [JSON.stringify({ id: 'x', object: 'chat.completion', created: 1, model: r.json.model, choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage })] }
      } })
    const msgs = (n: number) => ({ messages: [{ role: 'user', content: `long ${'x'.repeat(12_000)}` }, ...Array.from({ length: n }, (_, i) => ({ role: i % 2 ? 'user' : 'assistant', content: `t${i}` }))] })
    expect((await chat(router.url, ASTRA3, 'sw', msgs(0))).status).toBe(200)
    await waitForRequests(router, 1)
    fail = true
    expect((await chat(router.url, ASTRA3, 'sw', msgs(2))).status).toBe(200)
    const lines = await waitForRequests(router, 2)
    expect(lines[1]).toMatchObject({ account: 'c-use1', accountSwitchedFrom: 'b-use1' })
    expect(lines[1]!.miss).toBeUndefined()
  })

  it('S2: only a chunk that can end the answer is parsed for its finish reason', () => {
    expect(mayFinish('openai-chat', '{"choices":[{"delta":{"content":"x"},"finish_reason":null}]}')).toBe(false)
    expect(mayFinish('openai-chat', '{"choices":[{"delta":{},"finish_reason":"length"}]}')).toBe(true)
    expect(mayFinish('anthropic-messages', '{"type":"message_start","message":{"stop_reason":null}}')).toBe(false)
    expect(mayFinish('anthropic-messages', '{"type":"message_delta","delta":{"stop_reason":"max_tokens"}}')).toBe(true)
    expect(mayFinish('openai-responses', '{"type":"response.output_text.delta","delta":"x"}')).toBe(false)
    expect(mayFinish('openai-responses', '{"type":"response.incomplete","response":{}}')).toBe(true)
  })
})

describe('error body redaction keeps JSON valid (re-review R1)', () => {
  const ARN_B = 'arn:aws:sts::222222222222:assumed-role/llmar-bedrock-invoke/llmar-b'
  it('the AWS envelope, the Anthropic shape and the OpenAI shape stay valid JSON with their type and code', () => {
    const aws = JSON.stringify({ message: `User: ${ARN_B} is not authorized to perform: bedrock:InvokeModel on account 222222222222` })
    expect(JSON.parse(redactIds(aws))).toEqual({ message: 'User: arn:<redacted> is not authorized to perform: bedrock:InvokeModel on account <account>' })
    const anthropic = JSON.stringify({ type: 'error', error: { type: 'permission_error', message: `denied for ${ARN_B}` } })
    expect(JSON.parse(redactIds(anthropic))).toEqual({ type: 'error', error: { type: 'permission_error', message: 'denied for arn:<redacted>' } })
    const openai = JSON.stringify({ error: { message: `no access in 222222222222`, type: 'invalid_request_error', param: null, code: 'access_denied' } })
    expect(JSON.parse(redactIds(openai))).toEqual({ error: { message: 'no access in <account>', type: 'invalid_request_error', param: null, code: 'access_denied' } })
  })
  it('an ARN next to an escaped quote ends at the quote: the body stays valid JSON', () => {
    const body = `{"message":"resource \\"${ARN_B}\\" is denied"}`
    const out = redactIds(body)
    expect(() => JSON.parse(out)).not.toThrow()
    expect(JSON.parse(out)).toEqual({ message: 'resource "arn:<redacted>" is denied' })
  })
  it('numbers, keys and codes are never touched; a body without ids is returned byte for byte', () => {
    const body = '{"error":{"code":"123456789012","type":"x","limit":123456789012,"tokens":[123456789012]},"123456789012":"k"}'
    expect(redactIds(body)).toBe(body)
    const plain = '{ "message" : "Too many requests" }'
    expect(redactIds(plain)).toBe(plain)
    expect(redactIds('{"message":"a 1234567890123 and 3.123456789012 and 123456789012"}')).toBe('{"message":"a 1234567890123 and 3.123456789012 and <account>"}')
  })
  it('ids keep their digits: request_id and id are untouched, and a 12-digit run inside an alphanumeric id is no account id', () => {
    const body = '{"type":"error","error":{"type":"rate_limit_error","message":"slow down"},"request_id":"req_011CY123456789012","id":"msg_123456789012"}'
    expect(redactIds(body)).toBe(body)
    expect(redactIds('{"message":"see req_011CY123456789012 for account 222222222222"}')).toBe('{"message":"see req_011CY123456789012 for account <account>"}')
  })
  it('a body that is not JSON gets the text redaction', () => {
    expect(redactIds(`<Error>User: ${ARN_B} in 222222222222</Error>`)).toBe('<Error>User: arn:<redacted> in <account></Error>')
  })
})
