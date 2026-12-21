// Bedrock Accounts in the router (task 12-20 multi-account-mantle, PR 3): the accounts section of a configuration
// document, AssumeRole with an ExternalId and the credential cache (fake STS on 127.0.0.1), and the Account that
// serves a request (PR 4: selection.ts; the weighted, sticky draw is in selection.test.ts).
import { createServer, type IncomingMessage } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { validatePolicy } from '@auto-router/core'
import { accountServes, findModel, loadCatalog, type AccountBoundary, type ModelPrice, type PriceCatalog } from '@auto-router/pricing'
import { AccountCredentialsError, assumeRoleCredentials, createAccountSigners, FAILURE_CACHE_MS, REFRESH_MARGIN_MS, type AccountSigners } from './accounts.ts'
import { createPrivatePath, inCidr } from './private-path.ts'
import { chooseAccount, Cooldowns } from './selection.ts'
import { ConfigError, loadConfig } from './config.ts'
import type { Signer } from './forward.ts'
import { createRuntime, type RuntimeRef } from './runtime.ts'
import { bakedDocument, validateConfigDocument } from './settings.ts'
import type { RouterDeps } from './server.ts'
import { compatReply, hopHeaders, LUNA, startFakeBedrock, startFakeMantle, startRouter, waitForLogs, waitForRequests } from './test-helpers.ts'

const REGION = 'ap-northeast-1'
const HOME = '111111111111'
const B = '222222222222'
const EAST = 'us-east-1'
const ASTRA3 = 'openai.gpt-6.3-astra'
const BOUNDARY: AccountBoundary = { accountIds: [B], orgIds: [], rolePrefix: 'llmar-bedrock-', regions: [EAST] }
const ACTX = { boundary: BOUNDARY, homeAccountId: HOME, deployRegion: REGION }
const cleanups: Array<() => Promise<void>> = []
/** The Account a new lineage draws (no cooldowns; the first by weight). */
const pickAccount = (model: string, entry: ModelPrice | undefined, section: Parameters<typeof chooseAccount>[0]['section'], deployRegion: string) =>
  chooseAccount({ model, entry, section, deployRegion, cooldowns: new Cooldowns(), random: () => 0 })?.choice
afterEach(async () => { while (cleanups.length) await cleanups.pop()!() })

/** The region's catalog plus GPT-6.3 Astra on bedrock-mantle in us-east-1 only. */
function catalogWithEast(): PriceCatalog {
  const c = structuredClone(loadCatalog(REGION)) as PriceCatalog
  c.version = `${c.version}+east`
  c.models.push({ ...structuredClone(findModel(c, 'global.openai.gpt-6-astra') as ModelPrice), modelId: ASTRA3, endpointScope: 'in-region', service: 'mantle', pathPrefix: '/openai/v1', regions: [EAST] })
  return c
}
const policy = () => validatePolicy({
  schemaVersion: 1, version: 'acct-v1', mode: 'auto',
  pools: {
    'anthropic-messages': { defaultTier: 'standard', models: [{ model: 'global.anthropic.claude-sonnet-5-5' }] },
    'openai-chat': { defaultTier: 'standard', models: [{ model: ASTRA3, tier: 'frontier' }, { model: 'global.openai.gpt-6.1-sol', tier: 'standard' }, { model: LUNA, tier: 'fast' }] },
    'openai-responses': { defaultTier: 'standard', models: [{ model: 'global.openai.gpt-6.1-sol', tier: 'standard' }] },
  },
})
const homeEast = { code: 'home-use1', accountId: HOME, region: EAST, enabled: true, weight: 100, models: [ASTRA3] }
const bWest = { code: 'b', accountId: B, region: REGION, roleArn: `arn:aws:iam::${B}:role/llmar-bedrock-invoke`, externalId: 'ext-SECRET-0001', enabled: true, weight: 100,
  models: ['global.openai.gpt-6.1-sol'] }
const doc = (accounts: unknown) => ({ schemaVersion: 1, version: '2-20261220T000000Z', policy: policy(), access: { groups: {} }, accounts })

