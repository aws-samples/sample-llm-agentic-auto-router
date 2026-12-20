// Account selection (task 12-20 multi-account-mantle, PR 4): the weighted, sticky assignment, failure classification,
// cooldowns, the in-request retry order, chain locks and the Mantle output-TPM cutoff, against a fake multi-Account
// bedrock-runtime and bedrock-mantle on 127.0.0.1 (every Account's signer marks its requests).
import { afterEach, describe, expect, it } from 'vitest'
import { InMemoryStateStore, validatePolicy } from '@auto-router/core'
import { findModel, loadCatalog, type AccountBoundary, type ModelPrice, type PriceCatalog } from '@auto-router/pricing'
import type { AccountSigners } from './accounts.ts'
import { createRuntime, type RuntimeRef } from './runtime.ts'
import { chooseAccount, classifyFailure, COOLDOWN, Cooldowns, isOutputCutoff } from './selection.ts'
import { bakedDocument } from './settings.ts'
import { bodyErrorCode, finishOf } from './stream.ts'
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
} } as Parameters<typeof testPolicy>[0])

/** The Account a fake upstream request came from (the Home account's signer is the helpers' fakeSigner). */
const accountOf = (r: Recorded): string => {
  const a = String(r.headers.authorization ?? '')
  return a.startsWith('FAKE ') ? a.split(' ')[1]! : 'home'
}
const throttled = (): Reply => ({ status: 400, headers: { 'x-amzn-errortype': 'ServiceQuotaExceededException:http://internal.amazon.com/coral/com.amazon.bedrock/' },
  chunks: ['{"message":"Too many tokens per day, SECRET-TEXT"}'] })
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
const noIds = (router: { lines: string[] }) => expect(router.lines.join('\n').match(/.{0,80}((?<![\d.])(111111111111|222222222222|333333333333)(?!\d)|ext-SECRET|llmar-bedrock-invoke|SECRET-TEXT|arn:aws).{0,40}/)?.[0]).toBeUndefined()

describe('failure classification', () => {
  it('header first, then the body code, then the status', () => {
    expect(classifyFailure(400, 'ThrottlingException:http://internal.amazon.com/coral/com.amazon.bedrock/')).toBe('capacity')
    expect(classifyFailure(400, 'ServiceQuotaExceededException')).toBe('capacity')
    expect(classifyFailure(503, 'ServiceUnavailableException')).toBe('capacity')
    expect(classifyFailure(429, 'ModelNotReadyException')).toBe('capacity')
    expect(classifyFailure(403, 'AccessDeniedException:http://internal.amazon.com/coral/com.amazon.coral.service/')).toBe('access')
    expect(classifyFailure(404, 'ResourceNotFoundException')).toBe('access')
    // The header wins over the status: a 400 validation error is not a capacity failure.
    expect(classifyFailure(400, 'ValidationException')).toBeUndefined()
    expect(classifyFailure(429, 'ValidationException')).toBe('capacity')
    // Body codes (Anthropic error.type, OpenAI error.code).
    expect(classifyFailure(429, undefined, 'rate_limit_error')).toBe('capacity')
    expect(classifyFailure(529, undefined, 'overloaded_error')).toBe('capacity')
    expect(classifyFailure(429, undefined, 'rate_limit_exceeded')).toBe('capacity')
    expect(classifyFailure(400, undefined, 'invalid_request_error')).toBeUndefined()
    // Mantle's TPM limit (live, us-east-1 GPT-6.3 Astra): {"error":{"code":"rate_limit_exceeded","message":"Rate limit
    // exceeded: tpm (InputTokens)","type":"rate_limit_error"}}, no retry-after: the body code, and the type alone.
    const mantle429 = { error: { code: 'rate_limit_exceeded', message: 'Rate limit exceeded: tpm (InputTokens)', type: 'rate_limit_error' } }
    expect(classifyFailure(429, null, bodyErrorCode(mantle429))).toBe('capacity')
    expect(classifyFailure(400, null, bodyErrorCode(mantle429))).toBe('capacity')
    expect(classifyFailure(400, null, bodyErrorCode({ error: { type: 'rate_limit_error', message: 'Rate limit exceeded: tpm (OutputTokens)' } }))).toBe('capacity')
    // Status only.
    expect(classifyFailure(429)).toBe('capacity')
    expect(classifyFailure(529)).toBe('capacity')
    expect(classifyFailure(403)).toBe('access')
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
  it('a length finish below the client limit (or without one) is a cutoff', () => {
    expect(isOutputCutoff('length', 100, 4096)).toBe(true)
    expect(isOutputCutoff('length', 100, undefined)).toBe(true)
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
      reply: (_a, r) => (r.json.model === HAIKU ? throttled() : undefined) })
    const res = await messages(router.url, HAIKU, 'lin-5')
    const txt = await res.text()
    expect(res.status, txt).toBe(200)
    const [log] = await waitForRequests(router, 1)
    expect(runtime.requests.map((r) => [accountOf(r), r.json.model === HAIKU_JP ? 'jp' : 'global'])).toEqual([['b', 'global'], ['home', 'global'], ['home', 'jp']])
    expect(log).toMatchObject({ status: 200, account: 'home', servedModel: HAIKU_JP, failover: { from: HAIKU, to: HAIKU_JP },
      accountRetries: [{ from: 'b', to: 'home', status: 400 }] })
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
