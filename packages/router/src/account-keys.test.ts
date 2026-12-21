// API key Accounts in the router (ADR 0008): the key cache (1-minute refresh, last good value, expiry, removal, alerts,
// account and Region binding) and the bearer path to Mantle's OpenAI dialects (no SigV4 signer, `Authorization:
// Bearer`, the key never logged), selection without a usable key, and the failure classification only API key Accounts
// get. Keys here are obvious fakes.
import { afterEach, describe, expect, it } from 'vitest'
import { findModel, loadCatalog, type AccountBoundary, type BedrockAccount, type ModelPrice, type PriceCatalog } from '@auto-router/pricing'
import { createAccountKeys, keyFingerprint, KEY_REFRESH_MS } from './account-keys.ts'
import type { AccountSigners } from './accounts.ts'
import { SecretError, type SecretReader } from './providers.ts'
import { createRuntime, type RuntimeRef } from './runtime.ts'
import { classifyFailure } from './selection.ts'
import { bakedDocument } from './settings.ts'
import { compatReply, hopHeaders, startFakeBedrock, startFakeMantle, startRouter, testPolicy, waitForRequests, type Recorded, type Reply } from './test-helpers.ts'

const REGION = 'ap-northeast-1'
const HOME = '111111111111'
const B = '222222222222'
const C = '333333333333'
const EAST = 'us-east-1'
const ASTRA3 = 'openai.gpt-6.3-astra'
const LONG = `ABSK${btoa('fake-key-user-at-000000000000:FAKE-KEY-SECRET')}`
const T0 = Date.parse('2026-12-21T06:00:00.000Z')
const short = (date = '20261221T055000Z', expires = 3600) => `bedrock-api-key-${btoa(`bedrock.amazonaws.com/?Action=CallWithBearerToken&X-Amz-Credential=${encodeURIComponent(`ASIAFAKEFAKEFAKEFAKE/20261221/${EAST}/bedrock/aws4_request`)}&X-Amz-Date=${date}&X-Amz-Expires=${expires}&X-Amz-SignedHeaders=host&X-Amz-Signature=FAKESIG&Version=1`)}`
const secret = (o: { key?: string; kind?: string; accountId?: string; region?: string; expiresAt?: string } = {}) => JSON.stringify({
  v: 1, key: o.key ?? LONG, kind: o.kind ?? 'long-term', accountId: o.accountId ?? B, region: o.region ?? EAST, ...(o.expiresAt ? { expiresAt: o.expiresAt } : {}), savedAt: '2026-12-21T00:00:00.000Z' })
const keyAcct = (code = 'bkey', id = B): BedrockAccount => ({ code, accountId: id, region: EAST, auth: 'apiKey', enabled: true, weight: 1, models: [ASTRA3] })

/** Runs one refresh round of `keys` (its interval callback), then lets the reads settle. */
async function refreshOnce(keys: { start(): void; stop(): void }) {
  let fire: (() => void) | undefined
  const orig = globalThis.setInterval
  globalThis.setInterval = ((fn: () => void) => { fire = fn; return { unref() {} } }) as never
  try { keys.start() } finally { globalThis.setInterval = orig }
  keys.stop()
  fire!()
  await new Promise((r) => setTimeout(r, 0))
}