describe('configuration document: accounts section', () => {
  it('is checked against the boundary and the catalog; refused without an accounts context', () => {
    const c = catalogWithEast()
    const ok = validateConfigDocument(doc({ homeWeight: 0, accounts: [homeEast, bWest] }), c, { accounts: ACTX })
    expect(ok.ok).toBe(true)
    const bad = validateConfigDocument(doc({ accounts: [{ ...bWest, accountId: '999999999999', roleArn: 'arn:aws:iam::999999999999:role/llmar-bedrock-x' }] }), c, { accounts: ACTX })
    expect(bad.ok ? [] : bad.issues).toEqual(['accounts.accounts[0] (b).accountId: outside the Account boundary'])
    const none = validateConfigDocument(doc({ accounts: [] }), c)
    expect(none.ok ? [] : none.issues).toEqual(['accounts: unknown field'])
  })
  it('ROUTER_ACCOUNT_BOUNDARY and ROUTER_HOME_ACCOUNT go together; ROUTER_STS_URL only to STS or loopback', () => {
    const base = { ROUTER_REGION: 'us-west-2', ROUTER_POLICY_JSON: JSON.stringify({ schemaVersion: 1, version: 'v', mode: 'observe',
      pools: { 'anthropic-messages': { defaultTier: 'standard', models: [{ model: 'global.anthropic.claude-sonnet-5-5' }] } }, observeDefaults: { 'anthropic-messages': 'global.anthropic.claude-sonnet-5-5' } }) }
    const issues = (e: Record<string, string>) => { try { loadConfig({ ...base, ...e }); return [] } catch (x) { return (x as ConfigError).issues } }
    const ok = loadConfig({ ...base, ROUTER_ACCOUNT_BOUNDARY: JSON.stringify(BOUNDARY), ROUTER_HOME_ACCOUNT: HOME })
    expect(ok.accounts).toEqual({ boundary: BOUNDARY, homeAccountId: HOME })
    expect(ok.stsUrl?.href).toBe('https://sts.us-west-2.amazonaws.com/')
    expect(issues({ ROUTER_ACCOUNT_BOUNDARY: JSON.stringify(BOUNDARY) }).some((i) => i.startsWith('ROUTER_HOME_ACCOUNT'))).toBe(true)
    expect(issues({ ROUTER_STS_URL: 'https://sts.evil.example' }).some((i) => i.startsWith('ROUTER_STS_URL'))).toBe(true)
    expect(loadConfig({ ...base, ROUTER_STS_URL: 'http://127.0.0.1:9' }).stsUrl?.port).toBe('9')
  })
  it('ROUTER_ACCOUNT_KEY_PREFIX (ADR 0008) turns API key Accounts on; it needs the Account boundary', () => {
    const base = { ROUTER_REGION: 'us-west-2', ROUTER_POLICY_JSON: JSON.stringify({ schemaVersion: 1, version: 'v', mode: 'observe',
      pools: { 'anthropic-messages': { defaultTier: 'standard', models: [{ model: 'global.anthropic.claude-sonnet-5-5' }] } }, observeDefaults: { 'anthropic-messages': 'global.anthropic.claude-sonnet-5-5' } }) }
    const issues = (e: Record<string, string>) => { try { loadConfig({ ...base, ...e }); return [] } catch (x) { return (x as ConfigError).issues } }
    const on = loadConfig({ ...base, ROUTER_ACCOUNT_BOUNDARY: JSON.stringify(BOUNDARY), ROUTER_HOME_ACCOUNT: HOME, ROUTER_ACCOUNT_KEY_PREFIX: 'llmar' })
    expect([on.accounts?.apiKeys, on.accountKeyPrefix]).toEqual([true, 'llmar'])
    const off = loadConfig({ ...base, ROUTER_ACCOUNT_BOUNDARY: JSON.stringify(BOUNDARY), ROUTER_HOME_ACCOUNT: HOME })
    expect([off.accounts?.apiKeys, off.accountKeyPrefix]).toEqual([undefined, undefined])
    expect(issues({ ROUTER_ACCOUNT_KEY_PREFIX: 'llmar' }).some((i) => i.startsWith('ROUTER_ACCOUNT_KEY_PREFIX'))).toBe(true)
    expect(issues({ ROUTER_ACCOUNT_BOUNDARY: JSON.stringify(BOUNDARY), ROUTER_HOME_ACCOUNT: HOME, ROUTER_ACCOUNT_KEY_PREFIX: 'bad/' }).some((i) => i.startsWith('ROUTER_ACCOUNT_KEY_PREFIX'))).toBe(true)
  })
  it('apiKeyAccounts any (ADR 0009) arrives with ROUTER_ACCOUNT_BOUNDARY; API key Accounts may then be in any account but Home, role Accounts may not', () => {
    const base = { ROUTER_REGION: REGION, ROUTER_POLICY_JSON: JSON.stringify({ schemaVersion: 1, version: 'v', mode: 'observe',
      pools: { 'anthropic-messages': { defaultTier: 'standard', models: [{ model: 'global.anthropic.claude-sonnet-5-5' }] } }, observeDefaults: { 'anthropic-messages': 'global.anthropic.claude-sonnet-5-5' } }) }
    const ANY: AccountBoundary = { ...BOUNDARY, apiKeyAccounts: 'any' }
    const loaded = loadConfig({ ...base, ROUTER_ACCOUNT_BOUNDARY: JSON.stringify(ANY), ROUTER_HOME_ACCOUNT: HOME, ROUTER_ACCOUNT_KEY_PREFIX: 'llmar' })
    expect(loaded.accounts).toEqual({ boundary: ANY, homeAccountId: HOME, apiKeys: true })
    expect(() => loadConfig({ ...base, ROUTER_ACCOUNT_BOUNDARY: JSON.stringify({ ...BOUNDARY, apiKeyAccounts: 'everywhere' }), ROUTER_HOME_ACCOUNT: HOME })).toThrow(/ROUTER_ACCOUNT_BOUNDARY: invalid account boundary/)
    const c = catalogWithEast()
    const key = (code: string, accountId: string, region = EAST) => ({ code, accountId, region, auth: 'apiKey', enabled: true, weight: 10, models: [ASTRA3] })
    const check = (boundary: AccountBoundary, accounts: unknown[]) => {
      const r = validateConfigDocument(doc({ accounts }), c, { accounts: { boundary, homeAccountId: HOME, deployRegion: REGION, apiKeys: true } })
      return r.ok ? [] : r.issues
    }
    expect(check(ANY, [key('k-out', '999999999999')])).toEqual([])
    expect(check(BOUNDARY, [key('k-out', '999999999999')])).toEqual(['accounts.accounts[0] (k-out).accountId: outside the Account boundary (add the account to the deploy setting accountIds and redeploy; accountOrgIds admits a whole Organization)'])
    expect(check(ANY, [key('k-home', HOME)])).toEqual(['accounts.accounts[0] (k-home).accountId: the Home AWS account cannot be an API key Account (its Accounts are signed by the task role)'])
    expect(check(ANY, [key('k-eu', '999999999999', 'eu-west-1')])).toContainEqual(expect.stringContaining('(k-eu).region: one of ap-northeast-1, us-east-1 (add the Region to the deploy setting accountRegions'))
    const roleOut = { ...bWest, accountId: '999999999999', roleArn: 'arn:aws:iam::999999999999:role/llmar-bedrock-x' }
    expect(check(ANY, [roleOut])).toEqual(['accounts.accounts[0] (b).accountId: outside the Account boundary'])
  })
})

describe('AssumeRole (fake STS on 127.0.0.1)', () => {
  async function fakeSts(reply: () => { status: number; body: string }) {
    const seen: Array<{ req: IncomingMessage; body: string }> = []
    const server = createServer((req, res) => {
      const parts: Buffer[] = []
      req.on('data', (c: Buffer) => parts.push(c))
      req.on('end', () => { seen.push({ req, body: Buffer.concat(parts).toString() }); const r = reply(); res.writeHead(r.status, { 'content-type': 'text/xml' }); res.end(r.body) })
    })
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok))
    cleanups.push(() => new Promise((ok) => server.close(() => ok())))
    return { url: new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`), seen }
  }
  const okXml = (exp: string) => `<AssumeRoleResponse><AssumeRoleResult><Credentials><AccessKeyId>ASIAEXAMPLE</AccessKeyId><SecretAccessKey>s3cr3t</SecretAccessKey>`
    + `<SessionToken>tok</SessionToken><Expiration>${exp}</Expiration></Credentials></AssumeRoleResult></AssumeRoleResponse>`
  const stsSigner: Signer = { async sign({ headers }) { return { ...headers, authorization: 'AWS4-HMAC-SHA256 FAKE sts' } } }

  it('sends AssumeRole with the ExternalId for one hour, signed by the task role; caches until 5 min before expiry', async () => {
    let t = Date.parse('2026-12-20T00:00:00Z')
    const sts = await fakeSts(() => ({ status: 200, body: okXml(new Date(t + 3600_000).toISOString()) }))
    const creds = assumeRoleCredentials(bWest, { stsUrl: sts.url, stsSigner, now: () => t })
    const [c1, c2] = await Promise.all([creds(), creds()])
    expect(c1).toEqual(c2)
    expect(c1).toMatchObject({ accessKeyId: 'ASIAEXAMPLE', sessionToken: 'tok' })
    expect(sts.seen).toHaveLength(1)
    const form = new URLSearchParams(sts.seen[0]!.body)
    expect(Object.fromEntries(form)).toEqual({ Action: 'AssumeRole', Version: '2011-06-15', RoleArn: bWest.roleArn, RoleSessionName: 'llmar-b', ExternalId: bWest.externalId, DurationSeconds: '3600' })
    expect(sts.seen[0]!.req.headers.authorization).toBe('AWS4-HMAC-SHA256 FAKE sts')
    t += 3600_000 - REFRESH_MARGIN_MS - 1000
    await creds()
    expect(sts.seen).toHaveLength(1)
    t += 2000
    await creds()
    expect(sts.seen).toHaveLength(2)
  })

  it('a failed AssumeRole is remembered 30-60 s per Account: no STS call per request (S4)', async () => {
    let t = Date.parse('2026-12-20T00:00:00Z')
    let fail = true
    const sts = await fakeSts(() => (fail ? { status: 403, body: '<ErrorResponse><Error><Code>AccessDenied</Code></Error></ErrorResponse>' } : { status: 200, body: okXml(new Date(t + 3600_000).toISOString()) }))
    const creds = assumeRoleCredentials(bWest, { stsUrl: sts.url, stsSigner, now: () => t, random: () => 0.5 })
    for (let i = 0; i < 3; i++) await expect(creds()).rejects.toMatchObject({ code: 'AccessDenied' })
    expect(sts.seen).toHaveLength(1)
    t += FAILURE_CACHE_MS + FAILURE_CACHE_MS / 2 - 1
    await expect(creds()).rejects.toMatchObject({ code: 'AccessDenied' })
    expect(sts.seen).toHaveLength(1)
    t += 2
    fail = false
    await expect(creds()).resolves.toMatchObject({ accessKeyId: 'ASIAEXAMPLE' })
    expect(sts.seen).toHaveLength(2)
  })

  it('signers and credential caches of Accounts no longer in the document are dropped (N9)', async () => {
    const t = Date.parse('2026-12-20T00:00:00Z')
    const sts = await fakeSts(() => ({ status: 200, body: okXml(new Date(t + 3600_000).toISOString()) }))
    const signers = createAccountSigners({ region: REGION, homeAccountId: HOME, stsUrl: sts.url, now: () => t,
      credentials: async () => ({ accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'task-secret' }) })
    const choice = { code: 'b', region: REGION, account: bWest }
    const sign = () => signers.signerFor(choice, 'bedrock').sign({ method: 'POST', url: new URL(`https://bedrock-runtime.${REGION}.amazonaws.com/x`), headers: {}, body: Buffer.from('{}') })
    await sign(); await sign()
    expect(sts.seen).toHaveLength(1)
    signers.retain?.([bWest])
    await sign()
    expect(sts.seen).toHaveLength(1)
    signers.retain?.([])
    await sign()
    expect(sts.seen).toHaveLength(2)
    // An edited ExternalId is a new key: the old one is pruned.
    signers.retain?.([{ ...bWest, externalId: 'ext-SECRET-0002' }])
    await sign()
    expect(sts.seen).toHaveLength(3)
  })

  it('an STS error surfaces as its code only (never the message, never the ExternalId)', async () => {
    const sts = await fakeSts(() => ({ status: 403, body: '<ErrorResponse><Error><Code>AccessDenied</Code><Message>role ext-SECRET-0001 denied</Message></Error></ErrorResponse>' }))
    const err = await assumeRoleCredentials(bWest, { stsUrl: sts.url, stsSigner })().catch((e) => e)
    expect(err).toBeInstanceOf(AccountCredentialsError)
    expect(err.message).toBe('account credentials: AccessDenied')
  })
})