describe('the key cache', () => {
  function cache(values: Record<string, string | Error>, start = T0) {
    let t = start
    const reads: string[] = []
    const lines: Record<string, unknown>[] = []
    const readSecret: SecretReader = async (id) => { reads.push(id); const v = values[id]; if (v === undefined) throw new SecretError('ResourceNotFoundException'); if (v instanceof Error) throw v; return v }
    const keys = createAccountKeys({ prefix: 'llmar', readSecret, now: () => t, sink: (l) => lines.push(JSON.parse(l)) })
    return { keys, reads, lines, advance: (ms: number) => { t += ms }, values }
  }
  it('reads <prefix>/accounts/<code> for API key Accounts only; a key serves only its account and Region', async () => {
    const c = cache({ 'llmar/accounts/bkey': secret() })
    await c.keys.use([keyAcct(), { ...keyAcct('role'), auth: 'role' }, { ...keyAcct('legacy'), auth: undefined }])
    expect(c.reads).toEqual(['llmar/accounts/bkey'])
    expect(c.keys.get(keyAcct())).toEqual({ key: LONG, fingerprint: keyFingerprint(LONG), kind: 'long-term' })
    expect(c.keys.get({ ...keyAcct(), accountId: C })).toBeUndefined()
    expect(c.keys.get({ ...keyAcct(), region: REGION })).toBeUndefined()
    expect(c.lines).toEqual([{ ts: expect.any(String), kind: 'account-key', account: 'bkey', outcome: 'loaded', keyKind: 'long-term', keyFingerprint: keyFingerprint(LONG) }])
    expect(JSON.stringify(c.lines)).not.toContain('FAKE-KEY')
  })
  it('a failed refresh keeps the last good key; a removed secret drops it; an expired one is unusable', async () => {
    const c = cache({ 'llmar/accounts/bkey': secret({ expiresAt: '2026-12-21T07:00:00.000Z' }) })
    await c.keys.use([keyAcct()])
    c.values['llmar/accounts/bkey'] = new SecretError('timeout')
    c.advance(KEY_REFRESH_MS)
    await c.keys.use([keyAcct()]) // known already: no read
    expect(c.reads.length).toBe(1)
    // A refresh failure (the timer's read) keeps the key.
    await refreshOnce(c.keys)
    expect(c.reads.length).toBe(2)
    expect(c.keys.get(keyAcct())?.key).toBe(LONG)
    expect(c.lines.find((l) => l.outcome === 'stale')).toMatchObject({ kind: 'account-key', account: 'bkey', code: 'timeout' })
    c.advance(3600_000)
    expect(c.keys.get(keyAcct())).toBeUndefined() // expired at 07:00
    expect(c.lines.filter((l) => l.kind === 'account-key-expiry').map((l) => l.state)).toEqual(['soon', 'expired'])
  })
  it('expiry alerts: a short-term key 30 minutes before, a long-term key 7 days before, once per key and state', async () => {
    const c = cache({ 'llmar/accounts/s': secret({ key: short(), kind: 'short-term' }), 'llmar/accounts/l': secret({ expiresAt: '2026-12-25T00:00:00.000Z' }) })
    await c.keys.use([keyAcct('s'), keyAcct('l')])
    // Short-term: expires 06:50 (decoded), within 30 min only from 06:20; long-term: 25th, within 7 days now.
    expect(c.lines.filter((l) => l.kind === 'account-key-expiry').map((l) => [l.account, l.state])).toEqual([['l', 'soon']])
    c.advance(21 * 60_000)
    c.keys.get(keyAcct('s')); c.keys.get(keyAcct('s')); c.keys.get(keyAcct('l'))
    expect(c.lines.filter((l) => l.kind === 'account-key-expiry').map((l) => [l.account, l.state, l.expiresAt])).toEqual([['l', 'soon', '2026-12-25T00:00:00.000Z'], ['s', 'soon', '2026-12-21T06:50:00.000Z']])
    expect(JSON.stringify(c.lines)).not.toMatch(/FAKESIG|FAKE-KEY|bedrock-api-key-/)
  })
  it('the same key saved again with a new expiry date re-arms its alerts (PR #14 review S3)', async () => {
    const c = cache({ 'llmar/accounts/bkey': secret({ expiresAt: '2026-12-25T00:00:00.000Z' }) })
    await c.keys.use([keyAcct()])
    const expiry = () => c.lines.filter((l) => l.kind === 'account-key-expiry').map((l) => [l.state, l.expiresAt])
    expect(expiry()).toEqual([['soon', '2026-12-25T00:00:00.000Z']])
    c.advance(5 * 86_400_000) // past the date: expired
    c.keys.get(keyAcct())
    expect(expiry().at(-1)).toEqual(['expired', '2026-12-25T00:00:00.000Z'])
    // IAM extended it: the admin saves the same key with 2027-03-01.
    c.values['llmar/accounts/bkey'] = secret({ expiresAt: '2027-03-01T00:00:00.000Z' })
    await refreshOnce(c.keys)
    expect(c.keys.get(keyAcct())?.key).toBe(LONG)
    c.advance(Date.parse('2027-02-23T00:00:00.000Z') - Date.parse('2026-12-26T06:00:00.000Z'))
    c.keys.get(keyAcct())
    c.advance(7 * 86_400_000)
    c.keys.get(keyAcct())
    expect(expiry().slice(2)).toEqual([['soon', '2027-03-01T00:00:00.000Z'], ['expired', '2027-03-01T00:00:00.000Z']])
  })
  it('outcome labels: unavailable before a key was ever saved, then loaded (PR #14 review N6)', async () => {
    const c = cache({})
    await c.keys.use([keyAcct()])
    expect(c.lines.map((l) => l.outcome)).toEqual(['unavailable'])
    c.values['llmar/accounts/bkey'] = secret()
    await refreshOnce(c.keys)
    expect(c.lines.map((l) => l.outcome)).toEqual(['unavailable', 'loaded'])
  })
  it('a deleted key (scheduled for deletion) stops at once; Accounts no longer in force are dropped', async () => {
    const c = cache({ 'llmar/accounts/bkey': secret() })
    await c.keys.use([keyAcct()])
    c.values['llmar/accounts/bkey'] = new SecretError('InvalidRequestException')
    await refreshOnce(c.keys)
    expect(c.keys.get(keyAcct())).toBeUndefined()
    expect(c.lines.at(-1)).toMatchObject({ kind: 'account-key', outcome: 'removed', code: 'InvalidRequestException' })
    // A key saved again is used after the next refresh.
    c.values['llmar/accounts/bkey'] = secret()
    await refreshOnce(c.keys)
    expect(c.keys.get(keyAcct())?.key).toBe(LONG)
    await c.keys.use([])
    expect(c.keys.get(keyAcct())).toBeUndefined()
  })
  it('a malformed secret is never used (and never echoed)', async () => {
    const c = cache({ 'llmar/accounts/bkey': JSON.stringify({ v: 1, key: 'sk-FAKE-KEY', kind: 'long-term', accountId: B, region: EAST, savedAt: 'x' }) })
    await c.keys.use([keyAcct()])
    expect(c.keys.get(keyAcct())).toBeUndefined()
    expect(c.lines).toMatchObject([{ kind: 'account-key', outcome: 'unavailable', code: 'secret-invalid' }])
    expect(JSON.stringify(c.lines)).not.toContain('FAKE-KEY')
  })
})