describe('the Account that serves a request', () => {
  const c = catalogWithEast()
  it('weight 0 moves to an enabled Account listing the model; Home serves as a fallback; other-Region models need an Account', () => {
    const sol = findModel(c, 'global.openai.gpt-6.1-sol')
    const pick = (model: string, entry: ModelPrice | undefined, section: Parameters<typeof chooseAccount>[0]['section']) =>
      chooseAccount({ model, entry, section, deployRegion: REGION, cooldowns: new Cooldowns(), random: () => 0 })?.choice
    expect(pick('global.openai.gpt-6.1-sol', sol, undefined)).toEqual({ code: 'home', region: REGION })
    expect(pick('global.openai.gpt-6.1-sol', sol, { homeWeight: 0, accounts: [bWest] })).toMatchObject({ code: 'b', region: REGION })
    expect(pick('global.openai.gpt-6.1-sol', sol, { homeWeight: 0, accounts: [{ ...bWest, enabled: false }] })).toEqual({ code: 'home', region: REGION, fallback: true })
    expect(pick(ASTRA3, findModel(c, ASTRA3), undefined)).toBeUndefined()
    expect(pick(ASTRA3, findModel(c, ASTRA3), { accounts: [homeEast] })).toMatchObject({ code: 'home-use1', region: EAST })
  })
  it('a model without a catalog entry is served by the Home account, with or without Accounts (S1)', () => {
    expect(pickAccount('global.anthropic.claude-gone-1', undefined, undefined, REGION)).toEqual({ code: 'home', region: REGION })
    expect(pickAccount('global.anthropic.claude-gone-1', undefined, { homeWeight: 0, accounts: [{ ...bWest, models: ['global.anthropic.claude-gone-1'] }] }, REGION))
      .toEqual({ code: 'home', region: REGION, fallback: true })
  })
  it('an Account skips a model the catalog no longer offers in its Region (S2)', () => {
    const astra = findModel(c, ASTRA3)!
    expect(accountServes(homeEast, ASTRA3, astra, REGION)).toBe(true)
    expect(accountServes(homeEast, ASTRA3, { ...astra, regions: [REGION] }, REGION)).toBe(false)
    expect(accountServes(homeEast, ASTRA3, undefined, REGION)).toBe(false)
    expect(pickAccount(ASTRA3, { ...astra, regions: [REGION, 'eu-west-1'] }, { homeWeight: 0, accounts: [homeEast] }, REGION)).toEqual({ code: 'home', region: REGION, fallback: true })
  })

  async function setup(accounts: unknown, more: Partial<RouterDeps> = {}) {
    const runtime = await startFakeBedrock((r) => compatReply(r.path.endsWith('/responses') ? 'openai-responses' : 'openai-chat', r.json))
    const east = await startFakeMantle({ [ASTRA3]: '/openai/v1' })
    const signed: string[] = []
    const accountSigners: AccountSigners = { signerFor: (choice, service) => ({ async sign({ headers }) { signed.push(`${choice.code}:${choice.region}:${service}`); return { ...headers, authorization: `FAKE ${choice.code} ${service}` } } }) }
    let rt: RuntimeRef | undefined
    const router = await startRouter(runtime.url, { catalog: catalogWithEast(), policy: policy(),
      deps: { accountSigners, mantleUpstreamFor: (r) => { if (r !== EAST) throw new Error(r); return east.url }, ...more },
      runtime: ({ catalog, store, sink, policy: p }) => { rt = createRuntime(bakedDocument(p), { catalog, store, sink, buildAssessor: () => ({ ok: true }), accounts: ACTX }); return rt } })
    cleanups.push(runtime.close, east.close, router.close)
    if (accounts !== undefined) expect(rt!.applyDocument(doc(accounts)).outcome).toBe('applied')
    return { runtime, east, router, signed }
  }
  const post = (url: string, model: string, session: string) => fetch(`${url}/v1/chat/completions`, { method: 'POST',
    headers: { 'content-type': 'application/json', ...hopHeaders(), 'x-session-id': session }, body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hi' }] }) })

  it('a us-east-1 Mantle model goes through the Home AWS account in us-east-1, signed for that Region', async () => {
    const { runtime, east, router, signed } = await setup({ accounts: [homeEast] })
    const res = await post(router.url, ASTRA3, 's1')
    expect(res.status, await res.text()).toBe(200)
    expect(east.requests.map((r) => [r.path, r.headers.authorization])).toEqual([['/openai/v1/chat/completions', 'FAKE home-use1 bedrock-mantle']])
    expect(runtime.requests).toHaveLength(0)
    expect(signed).toEqual([`home-use1:${EAST}:bedrock-mantle`])
    await waitForLogs(router, 2)
    const reqs = router.logs.filter((l) => 'status' in l)
    expect(reqs[0]).toMatchObject({ status: 200, account: 'home-use1', bedrockService: 'mantle' })
    expect(JSON.stringify(router.logs)).not.toMatch(/111111111111|222222222222|ext-SECRET|llmar-bedrock-invoke/)
    expect(router.logs.find((l) => l.kind === 'config')).toMatchObject({ accounts: ['home-use1'] })
  })

  it('Home at weight 0: a runtime model goes to account B with its signer; without any Account a Mantle-only model is 503 no-account', async () => {
    const { runtime, router, signed } = await setup({ homeWeight: 0, accounts: [bWest] })
    expect((await post(router.url, 'global.openai.gpt-6.1-sol', 's2')).status).toBe(200)
    expect(runtime.requests[0]?.headers.authorization).toBe('FAKE b bedrock')
    expect(signed).toEqual([`b:${REGION}:bedrock`])
    const none = await post(router.url, ASTRA3, 's3')
    expect(none.status).toBe(503)
    expect(await none.json()).toMatchObject({ code: 'no-account' })
    await waitForLogs(router, 3)
    expect(router.logs.filter((l) => 'status' in l).map((l) => l.account ?? l.reason)).toEqual(['b', 'no-account'])
    expect(JSON.stringify(router.logs)).not.toMatch(/111111111111|222222222222|ext-SECRET|llmar-bedrock-invoke/)
  })

  it('a failed AssumeRole cools the Account (access, alert line) and the request is retried on the Home account', async () => {
    const runtime = await startFakeBedrock((r) => compatReply('openai-chat', r.json))
    const accountSigners: AccountSigners = { signerFor: () => ({ async sign() { throw new AccountCredentialsError('AccessDenied') } }) }
    let rt: RuntimeRef | undefined
    const router = await startRouter(runtime.url, { catalog: catalogWithEast(), policy: policy(), deps: { accountSigners },
      runtime: ({ catalog, store, sink, policy: p }) => { rt = createRuntime(bakedDocument(p), { catalog, store, sink, buildAssessor: () => ({ ok: true }), accounts: ACTX }); return rt } })
    cleanups.push(runtime.close, router.close)
    expect(rt!.applyDocument(doc({ homeWeight: 0, accounts: [bWest] })).outcome).toBe('applied')
    const res = await post(router.url, 'global.openai.gpt-6.1-sol', 's4')
    expect(res.status).toBe(200)
    expect(runtime.requests.map((r) => r.headers.authorization)).toEqual(['AWS4-HMAC-SHA256 FAKE-SIG'])
    await waitForLogs(router, 3)
    expect(router.logs.find((l) => 'status' in l)).toMatchObject({ status: 200, account: 'home', accountError: 'AccessDenied',
      accountRetries: [{ from: 'b', to: 'home', status: 'account-credentials', code: 'assume-role' }] })
    expect(router.logs.find((l) => l.kind === 'account-access')).toMatchObject({ account: 'b', model: 'global.openai.gpt-6.1-sol', reason: 'assume-role', cooldownMs: 600_000 })
    expect(JSON.stringify(router.logs)).not.toMatch(/111111111111|222222222222|ext-SECRET|llmar-bedrock-invoke/)
  })

  it('a failed AssumeRole with no other Account is a 502 with the STS error code on the log line', async () => {
    const runtime = await startFakeBedrock((r) => compatReply('openai-chat', r.json))
    const east = await startFakeMantle({ [ASTRA3]: '/openai/v1' })
    const accountSigners: AccountSigners = { signerFor: () => ({ async sign() { throw new AccountCredentialsError('AccessDenied') } }) }
    let rt: RuntimeRef | undefined
    const router = await startRouter(runtime.url, { catalog: catalogWithEast(), policy: policy(), deps: { accountSigners, mantleUpstreamFor: () => east.url },
      runtime: ({ catalog, store, sink, policy: p }) => { rt = createRuntime(bakedDocument(p), { catalog, store, sink, buildAssessor: () => ({ ok: true }), accounts: ACTX }); return rt } })
    cleanups.push(runtime.close, east.close, router.close)
    expect(rt!.applyDocument(doc({ accounts: [homeEast] })).outcome).toBe('applied')
    const res = await post(router.url, ASTRA3, 's5')
    expect(res.status).toBe(502)
    expect(east.requests).toHaveLength(0)
    const [line] = await waitForRequests(router, 1)
    expect(line).toMatchObject({ status: 502, account: 'home-use1', accountError: 'AccessDenied', reason: 'upstream-account-credentials' })
    // The model's only Account is never cooled, so no alert line (review S1); the failure is not the model's (S7).
    expect(router.logs.some((l) => l.kind === 'account-access')).toBe(false)
    expect((await rt!.current().engine.decide(rt!.current().engine.summarize('openai-chat', { model: ASTRA3, messages: [{ role: 'user', content: 'hi' }] }, { 'x-session-id': 's5' }, Date.now()))).reason).not.toMatch(/^failover/)
  })

  it('a stale Account model does not hold back new catalogs: applied with a warning, the model skipped (S2)', async () => {
    const runtime = await startFakeBedrock((r) => compatReply('openai-chat', r.json))
    let rt: RuntimeRef | undefined
    const router = await startRouter(runtime.url, { catalog: catalogWithEast(), policy: policy(), deps: { mantleUpstreamFor: () => runtime.url },
      runtime: ({ catalog, store, sink, policy: p }) => { rt = createRuntime(bakedDocument(p), { catalog, store, sink, buildAssessor: () => ({ ok: true }), accounts: ACTX }); return rt } })
    cleanups.push(runtime.close, router.close)
    expect(rt!.applyDocument(doc({ accounts: [homeEast] })).outcome).toBe('applied')
    // us-east-1 stops listing Astra 3 (the deploy Region lists it now): the Account's Region no longer offers it.
    const next = catalogWithEast()
    next.version = `${next.version}.2`
    next.models = next.models.map((m) => (m.modelId === ASTRA3 ? { ...m, regions: [REGION] } : m))
    const applied = rt!.applyCatalog(next)
    expect(applied.outcome, JSON.stringify(applied)).toBe('applied')
    expect(rt!.current().catalog.version).toBe(next.version)
    // The console still refuses the document as it stands (strict mode).
    const strict = validateConfigDocument(doc({ accounts: [homeEast] }), next, { accounts: ACTX })
    expect(strict.ok ? [] : strict.issues).toEqual([`accounts.accounts[0] (home-use1).models: '${ASTRA3}' is not offered in ${EAST}`])
    const warn = validateConfigDocument(doc({ accounts: [homeEast] }), next, { accounts: ACTX, unknownPolicyKeys: 'warn' })
    expect(warn.ok && warn.warnings).toEqual([`accounts.accounts[0] (home-use1).models: '${ASTRA3}' is not offered in ${EAST} (skipped for this Account)`])
    // The router serves Astra 3 from the Home account now, not through the stale Account.
    expect(pickAccount(ASTRA3, findModel(rt!.current().catalog, ASTRA3), rt!.current().document.accounts, REGION)).toEqual({ code: 'home', region: REGION })
  })
})

describe('the private path to another Region\'s bedrock-mantle (fail closed, B1)', () => {
  it('inCidr', () => {
    expect(inCidr('10.91.0.5', '10.91.0.0/24')).toBe(true)
    expect(inCidr('10.91.1.5', '10.91.0.0/24')).toBe(false)
    expect(inCidr('3.5.1.2', '10.91.0.0/24')).toBe(false)
    expect(inCidr('2600:1f18::1', '10.91.0.0/24')).toBe(false)
    expect(inCidr('10.91.0.5', 'bad')).toBe(false)
  })
  it('every address inside the Region\'s CIDR, else refused with one alert line per change; re-checked after 30 s', async () => {
    let t = 0
    let addrs = ['3.5.1.2']
    const lookups: string[] = []
    const alerts: Array<Record<string, unknown>> = []
    const pp = createPrivatePath({ cidrs: { [EAST]: '10.91.0.0/24' }, now: () => t, alert: (l) => alerts.push(l), lookup: async (h) => { lookups.push(h); return addrs } })
    expect(await pp.ok(EAST)).toBe(false)
    expect(await pp.ok(EAST)).toBe(false)
    expect(lookups).toEqual(['bedrock-mantle.us-east-1.api.aws'])
    expect(alerts).toEqual([{ kind: 'account-private-path', region: EAST, reason: 'outside-cidr', cooldownMs: 30_000 }])
    addrs = ['10.91.0.5', '10.91.0.77']
    t += 29_999
    expect(await pp.ok(EAST)).toBe(false)
    t += 1
    expect(await pp.ok(EAST)).toBe(true)
    expect(alerts.at(-1)).toEqual({ kind: 'account-private-path', region: EAST, reason: 'restored' })
    addrs = ['10.91.0.5', '3.5.1.2'] // one public address is enough to refuse
    t += 30_000
    expect(await pp.ok(EAST)).toBe(false)
    expect(await createPrivatePath({ cidrs: {}, lookup: async () => ['10.91.0.5'] }).ok(EAST)).toBe(false) // no CIDR: refused
    expect(await createPrivatePath({ cidrs: { [EAST]: '10.91.0.0/24' }, lookup: async () => { throw new Error('ENOTFOUND') } }).ok(EAST)).toBe(false)
  })
  it('the router answers 503 no-private-path and calls nothing while the name resolves publicly', async () => {
    let addrs = ['3.5.1.2']
    const runtime = await startFakeBedrock((r) => compatReply('openai-chat', r.json))
    const east = await startFakeMantle({ [ASTRA3]: '/openai/v1' })
    const accountSigners: AccountSigners = { signerFor: (choice, service) => ({ async sign({ headers }) { return { ...headers, authorization: `FAKE ${choice.code} ${service}` } } }) }
    let t = 0
    const lines: string[] = []
    const privatePath = createPrivatePath({ cidrs: { [EAST]: '10.91.0.0/24' }, now: () => t, lookup: async () => addrs, alert: (l) => lines.push(JSON.stringify(l)) })
    let rt: RuntimeRef | undefined
    const router = await startRouter(runtime.url, { catalog: catalogWithEast(), policy: policy(), deps: { accountSigners, mantleUpstreamFor: () => east.url, privatePath },
      runtime: ({ catalog, store, sink, policy: p }) => { rt = createRuntime(bakedDocument(p), { catalog, store, sink, buildAssessor: () => ({ ok: true }), accounts: ACTX }); return rt } })
    cleanups.push(runtime.close, east.close, router.close)
    expect(rt!.applyDocument(doc({ accounts: [homeEast] })).outcome).toBe('applied')
    const post = () => fetch(`${router.url}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', ...hopHeaders(), 'x-session-id': 'pp' },
      body: JSON.stringify({ model: ASTRA3, messages: [{ role: 'user', content: 'hi' }] }) })
    const res = await post()
    expect(res.status).toBe(503)
    expect(await res.json()).toMatchObject({ code: 'no-private-path' })
    expect(east.requests).toHaveLength(0)
    expect(lines.map((l) => JSON.parse(l))).toEqual([{ kind: 'account-private-path', region: EAST, reason: 'outside-cidr', cooldownMs: 30_000 }])
    await waitForLogs(router, 2)
    expect(router.logs.find((l) => 'status' in l)).toMatchObject({ status: 503, account: 'home-use1', reason: 'no-private-path' })
    addrs = ['10.91.0.9']
    t += 30_000
    expect((await post()).status).toBe(200)
    expect(east.requests).toHaveLength(1)
  })
})