describe('classification for API key Accounts', () => {
  it('a 401, authentication_error and invalid_api_key are access failures for API key Accounts only', () => {
    expect(classifyFailure(401, null, undefined, { apiKey: true })).toBe('access')
    expect(classifyFailure(400, null, 'invalid_api_key', { apiKey: true })).toBe('access')
    expect(classifyFailure(403, null, 'authentication_error', { apiKey: true })).toBe('access')
    expect(classifyFailure(403, null, 'permission_denied_error', { apiKey: true })).toBe('access')
    expect(classifyFailure(403, null, 'permission_denied_error')).toBeUndefined()
    expect(classifyFailure(403, 'AccessDeniedException:x', undefined, { apiKey: true })).toBe('access')
    // Home and role Accounts: exactly as before.
    expect(classifyFailure(401, null, undefined)).toBeUndefined()
    expect(classifyFailure(400, null, 'invalid_api_key')).toBeUndefined()
    expect(classifyFailure(401, null, 'authentication_error')).toBeUndefined()
    expect(classifyFailure(429, null, undefined, { apiKey: true })).toBe('capacity')
  })
})

describe('the bearer path (fake Mantle)', () => {
  const cleanups: Array<() => Promise<void>> = []
  afterEach(async () => { while (cleanups.length) await cleanups.pop()!() })
  const BOUNDARY: AccountBoundary = { accountIds: [B, C], orgIds: [], rolePrefix: 'llmar-bedrock-', regions: [EAST] }
  const catalogWithEast = (): PriceCatalog => {
    const c = structuredClone(loadCatalog(REGION)) as PriceCatalog
    c.version = `${c.version}+east`
    c.models.push({ ...structuredClone(findModel(c, 'global.openai.gpt-6-astra') as ModelPrice), modelId: ASTRA3, endpointScope: 'in-region', service: 'mantle', pathPrefix: '/openai/v1', regions: [EAST], dialects: ['openai-chat', 'openai-responses'] })
    return c
  }
  const policy = () => testPolicy({ pools: { ...testPolicy().pools,
    'openai-chat': { defaultTier: 'standard', models: [{ model: ASTRA3, tier: 'standard' }] },
    'openai-responses': { defaultTier: 'standard', models: [{ model: ASTRA3, tier: 'standard' }] } } } as Parameters<typeof testPolicy>[0])
  const roleC = { code: 'crole', accountId: C, region: EAST, roleArn: `arn:aws:iam::${C}:role/llmar-bedrock-invoke`, externalId: 'ext-SECRET-c', enabled: true, weight: 1, models: [ASTRA3] }
  const who = (r: Recorded) => { const a = String(r.headers.authorization ?? ''); return a.startsWith('Bearer ') ? (a === `Bearer ${LONG}` ? 'bearer-long' : 'bearer-other') : a.startsWith('FAKE ') ? a.split(' ')[1] : a }

  async function setup(o: { accounts: unknown; secrets: Record<string, string>; mantleReply?: (account: string, r: Recorded) => Reply | undefined; apiKeys?: boolean }) {
    const runtime = await startFakeBedrock((r) => compatReply('openai-chat', r.json))
    const east = await startFakeMantle({ [ASTRA3]: '/openai/v1' }, (r) => o.mantleReply?.(who(r) as string, r))
    const accountSigners: AccountSigners = { signerFor: (choice, service) => ({ async sign({ headers }) { return { ...headers, authorization: `FAKE ${choice.code} ${service}` } } }) }
    const keyLines: string[] = []
    const accountKeys = createAccountKeys({ prefix: 'llmar', readSecret: async (id) => { const v = o.secrets[id]; if (!v) throw new SecretError('ResourceNotFoundException'); return v }, sink: (l) => keyLines.push(l) })
    let rt: RuntimeRef | undefined
    const router = await startRouter(runtime.url, { catalog: catalogWithEast(), policy: policy(),
      deps: { accountSigners, accountKeys, mantleUpstreamFor: () => east.url, random: () => 0 },
      runtime: ({ catalog, store, sink, policy: p }) => { rt = createRuntime(bakedDocument(p), { catalog, store, sink, buildAssessor: () => ({ ok: true }),
        accounts: { boundary: BOUNDARY, homeAccountId: HOME, deployRegion: REGION, ...(o.apiKeys !== false ? { apiKeys: true } : {}) } }); return rt } })
    cleanups.push(runtime.close, east.close, router.close)
    const applied = rt!.applyDocument({ schemaVersion: 1, version: '2-20261221T000000Z', policy: policy(), access: { groups: {} }, accounts: o.accounts })
    await accountKeys.use(rt!.current().document.accounts?.accounts ?? [])
    return { east, router, applied, keyLines, keys: accountKeys }
  }
  const chat = (url: string, session: string) => fetch(`${url}/v1/chat/completions`, { method: 'POST',
    headers: { 'content-type': 'application/json', ...hopHeaders(), 'x-session-id': session }, body: JSON.stringify({ model: ASTRA3, messages: [{ role: 'user', content: 'hi' }] }) })
  const resp = (url: string, session: string) => fetch(`${url}/v1/responses`, { method: 'POST',
    headers: { 'content-type': 'application/json', ...hopHeaders(), 'x-session-id': session }, body: JSON.stringify({ model: ASTRA3, input: 'hi' }) })
  const noKey = (lines: string[]) => expect(lines.join('\n')).not.toMatch(/FAKE-KEY|ABSK|bedrock-api-key-|ext-SECRET/)

  it('Chat Completions and Responses go to Mantle with Authorization: Bearer <key>, unsigned; the log has the fingerprint only', async () => {
    const { east, router, applied, keyLines } = await setup({ accounts: { homeWeight: 0, accounts: [keyAcct()] }, secrets: { 'llmar/accounts/bkey': secret() } })
    expect(applied.outcome, JSON.stringify(applied)).toBe('applied')
    expect((await chat(router.url, 'k-1')).status).toBe(200)
    expect((await resp(router.url, 'k-2')).status).toBe(200)
    const logs = await waitForRequests(router, 2)
    expect(east.requests.map(who)).toEqual(['bearer-long', 'bearer-long'])
    expect(east.requests.every((r) => r.headers['x-amz-date'] === undefined && r.headers['x-amz-security-token'] === undefined)).toBe(true)
    expect(logs.map((l) => [l.account, l.accountKey, l.accountRegion])).toEqual([['bkey', keyFingerprint(LONG), EAST], ['bkey', keyFingerprint(LONG), EAST]])
    noKey(router.lines); noKey(keyLines)
  })
  it('without a usable key the Account leaves the draw (no failure, no cooldown): another Account serves, or 503 no-account', async () => {
    const { east, router } = await setup({ accounts: { homeWeight: 0, accounts: [keyAcct(), roleC] }, secrets: {} })
    expect((await chat(router.url, 'k-3')).status).toBe(200)
    const [log] = await waitForRequests(router, 1)
    expect(east.requests.map(who)).toEqual(['crole'])
    expect(log).toMatchObject({ account: 'crole' })
    expect(router.logs.some((l) => l.kind === 'account-access')).toBe(false)
    const alone = await setup({ accounts: { homeWeight: 0, accounts: [keyAcct()] }, secrets: {} })
    const r = await chat(alone.router.url, 'k-4')
    expect(r.status).toBe(503)
    expect(await r.json()).toMatchObject({ code: 'no-account' })
  })
  it('a refused key (401) cools the API key Account for 10 min with an alert and moves to another Account', async () => {
    // Mantle's real shape for a malformed, inactive or expired key (live in account B, 2026-12-21).
    const unauthorized = (): Reply => ({ status: 401, chunks: ['{"error":{"message":"Invalid API key FAKE-KEY-SECRET","type":"permission_denied_error","code":"invalid_api_key"}}'] })
    const { east, router } = await setup({ accounts: { homeWeight: 0, accounts: [keyAcct(), roleC] }, secrets: { 'llmar/accounts/bkey': secret() },
      mantleReply: (a) => (a === 'bearer-long' ? unauthorized() : undefined) })
    expect((await chat(router.url, 'k-5')).status).toBe(200)
    const [log] = await waitForRequests(router, 1)
    expect(east.requests.map(who)).toEqual(['bearer-long', 'crole'])
    expect(log).toMatchObject({ account: 'crole', accountRetries: [{ from: 'bkey', to: 'crole', status: 401 }] })
    expect(log?.accountKey).toBeUndefined() // the key did not serve the call
    expect(router.logs.find((l) => l.kind === 'account-access')).toMatchObject({ account: 'bkey', model: ASTRA3, cooldownMs: 600_000 })
    // Cooling: the next lineage goes straight to the role Account.
    expect((await chat(router.url, 'k-6')).status).toBe(200)
    expect(east.requests.map(who)).toEqual(['bearer-long', 'crole', 'crole'])
  })
  it('a keyless API key Account does not count as another serving Account: the only usable one is never cooled', async () => {
    const throttled = (): Reply => ({ status: 429, chunks: ['{"error":{"type":"rate_limit_exceeded","code":"rate_limit_exceeded","message":"tpm"}}'] })
    const { east, router } = await setup({ accounts: { homeWeight: 0, accounts: [keyAcct(), roleC] }, secrets: {}, mantleReply: () => throttled() })
    expect((await chat(router.url, 'k-8')).status).toBe(429)
    expect((await chat(router.url, 'k-9')).status).toBe(429)
    await waitForRequests(router, 2)
    expect(east.requests.map(who)).toEqual(['crole', 'crole'])
    expect(router.logs.filter((l) => 'status' in l).map((l) => l.accountCooling)).toEqual([undefined, undefined])
  })
  it('a Responses chain on an API key Account whose key is gone fails as that Account\'s, never moves (it holds the response)', async () => {
    const secrets: Record<string, string> = { 'llmar/accounts/bkey': secret() }
    const { east, router, keys } = await setup({ accounts: { homeWeight: 0, accounts: [keyAcct(), roleC] }, secrets })
    const first = await resp(router.url, 'k-10')
    expect(first.status).toBe(200)
    const id = ((await first.json()) as { id: string }).id
    await waitForRequests(router, 1)
    expect(east.requests.map(who)).toEqual(['bearer-long'])
    delete secrets['llmar/accounts/bkey']
    await keys.use([]) // the key is dropped (as after a removal)
    await keys.use([keyAcct(), roleC])
    const r = await fetch(`${router.url}/v1/responses`, { method: 'POST', headers: { 'content-type': 'application/json', ...hopHeaders(), 'x-session-id': 'k-10' },
      body: JSON.stringify({ model: ASTRA3, input: 'more', previous_response_id: id }) })
    expect(r.status).toBe(502)
    const [, log] = await waitForRequests(router, 2)
    expect(log).toMatchObject({ account: 'bkey', accountError: 'account-key' })
    expect(east.requests.map(who)).toEqual(['bearer-long'])
  })
  it('a refused key with no other Account: the client gets 502 account-key-refused, never the 401 or its text (PR #14 review S2)', async () => {
    const refused = (): Reply => ({ status: 401, chunks: ['{"error":{"message":"Invalid API key FAKE-KEY-SECRET","type":"permission_denied_error","code":"invalid_api_key"}}'] })
    const { east, router } = await setup({ accounts: { homeWeight: 0, accounts: [keyAcct()] }, secrets: { 'llmar/accounts/bkey': secret() }, mantleReply: () => refused() })
    for (const send of [() => chat(router.url, 'k-11'), () => resp(router.url, 'k-12')]) {
      const r = await send()
      const text = await r.text()
      expect(r.status).toBe(502)
      expect(JSON.parse(text)).toEqual({ error: 'upstream unavailable', code: 'account-key-refused' })
      expect(text).not.toMatch(/FAKE-KEY|invalid_api_key|permission_denied/)
    }
    const logs = await waitForRequests(router, 2)
    expect(east.requests.map(who)).toEqual(['bearer-long', 'bearer-long'])
    for (const l of logs) expect(l).toMatchObject({ status: 502, account: 'bkey', reason: 'account-key-refused', upstreamError: 'invalid_api_key', accountKeyRefused: { status: 401, code: 'invalid_api_key' } })
    expect(router.lines.join('\n')).not.toContain('FAKE-KEY')
  })
  it('other access refusals of an API key Account (404 model_not_found, 403 AccessDenied) get account-refused, also with no upstream text (recheck nit 1)', async () => {
    const shapes: Reply[] = [
      { status: 404, chunks: ['{"error":{"message":"model FAKE-KEY-SECRET not enabled","type":"not_found_error","code":"model_not_found"}}'] },
      { status: 403, headers: { 'x-amzn-errortype': 'AccessDeniedException:http://internal.amazon.com/coral/x/' }, chunks: ['{"message":"User FAKE-KEY-SECRET is not authorized"}'] },
    ]
    for (const [i, shape] of shapes.entries()) {
      const { router } = await setup({ accounts: { homeWeight: 0, accounts: [keyAcct()] }, secrets: { 'llmar/accounts/bkey': secret() }, mantleReply: () => structuredClone(shape) })
      const r = await chat(router.url, `k-r${i}`)
      const text = await r.text()
      expect(r.status).toBe(502)
      expect(JSON.parse(text)).toEqual({ error: 'upstream unavailable', code: 'account-refused' })
      expect(text).not.toMatch(/FAKE-KEY|model_not_found|AccessDenied/)
      const [log] = await waitForRequests(router, 1)
      expect(log).toMatchObject({ status: 502, reason: 'account-refused', accountKeyRefused: { status: shape.status } })
    }
  })
  it('the same 401 from a role Account classifies as before: relayed, nothing cooled', async () => {
    const { east, router } = await setup({ accounts: { homeWeight: 0, accounts: [roleC, { ...roleC, code: 'brole', accountId: B, roleArn: `arn:aws:iam::${B}:role/llmar-bedrock-invoke` }] }, secrets: {},
      mantleReply: (a) => (a === 'crole' ? { status: 401, chunks: ['{"error":{"type":"authentication_error","code":"invalid_api_key"}}'] } : undefined) })
    const r = await chat(router.url, 'k-7')
    expect(r.status).toBe(401)
    await waitForRequests(router, 1)
    expect(east.requests.map(who)).toEqual(['crole'])
    expect(router.logs.some((l) => l.kind === 'account-access')).toBe(false)
  })
  it('a document with an API key Account is refused without the deploy flag', async () => {
    const { applied } = await setup({ accounts: { accounts: [keyAcct()] }, secrets: {}, apiKeys: false })
    expect(applied.outcome).toBe('rejected')
  })
})
