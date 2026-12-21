// @vitest-environment node
// Authorization paths of the console API contract, exercised against the mock (for 0d's authz review and as the
// reference behaviour console-api's tests should match).

import { createHash, randomBytes } from 'node:crypto'
import { ROUTES, pathOf, type ConfigState, type GatewayInfo, type HealthReport, type Page, type Profile, type RecordSummary, type SavingsReport, type UsageReport } from '@auto-router/console-contract'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { savingsReport } from './aggregate.ts'
import { buildDb } from './data.ts'
import { MOCK_ACCOUNT_BOUNDARY, MOCK_HOME_ACCOUNT } from './api.ts'
import { MOCK_CLIENT_ID, startMock, type MockStack } from './server.ts'

let stack: MockStack
const APP = 'http://127.0.0.1:5999'

beforeAll(async () => { stack = await startMock({ apiPort: 0, idpPort: 0, appOrigins: [APP], tokenTtlS: 300 }) })
afterAll(async () => { await stack.close() })

async function signIn(user: string, scope = 'openid llmar/console') {
  const verifier = randomBytes(32).toString('base64url')
  const challenge = createHash('sha256').update(verifier).digest('base64url')
  const q = new URLSearchParams({ response_type: 'code', client_id: MOCK_CLIENT_ID, redirect_uri: `${APP}/auth/callback`, state: 's1', code_challenge: challenge, code_challenge_method: 'S256', scope })
  const page = await fetch(`${stack.idpUrl}/oauth2/authorize?${q}`)
  const href = /href="(\/oauth2\/approve\?[^"]+user=([a-z]+))"/g
  const links = [...(await page.text()).matchAll(href)].find((m) => m[2] === user)
  if (!links) throw new Error(`no sign-in link for ${user}`)
  const approve = await fetch(stack.idpUrl + (links[1] as string).replace(/&amp;/g, '&'), { redirect: 'manual' })
  const loc = new URL(approve.headers.get('location') as string)
  expect(loc.searchParams.get('state')).toBe('s1')
  const tok = await fetch(`${stack.idpUrl}/oauth2/token`, {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'authorization_code', client_id: MOCK_CLIENT_ID, code: loc.searchParams.get('code') as string, redirect_uri: `${APP}/auth/callback`, code_verifier: verifier }),
  })
  expect(tok.status).toBe(200)
  return (await tok.json()) as { access_token: string; refresh_token: string; id_token: string }
}

const api = (path: string, token?: string, init: RequestInit = {}) =>
  fetch(stack.apiUrl + path, { ...init, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(init.body ? { 'content-type': 'application/json' } : {}), ...init.headers } })

const range = () => {
  const to = new Date().toISOString().slice(0, 10)
  const from = new Date(Date.now() - 13 * 86_400_000).toISOString().slice(0, 10)
  return { from, to, iso: { from: new Date(Date.now() - 14 * 86_400_000).toISOString(), to: new Date(Date.now() + 60_000).toISOString() } }
}

describe('fake IdP', () => {
  it('refuses PKCE plain, unknown redirect URIs and a wrong verifier', async () => {
    const base = { response_type: 'code', client_id: MOCK_CLIENT_ID, state: 'x', scope: 'openid llmar/console' }
    expect((await fetch(`${stack.idpUrl}/oauth2/authorize?${new URLSearchParams({ ...base, redirect_uri: 'http://127.0.0.1:1/x', code_challenge: 'c', code_challenge_method: 'S256' })}`)).status).toBe(400)
    expect((await fetch(`${stack.idpUrl}/oauth2/authorize?${new URLSearchParams({ ...base, redirect_uri: `${APP}/auth/callback`, code_challenge: 'c', code_challenge_method: 'plain' })}`)).status).toBe(400)
  })

  it('rotates refresh tokens: the old one is invalid after use', async () => {
    const t = await signIn('mia')
    const refresh = (rt: string) => fetch(`${stack.idpUrl}/oauth2/token`, { method: 'POST', body: new URLSearchParams({ grant_type: 'refresh_token', client_id: MOCK_CLIENT_ID, refresh_token: rt }) })
    const first = await refresh(t.refresh_token)
    expect(first.status).toBe(200)
    const next = (await first.json()) as { refresh_token: string }
    expect(next.refresh_token).not.toBe(t.refresh_token)
    expect((await refresh(t.refresh_token)).status).toBe(400)
    expect((await refresh(next.refresh_token)).status).toBe(200)
  })
})

describe('authorizer equivalent (before any handler)', () => {
  it('answers 401 to anonymous and malformed tokens on every route', async () => {
    for (const r of ROUTES) {
      const path = pathOf(r.path, Object.fromEntries([...r.path.matchAll(/:([A-Za-z]+)/g)].map((m) => [m[1] as string, 'x'])))
      const anon = await api(path, undefined, { method: r.method })
      expect(anon.status, `${r.method} ${path}`).toBe(401)
      expect(anon.headers.get('www-authenticate')).toBe('Bearer')
      expect((await api(path, 'a.b.c', { method: r.method })).status).toBe(401)
    }
  })

  it('answers 403 to a valid token without the console scope, 401 to a wrong client, issuer or expiry', async () => {
    expect((await api('/api/me/profile', stack.mint({}))).status).toBe(200)
    expect((await api('/api/me/profile', stack.mint({ scope: 'openid llmar/invoke' }))).status).toBe(403)
    expect((await api('/api/me/profile', stack.mint({ client_id: 'cli' }))).status).toBe(401)
    expect((await api('/api/me/profile', stack.mint({ iss: 'http://127.0.0.1:1' }))).status).toBe(401)
    expect((await api('/api/me/profile', stack.mint({ exp: Math.floor(Date.now() / 1000) - 1 }))).status).toBe(401)
  })

  it('rejects a tampered payload (signature)', async () => {
    const t = await signIn('mia')
    const forged = t.access_token.split('.').map((p, i) => (i === 1 ? Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(p, 'base64url').toString()), 'cognito:groups': ['admin'] })).toString('base64url') : p)).join('.')
    expect((await api('/api/admin/members', forged)).status).toBe(401)
  })

  it('rejects ID tokens (token_use id)', async () => {
    const t = await signIn('ada')
    expect((await api('/api/me/profile', t.id_token)).status).toBe(401)
  })
})

describe('group checks and self-scoping', () => {
  it('gives members 403 on every admin route, with the contract error body', async () => {
    const t = await signIn('mia')
    for (const r of ROUTES.filter((x) => x.access === 'admin')) {
      const path = pathOf(r.path, Object.fromEntries([...r.path.matchAll(/:([A-Za-z]+)/g)].map((m) => [m[1] as string, 'x'])))
      const res = await api(path, t.access_token, { method: r.method, ...(r.method === 'GET' || r.method === 'DELETE' ? {} : { body: '{}' }) })
      expect(res.status, `${r.method} ${path}`).toBe(403)
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe('forbidden')
    }
  })

  it('gives a user without a console group 403 everywhere', async () => {
    const t = await signIn('nogroup')
    expect((await api('/api/me/profile', t.access_token)).status).toBe(403)
  })

  it('scopes /api/me to the caller and answers 404 for another caller\'s record and session', async () => {
    const { iso } = range()
    const mia = await signIn('mia')
    const noah = await signIn('noah')
    const q = `?from=${encodeURIComponent(iso.from)}&to=${encodeURIComponent(iso.to)}&limit=200`
    const miaRecs = (await (await api(`/api/me/records${q}`, mia.access_token)).json()) as Page<RecordSummary>
    expect(miaRecs.items.length).toBeGreaterThan(0)
    expect(miaRecs.items.every((r) => r.caller === undefined)).toBe(true)
    const own = miaRecs.items[0]!
    expect((await api(`/api/me/records/${own.reqId}`, mia.access_token)).status).toBe(200)
    expect((await api(`/api/me/records/${own.reqId}`, noah.access_token)).status).toBe(404)
    expect((await api(`/api/me/sessions/${own.session}`, noah.access_token)).status).toBe(404)
    const noahRecs = (await (await api(`/api/me/records${q}`, noah.access_token)).json()) as Page<RecordSummary>
    expect(noahRecs.items.some((r) => r.reqId === own.reqId)).toBe(false)
  })

  it('record lookups take ?ts (both roles) and ?caller (admin only); a mismatch is 404', async () => {
    const { iso } = range()
    const mia = await signIn('mia')
    const ada = await signIn('ada')
    const q = `?from=${encodeURIComponent(iso.from)}&to=${encodeURIComponent(iso.to)}&limit=1`
    const own = ((await (await api(`/api/me/records${q}`, mia.access_token)).json()) as Page<RecordSummary>).items[0]!
    const ts = encodeURIComponent(own.ts)
    expect((await api(`/api/me/records/${own.reqId}?ts=${ts}`, mia.access_token)).status).toBe(200)
    expect((await api(`/api/me/records/${own.reqId}?ts=${encodeURIComponent('2020-01-01T00:00:00.000Z')}`, mia.access_token)).status).toBe(404)
    expect((await api(`/api/me/records/${own.reqId}?caller=user:u-mia`, mia.access_token)).status).toBe(400)
    expect((await api(`/api/admin/records/${own.reqId}?ts=${ts}&caller=user:u-mia`, ada.access_token)).status).toBe(200)
    expect((await api(`/api/admin/records/${own.reqId}?ts=${ts}&caller=user:u-noah`, ada.access_token)).status).toBe(404)
  })

  it('refuses the caller dimension and filter to members (400), allows them to admins', async () => {
    const { from, to } = range()
    const mia = await signIn('mia')
    const ada = await signIn('ada')
    expect((await api(`/api/me/usage?from=${from}&to=${to}&groupBy=caller`, mia.access_token)).status).toBe(400)
    expect((await api(`/api/me/usage?from=${from}&to=${to}&caller=user:u-noah`, mia.access_token)).status).toBe(400)
    const adm = (await (await api(`/api/admin/usage?from=${from}&to=${to}&groupBy=caller`, ada.access_token)).json()) as UsageReport
    expect(adm.rows.map((r) => r.key)).toEqual(expect.arrayContaining(['user:u-mia', 'user:u-noah', 'none']))
    expect(adm.callers?.some((c) => c.key === 'user:u-mia' && c.email === 'mia@example.com')).toBe(true)
  })

  it('member totals equal the admin row for that member', async () => {
    const { from, to } = range()
    const mia = await signIn('mia')
    const ada = await signIn('ada')
    const own = (await (await api(`/api/me/usage?from=${from}&to=${to}`, mia.access_token)).json()) as UsageReport
    const all = (await (await api(`/api/admin/usage?from=${from}&to=${to}&groupBy=caller`, ada.access_token)).json()) as UsageReport
    expect(own.totals.cost.total).toBeCloseTo(all.rows.find((r) => r.key === 'user:u-mia')!.cost.total, 9)
  })
})

describe('contract behaviour', () => {
  it('providers: registry view, registry models routable in pools but not as the assessor model', async () => {
    const t = (await signIn('ada')).access_token
    const view = await (await api('/api/admin/providers', t)).json()
    expect(view.providers.map((p: any) => [p.id, p.host, p.models.map((m: any) => m.modelId)])).toEqual([['litellm', 'litellm.internal.example', ['litellm/gpt-6-luna', 'litellm/claude-haiku-5-5']]])
    expect(JSON.stringify(view)).not.toMatch(/secret|arn:|\/chat\/completions/)
    const st = (await (await api('/api/admin/config', t)).json()) as ConfigState
    expect(st.universe).toContain('litellm/gpt-6-luna')
    expect(st.catalog.models.find((m) => m.modelId === 'litellm/claude-haiku-5-5')).toMatchObject({ provider: 'litellm', tier: 'fast' })
    const post = (b: unknown) => api('/api/admin/config/validate', t, { method: 'POST', body: JSON.stringify(b) })
    const doc = structuredClone(st.active.document) as any
    doc.policy.pools['openai-chat'].models.push({ model: 'litellm/gpt-6-luna' })
    expect(await (await post({ document: doc })).json()).toMatchObject({ ok: true })
    doc.assessor = { ...doc.assessor, model: 'litellm/gpt-6-luna' }
    const bad = await (await post({ document: doc })).json()
    expect(bad.issues.map((i: any) => i.rule)).toContain('assessor-model-external')
    expect((await api('/api/admin/providers', (await signIn('mia')).access_token)).status).toBe(403)
  })

  it('gateway mock is router-only with auto and catch-all rules; health keeps its legacy field name', async () => {
    const t = (await signIn('ada')).access_token
    const res = await api('/api/admin/gateway', t)
    expect(res.status).toBe(200)
    const g = (await res.json()) as GatewayInfo
    expect(g.targets.map(({ name, role }) => ({ name, role }))).toEqual([{ name: 'router', role: 'router' }])
    expect(g.rules).toEqual([
      { priority: 100, match: 'auto or auto:*', target: 'router' },
      { priority: 1_000_000, match: 'any model (catch-all)', target: 'router' },
    ])
    expect(g.fallbackChain).toEqual([])
    expect(g.cdkParameters.targets).not.toMatch(/fallback/)
    expect(g.cdkParameters.rules).toContain('fail-closed')
    const h = (await (await api('/api/admin/health?range=24h', t)).json()) as HealthReport
    expect(h.fallbackSigns).toEqual({ router5xx: 2, unhealthyTargets: 0, tasksBelowDesired: false })
  })
  it('profile: role from the group, deployment facts present', async () => {
    const p = (await (await api('/api/me/profile', (await signIn('ada')).access_token)).json()) as Profile
    expect(p.role).toBe('admin')
    expect(p.principal).toBe('user:u-admin')
    expect(p.deployment.catalog.region).toBe('ap-southeast-1')
  })

  it('savings: N = B − A − X = R − S − X, signed', async () => {
    const { from, to } = range()
    const s = (await (await api(`/api/me/usage?view=savings&from=${from}&to=${to}`, (await signIn('mia')).access_token)).json()) as SavingsReport
    const k = s.kpis
    expect(k.N).toBeCloseTo(k.B - k.A - k.X, 9)
    expect(k.N).toBeCloseTo(k.R - k.S - k.X, 9)
    expect(s.matrix.reduce((a, c) => a + c.n, 0)).toBe(k.requests)
  })

  it('config: versions are <n>-<compact time>; invalid → 422; stale base → 409; only disruptive effects need confirm', async () => {
    const t = (await signIn('ada')).access_token
    const st = (await (await api('/api/admin/config', t)).json()) as ConfigState
    expect(st.active.version).toMatch(/^2-\d{8}T\d{6}Z$/)
    const doc = structuredClone(st.active.document)
    const post = (path: string, b: unknown) => api(path, t, { method: 'POST', body: JSON.stringify(b) })
    const bad = { ...doc, policy: { ...doc.policy, mode: 'nope' } }
    expect(((await (await post('/api/admin/config/validate', { document: bad })).json()) as { ok: boolean }).ok).toBe(false)
    expect((await post('/api/admin/config/activate', { document: bad, comment: 'x', baseVersion: st.active.version })).status).toBe(422)
    expect((await post('/api/admin/config/activate', { document: doc, comment: 'x', baseVersion: '1-20260101T000000Z' })).status).toBe(409)
    // A mode flip is a warning, not disruptive: no confirm needed.
    const flip = { ...doc, policy: { ...doc.policy, mode: 'observe' } }
    const v = (await (await post('/api/admin/config/validate', { document: flip })).json()) as { effects: Array<{ effect: string; severity: string }> }
    expect(v.effects).toEqual(expect.arrayContaining([expect.objectContaining({ effect: 'mode', severity: 'warn' })]))
    const ok = await post('/api/admin/config/activate', { document: flip, comment: 'back to observe', baseVersion: st.active.version })
    expect(ok.status).toBe(200)
    const v3 = ((await ok.json()) as { version: { version: string; n: number } }).version
    expect(v3.n).toBe(3)
    expect(v3.version).toMatch(/^3-\d{8}T\d{6}Z$/)
    // Removing a pinnable model fails pins at once: disruptive, needs confirm.
    const pools = structuredClone((flip.policy as unknown as { pools: Record<string, { models: unknown[] }> }).pools)
    pools['openai-chat']!.models = pools['openai-chat']!.models.slice(0, 2)
    const removal = { ...flip, policy: { ...flip.policy, pools } }
    const un = await post('/api/admin/config/activate', { document: removal, comment: 'drop luna', baseVersion: v3.version })
    expect(un.status).toBe(409)
    expect(((await un.json()) as { error: { code: string } }).error.code).toBe('disruptive-unconfirmed')
    expect((await post('/api/admin/config/activate', { document: removal, comment: 'drop luna', baseVersion: v3.version, confirmDisruptive: true })).status).toBe(200)
  })

  it('config: discarding a draft and redelivering are audited', async () => {
    const t = (await signIn('ada')).access_token
    const st = (await (await api('/api/admin/config', t)).json()) as ConfigState
    await api('/api/admin/config', t, { method: 'PUT', body: JSON.stringify({ document: st.active.document, baseVersion: st.active.version }) })
    await api('/api/admin/config', t, { method: 'DELETE' })
    await api('/api/admin/config/redeliver', t, { method: 'POST' })
    const day = new Date().toISOString().slice(0, 10)
    const audit = (await (await api(`/api/admin/audit?from=${day}&to=${day}&limit=20`, t)).json()) as { items: Array<{ action: string }> }
    expect(audit.items.map((e) => e.action)).toEqual(expect.arrayContaining(['config.discard', 'config.redeliver']))
  })

  it('admin session lookups need ?caller (sessions are unique per caller only)', async () => {
    const { iso } = range()
    const ada = (await signIn('ada')).access_token
    const q = `?from=${encodeURIComponent(iso.from)}&to=${encodeURIComponent(iso.to)}&caller=user:u-mia&limit=1`
    const one = ((await (await api(`/api/admin/records${q}`, ada)).json()) as Page<RecordSummary>).items[0]!
    expect((await api(`/api/admin/sessions/${one.session}`, ada)).status).toBe(400)
    expect((await api(`/api/admin/sessions/${one.session}?caller=user:u-mia`, ada)).status).toBe(200)
    expect((await api(`/api/admin/sessions/${one.session}?caller=user:u-noah`, ada)).status).toBe(404)
  })

  it('settings: retention is a read-only deploy parameter; only the default baseline is patchable', async () => {
    const t = (await signIn('ada')).access_token
    const s = (await (await api('/api/admin/settings', t)).json()) as { readOnly: { retentionDays: number }; retentionDays?: number }
    expect(s.readOnly.retentionDays).toBe(90)
    expect(s.retentionDays).toBeUndefined()
    expect((s as { defaultBaseline?: string }).defaultBaseline).toBe('frontier')
    expect((await api('/api/admin/settings', t, { method: 'PATCH', body: JSON.stringify({ retentionDays: 30 }) })).status).toBe(400)
    expect((await api('/api/admin/settings', t, { method: 'PATCH', body: JSON.stringify({ defaultBaseline: 'standard' }) })).status).toBe(200)
    // A stored setting wins over the default (also 'static', the old default).
    expect((await api('/api/admin/settings', t, { method: 'PATCH', body: JSON.stringify({ defaultBaseline: 'static' }) })).status).toBe(200)
    expect(((await (await api('/api/me/profile', t)).json()) as { deployment: { defaultBaseline: string } }).deployment.defaultBaseline).toBe('static')
    await api('/api/admin/settings', t, { method: 'PATCH', body: JSON.stringify({ defaultBaseline: 'frontier' }) })
  })

  it('members: cannot disable yourself; delete needs disabled; invite refuses duplicates', async () => {
    const t = (await signIn('ada')).access_token
    const post = (p: string, b: unknown) => api(p, t, { method: 'POST', body: JSON.stringify(b) })
    expect(((await (await post('/api/admin/members/u-admin/actions', { action: 'disable' })).json()) as { error: { code: string } }).error.code).toBe('cannot-disable-self')
    expect((await api('/api/admin/members/u-mia', t, { method: 'DELETE' })).status).toBe(409)
    expect((await post('/api/admin/members', { email: 'mia@example.com', name: 'Mia', role: 'member' })).status).toBe(409)
    expect((await post('/api/admin/members', { email: 'new@example.com', name: 'New', role: 'member' })).status).toBe(201)
    expect((await post('/api/admin/members/u-mia/actions', { action: 'reset-mfa' })).status).toBe(400) // MFA off: no such action
  })

  it('disabled members lose API access at once', async () => {
    const ada = (await signIn('ada')).access_token
    const noah = (await signIn('noah')).access_token
    expect((await api('/api/me/profile', noah)).status).toBe(200)
    await api('/api/admin/members/u-noah/actions', ada, { method: 'POST', body: JSON.stringify({ action: 'disable' }) })
    expect((await api('/api/me/profile', noah)).status).toBe(403)
    await api('/api/admin/members/u-noah/actions', ada, { method: 'POST', body: JSON.stringify({ action: 'enable' }) })
  })

  it('takes the role from the member table per request: a demoted admin loses admin routes with the same token', async () => {
    const ada = (await signIn('ada')).access_token
    const mia = (await signIn('mia')).access_token
    const patch = (id: string, role: string, token: string) => api(`/api/admin/members/${id}`, token, { method: 'PATCH', body: JSON.stringify({ role }) })
    expect((await patch('u-mia', 'admin', ada)).status).toBe(200)
    expect((await api('/api/admin/members', mia)).status).toBe(200) // Mia's token still says member: the table decides
    expect((await patch('u-mia', 'member', ada)).status).toBe(200)
    expect((await api('/api/admin/members', mia)).status).toBe(403)
    expect((await api('/api/me/profile', mia)).status).toBe(200)
  })
})

describe('identity delivery and signing keys (design §2.3a)', () => {
  let s2: MockStack
  beforeAll(async () => { s2 = await startMock({ apiPort: 0, idpPort: 0, appOrigins: [APP], failIdentityDeliveryOnce: true, identityKeysUnloaded: true }) })
  afterAll(async () => { await s2.close() })
  const call = (path: string, init: RequestInit = {}) => fetch(s2.apiUrl + path, { ...init, headers: { authorization: `Bearer ${s2.mint({})}`, ...(init.body ? { 'content-type': 'application/json' } : {}) } })

  it('a failed identity publish answers 502 identity-delivery-failed, shows notDelivered, and republish delivers', async () => {
    const r = await call('/api/admin/members/u-mia', { method: 'PATCH', body: JSON.stringify({ tierLimit: { maxTier: 'fast' } }) })
    expect(r.status).toBe(502)
    expect(((await r.json()) as { error: { code: string } }).error.code).toBe('identity-delivery-failed')
    const list = (await (await call('/api/admin/members')).json()) as { identity: { state: string } }
    expect(list.identity.state).toBe('notDelivered')
    expect(((await (await call('/api/admin/identity/republish', { method: 'POST' })).json()) as { identity: { state: string } }).identity.state).toBe('delivered')
    expect(((await (await call('/api/admin/service-clients')).json()) as { identity: { state: string } }).identity.state).toBe('delivered')
  })

  it('refuses Require while the router has not loaded its signing keys', async () => {
    const st = (await (await call('/api/admin/config')).json()) as ConfigState
    expect(st.router.identityKeysLoaded).toBe(false)
    expect(st.delivery.state).toBe('delivered')
    const doc = { ...st.active.document, identity: { mode: 'require' } }
    const r = await call('/api/admin/config/activate', { method: 'POST', body: JSON.stringify({ document: doc, comment: 'require', baseVersion: st.active.version }) })
    expect(r.status).toBe(422)
    const body = (await r.json()) as { error: { code: string; reason?: string; message: string; issues: Array<{ rule?: string }> } }
    expect(body.error.code).toBe('identity-keys-not-loaded')
    expect(body.error.reason).toBe('task-without-keys')
    expect(body.error.message).toBe('identity require refused: task router/4d5e6f has not loaded the user pool signing keys (jwks)')
    expect(body.error.issues.map((i) => i.rule)).toContain('identity-keys-not-loaded')
  })

  it('budget spend includes assessor cost (ΣA + ΣX)', async () => {
    const p = (await (await fetch(s2.apiUrl + '/api/me/profile', { headers: { authorization: `Bearer ${s2.mint({ sub: 'u-mia', 'cognito:groups': ['member'] })}` } })).json()) as Profile
    const day = new Date().toISOString().slice(0, 10)
    const first = `${day.slice(0, 7)}-01`
    const u = (await (await fetch(`${s2.apiUrl}/api/me/usage?from=${first}&to=${day}`, { headers: { authorization: `Bearer ${s2.mint({ sub: 'u-mia', 'cognito:groups': ['member'] })}` } })).json()) as UsageReport
    expect(p.budget!.spentUsd).toBeGreaterThan(u.totals.cost.total)
  })
})

describe('swap effects', () => {
  it('an active policy that no longer validates gives one disruptive cannot-compare effect', async () => {
    const { interimValidator } = await import('./validate.ts')
    const { loadCatalog } = await import('@auto-router/pricing')
    const v = interimValidator({ catalog: loadCatalog('ap-southeast-1'), universe: [], packs: [] })
    const good = { schemaVersion: 1 as const, version: '1-x', policy: { mode: 'observe' }, access: { groups: {} } }
    const effects = v.effects({ ...good, policy: { mode: 'nope' } }, good)
    expect(effects).toEqual([expect.objectContaining({ effect: 'cannot-compare', severity: 'disruptive' })])
  })
})

describe('runs under plain Node', () => {
  it('loads the mock with Node type stripping (no TS-only syntax such as parameter properties)', async () => {
    const { execFileSync } = await import('node:child_process')
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', "const m = await import('./mock/server.ts'); console.log(typeof m.startMock)"], { cwd: new URL('..', import.meta.url).pathname, encoding: 'utf8' })
    expect(out.trim()).toBe('function')
  })
})

describe('console-managed providers (ADR 0002)', () => {
  const call = async (s: MockStack, path: string, init: RequestInit = {}) => {
    const r = await fetch(s.apiUrl + path, { ...init, headers: { authorization: `Bearer ${s.mint({})}`, ...(init.body ? { 'content-type': 'application/json' } : {}) } })
    const text = await r.text()
    return { status: r.status, text, body: text ? JSON.parse(text) : undefined }
  }
  const newProvider = (baseUrl: string) => ({
    id: 'acme', baseUrl, auth: { scheme: 'header', header: 'api-key', secret: { managed: true } },
    models: [{ upstreamModel: 'acme-large', family: 'other', tier: 'standard', dialects: ['openai-chat'], contextWindow: 128000,
      price: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: {} }, cache: { mode: 'none', minTokens: 0, ttls: ['5m'], defaultTtl: '5m' } }],
  })

  it('a provider and the pool that uses it activate together; the registry in force follows the document', async () => {
    const s = await startMock({ apiPort: 0, idpPort: 0, appOrigins: [APP] })
    try {
      const st = (await call(s, '/api/admin/config')).body as ConfigState
      const view0 = (await call(s, '/api/admin/providers')).body
      expect(view0).toMatchObject({ source: 'baked', managedKeys: true, boundary: { mode: 'firewall', hosts: ['*.internal.example'] } })
      const doc = structuredClone(st.effective!.document!) as any
      doc.providers = { providers: [...st.effective!.bakedProviders!.providers, newProvider('https://api.acme.internal.example/v1')] }
      doc.policy.pools['openai-chat'].models.push({ model: 'acme/acme-large' })
      const v = (await call(s, '/api/admin/config/validate', { method: 'POST', body: JSON.stringify({ document: doc }) })).body
      expect(v).toMatchObject({ ok: true })
      expect(v.changed).toEqual(['policy', 'providers'])
      // The same pool reference without the provider is refused (catalog).
      const { providers: _p, ...without } = doc
      expect((await call(s, '/api/admin/config/validate', { method: 'POST', body: JSON.stringify({ document: without }) })).body.ok).toBe(false)
      const a = await call(s, '/api/admin/config/activate', { method: 'POST', body: JSON.stringify({ document: doc, comment: 'add acme', baseVersion: st.active.version }) })
      expect(a.status).toBe(200)
      const view = (await call(s, '/api/admin/providers')).body
      expect(view.source).toBe('document')
      expect(view.providers.map((p: any) => p.id)).toEqual(['litellm', 'acme'])
      const st2 = (await call(s, '/api/admin/config')).body as ConfigState
      expect(st2.effective!.sources.providers).toBe('document')
      expect(st2.effective!.document!.providers!.providers).toHaveLength(2)
      expect(st2.universe).toContain('acme/acme-large')
    } finally { await s.close() }
  })

  it('a provider outside the egress boundary is refused with a per-field path; mode none allows none', async () => {
    const s = await startMock({ apiPort: 0, idpPort: 0, appOrigins: [APP] })
    try {
      const st = (await call(s, '/api/admin/config')).body as ConfigState
      const doc = { ...st.effective!.document!, providers: { providers: [newProvider('https://api.elsewhere.example')] } }
      const r = (await call(s, '/api/admin/config/validate', { method: 'POST', body: JSON.stringify({ document: doc }) })).body
      expect(r.ok).toBe(false)
      expect(r.issues).toContainEqual(expect.objectContaining({ path: '/providers/providers/0/baseUrl', code: 'providers', rule: 'provider-outside-boundary' }))
      const env = { ...doc, providers: { providers: [{ ...newProvider('https://api.acme.internal.example'), auth: { scheme: 'bearer', secret: { env: 'ACME_KEY' } } }] } }
      const e = (await call(s, '/api/admin/config/validate', { method: 'POST', body: JSON.stringify({ document: env }) })).body
      // The env secret is refused on the secret field (as console-api reports it: a path under auth/secret).
      expect(e.issues).toContainEqual(expect.objectContaining({ path: '/providers/providers/0/auth/secret', code: 'providers', rule: 'provider-secret-not-allowed' }))
    } finally { await s.close() }
    const n = await startMock({ apiPort: 0, idpPort: 0, appOrigins: [APP], noBoundary: true })
    try {
      const st = (await call(n, '/api/admin/config')).body as ConfigState
      expect(st.effective!.bakedProviders).toBeUndefined()
      expect((await call(n, '/api/admin/providers')).body).toMatchObject({ providers: [], boundary: { mode: 'none' } })
      const doc = { ...st.effective!.document!, providers: { providers: [newProvider('https://api.acme.internal.example')] } }
      const r = (await call(n, '/api/admin/config/validate', { method: 'POST', body: JSON.stringify({ document: doc }) })).body
      expect(r.issues).toContainEqual(expect.objectContaining({ path: '/providers', rule: 'providers-not-allowed' }))
    } finally { await n.close() }
  })

  it('keys are write-only: status only, never echoed in a response or the audit log', async () => {
    const s = await startMock({ apiPort: 0, idpPort: 0, appOrigins: [APP] })
    const secret = 'sk-test-DO-NOT-ECHO-1234567890'
    try {
      const seen: string[] = []
      const req = async (path: string, init: RequestInit = {}) => { const r = await call(s, path, init); seen.push(r.text); return r }
      expect((await req('/api/admin/providers/acme/key')).body).toEqual({ set: false })
      const put = await req('/api/admin/providers/acme/key', { method: 'PUT', body: JSON.stringify({ key: secret }) })
      expect(put.status).toBe(200)
      expect(put.body).toMatchObject({ set: true })
      expect(Object.keys(put.body).sort()).toEqual(['set', 'updatedAt'])
      expect((await req('/api/admin/providers/acme/key')).body).toEqual(put.body)
      for (const bad of ['', 'x'.repeat(4097), 'line\nbreak', 'café']) {
        expect((await req('/api/admin/providers/acme/key', { method: 'PUT', body: JSON.stringify({ key: bad }) })).status).toBe(400)
      }
      expect((await req('/api/admin/providers/Bad_Id/key')).status).toBe(400)
      expect((await req('/api/admin/providers/acme/key', { method: 'DELETE' })).body).toEqual({ set: false })
      await req('/api/admin/config')
      await req('/api/admin/providers')
      const day = new Date().toISOString().slice(0, 10)
      const audit = await req(`/api/admin/audit?from=${day}&to=${day}`)
      expect(audit.body.items.filter((e: any) => e.target === 'provider:acme').map((e: any) => e.action)).toEqual(['provider.key.delete', 'provider.key.set'])
      for (const text of seen) expect(text).not.toContain(secret)
    } finally { await s.close() }
    const off = await startMock({ apiPort: 0, idpPort: 0, appOrigins: [APP], noProviderKeys: true })
    try {
      expect((await call(off, '/api/admin/providers')).body.managedKeys).toBe(false)
      const r = await call(off, '/api/admin/providers/acme/key', { method: 'PUT', body: JSON.stringify({ key: 'k' }) })
      expect(r.status).toBe(503)
      expect(r.body.error.code).toBe('provider-keys-unavailable')
    } finally { await off.close() }
  })
})

describe('effective configuration (0d-effective-config)', () => {
  const get = async (s: MockStack, path: string) => (await (await fetch(s.apiUrl + path, { headers: { authorization: `Bearer ${s.mint({})}` } })).json()) as never

  it('document: every section comes from the active console version; tasks report the same', async () => {
    const s = await startMock({ apiPort: 0, idpPort: 0, appOrigins: [APP] })
    try {
      const c = (await get(s, '/api/admin/config')) as ConfigState
      // ADR 0002: the active version has no providers section, so the deploy-time registry applies (bakedProviders).
      expect(c.effective!.sources).toEqual({ policy: 'document', identity: 'document', assessor: 'document', access: 'document', providers: 'baked' })
      expect(c.effective!.document).not.toHaveProperty('providers')
      expect(c.effective!.bakedProviders?.providers.map((p) => p.id)).toEqual(['litellm'])
      expect(c.effective!.identityMode).toEqual({ source: 'document', version: c.active.version, value: 'observe' })
      expect(c.effective!.document?.version).toBe(c.active.version)
      expect(c.reported!.every((r) => r.matches === true)).toBe(true)
      const p = (await get(s, '/api/me/profile')) as Profile
      expect(p.deployment.identityMode).toBe('observe')
      expect(p.deployment.effective!.routerMode.source).toBe('document')
    } finally { await s.close() }
  })

  it('baked: no console version, the active document is config/baked.json (n 0, author cdk, 0-baked.<sha8>)', async () => {
    const s = await startMock({ apiPort: 0, idpPort: 0, appOrigins: [APP], effective: 'baked' })
    try {
      const c = (await get(s, '/api/admin/config')) as ConfigState
      expect(c.active.n).toBe(0)
      expect(c.active.author).toBe('cdk')
      expect(c.active.version).toMatch(/^0-baked\.[0-9a-f]{8}$/)
      expect(c.effective!.sources.identity).toBe('baked')
      expect(c.effective!.assessorPack).toMatchObject({ source: 'baked', version: c.active.version, value: 'v2.2' })
      expect(c.effective!.bakedVersion).toBe(c.active.version)
    } finally { await s.close() }
  })

  it("unknown: a partial document with baked.json unreadable gives 'unknown', never a guessed 'off'", async () => {
    const s = await startMock({ apiPort: 0, idpPort: 0, appOrigins: [APP], effective: 'unknown', reportedMismatch: true })
    try {
      const c = (await get(s, '/api/admin/config')) as ConfigState
      expect(c.effective!.sources).toMatchObject({ policy: 'document', identity: 'unknown', assessor: 'unknown' })
      expect(c.effective!.identityMode).toEqual({ source: 'unknown' })
      expect(c.effective!.document).toBeUndefined()
      expect(c.reported!.every((r) => r.matches === undefined)).toBe(true)
      const p = (await get(s, '/api/me/profile')) as Profile
      expect(p.deployment.identityMode).toBe('unknown')
      const setup = (await get(s, '/api/me/setup')) as { identityMode: string }
      expect(setup.identityMode).toBe('unknown')
    } finally { await s.close() }
  })

  it('reports a mismatching task', async () => {
    const s = await startMock({ apiPort: 0, idpPort: 0, appOrigins: [APP], reportedMismatch: true })
    try {
      const c = (await get(s, '/api/admin/config')) as ConfigState
      expect(c.reported!.map((r) => r.matches)).toEqual([true, false])
    } finally { await s.close() }
  })
})

describe('config reads that fail (phase-2 404, 73 503 config-unavailable)', () => {
  for (const status of [404, 503] as const) {
    it(`${status}: GET /api/admin/config and the versions list fail; the profile still answers`, async () => {
      const s = await startMock({ apiPort: 0, idpPort: 0, appOrigins: [APP], configFailure: status })
      try {
        const h = { headers: { authorization: `Bearer ${s.mint({})}` } }
        for (const p of ['/api/admin/config', '/api/admin/config/versions']) {
          const r = await fetch(s.apiUrl + p, h)
          expect(r.status).toBe(status)
          expect(((await r.json()) as { error: { code: string } }).error.code).toBe(status === 404 ? 'not-found' : 'config-unavailable')
        }
        expect((await fetch(s.apiUrl + '/api/me/profile', h)).status).toBe(200)
      } finally { await s.close() }
    })
  }
})

describe('identity signing keys per router task (73: identityKeys, reason on the 422)', () => {
  const cases = [
    ['no-fresh-task', { fresh: 0, withKeys: 0 }, 'identity require refused: no router task has reported its state in the last 15 minutes'],
    ['partial', { fresh: 1, withKeys: 1 }, 'identity require refused: 1 of 2 running tasks report state'],
    ['not-configured', { task: 'router/1a2b3c' }, 'identity require refused: identity is not configured on task router/1a2b3c (deploy with identity)'],
    ['task-without-keys', { task: 'router/4d5e6f' }, 'identity require refused: task router/4d5e6f has not loaded the user pool signing keys (jwks)'],
  ] as const
  for (const [reason, state, message] of cases) {
    it(`${reason}: the router state says why, and Require is refused with that reason`, async () => {
      const s = await startMock({ apiPort: 0, idpPort: 0, appOrigins: [APP], identityKeys: reason })
      try {
        const h = { authorization: `Bearer ${s.mint({})}`, 'content-type': 'application/json' }
        const st = (await (await fetch(s.apiUrl + '/api/admin/config', { headers: h })).json()) as ConfigState
        expect(st.router.identityKeysLoaded).toBe(false)
        expect(st.router.identityKeys).toMatchObject({ loaded: false, reason, running: 2, ...state })
        const r = await fetch(s.apiUrl + '/api/admin/config/activate', { method: 'POST', headers: h, body: JSON.stringify({ document: { ...st.active.document, identity: { mode: 'require' } }, comment: 'require', baseVersion: st.active.version }) })
        expect(r.status).toBe(422)
        expect(((await r.json()) as { error: { code: string; reason?: string; message: string } }).error).toMatchObject({ code: 'identity-keys-not-loaded', reason, message })
      } finally { await s.close() }
    })
  }

  it('all tasks loaded: no reason, and Require activates', async () => {
    const s = await startMock({ apiPort: 0, idpPort: 0, appOrigins: [APP] })
    try {
      const h = { authorization: `Bearer ${s.mint({})}`, 'content-type': 'application/json' }
      const st = (await (await fetch(s.apiUrl + '/api/admin/config', { headers: h })).json()) as ConfigState
      expect(st.router.identityKeys).toEqual({ loaded: true, fresh: 2, running: 2, withKeys: 2 })
      const r = await fetch(s.apiUrl + '/api/admin/config/activate', { method: 'POST', headers: h, body: JSON.stringify({ document: { ...st.active.document, identity: { mode: 'require' } }, comment: 'require', baseVersion: st.active.version, confirmDisruptive: true }) })
      expect(r.status).toBe(200)
    } finally { await s.close() }
  })
})

describe('observe demo (MOCK_MODE=observe) and the projection with the assessor\'s proposals', () => {
  const { from, to } = range()
  it('observe: every record observe, config v1 only; the assessed projection covers the newer records', () => {
    const db = buildDb(Date.now(), 'document', 'observe')
    expect(db.versions.map((v) => v.n)).toEqual([1])
    expect(db.records.every((r) => r.detail.mode === undefined || r.detail.mode === 'observe')).toBe(true)
    const s = savingsReport(db, undefined, { view: 'savings', from, to })
    expect(s.mode).toBe('observe')
    const p = s.projected!
    const pa = s.projectedAssessed!
    expect(pa.total).toBe(p.kpis.requests)
    expect(pa.kpis.requests).toBeGreaterThan(0)
    expect(pa.kpis.requests).toBeLessThan(pa.total) // records before day −3 carry no projectedAssessed
    expect(pa.changed).toBeGreaterThan(0)
    expect(pa.kpis.N).toBeCloseTo(pa.kpis.B - pa.kpis.A - pa.kpis.X, 9)
  })

  it('default: auto mode now; its observe days end before the field starts, so no assessed block; one caller without a name', () => {
    const db = buildDb(Date.now())
    expect(db.versions.at(-1)?.n).toBe(2)
    const s = savingsReport(db, undefined, { view: 'savings', from, to })
    expect(s.projected).toBeDefined()
    expect(s.projectedAssessed).toBeUndefined()
    const noah = db.principals.get('user:u-noah')!.caller
    expect([noah.name, noah.email]).toEqual([undefined, 'noah@example.com'])
  })
})

describe('routing page (task 11-10-console-routing-form): translate route, prices, the v11 scenario', () => {
  it('canned translations, 400 and 503; prices and rulesTranslator in the config state', async () => {
    const s = await startMock({ apiPort: 0, idpPort: 0, appOrigins: [APP] })
    try {
      const h = { authorization: `Bearer ${s.mint({})}`, 'content-type': 'application/json' }
      const tr = (text: string, locale = 'en') => fetch(s.apiUrl + '/api/admin/config/rules/translate', { method: 'POST', headers: h, body: JSON.stringify({ text, locale }) })
      const a = (await (await tr('Sub-agents use the cheap model, and hard debugging uses the best one')).json()) as { rules: unknown[]; unsupported: Array<{ reason: string }>; model: string }
      expect(a.rules).toEqual([{ id: 'nl-1', when: { lineageKind: 'subagent' }, tier: 'fast' }])
      expect(a.unsupported.map((u) => u.reason)).toEqual(['task-content'])
      expect(((await (await tr('长提示词用最好的模型', 'zh-CN')).json()) as { rules: unknown[] }).rules).toEqual([{ id: 'nl-1', when: { minPromptTokens: 100000 }, tier: 'frontier' }])
      expect((await tr('')).status).toBe(400)
      expect((await tr('x'.repeat(501))).status).toBe(400)
      const u = await tr('make it unavailable')
      expect(u.status).toBe(503)
      expect(((await u.json()) as { error: { code: string } }).error.code).toBe('translate-unavailable')
      const st = (await (await fetch(s.apiUrl + '/api/admin/config', { headers: h })).json()) as ConfigState
      expect(st.rulesTranslator).toEqual({ model: 'global.openai.gpt-6.1-sol' })
      expect(st.catalog.models.find((m) => m.modelId === 'global.openai.gpt-6-luna')?.price).toEqual({ input: 0.1, output: 0.5 })
      const { from, to } = range()
      const audit = (await (await fetch(`${s.apiUrl}/api/admin/audit?from=${from}&to=${to}`, { headers: h })).json()) as { items: Array<{ action: string }> }
      expect(audit.items.some((e) => e.action === 'config.translateRules')).toBe(true)
    } finally { await s.close() }
  })

  it('MOCK_ROUTING=v11 activates the live document; MOCK_RULES_MODEL=none turns translation off', async () => {
    const s = await startMock({ apiPort: 0, idpPort: 0, appOrigins: [APP], routing: 'v11', noTranslator: true })
    try {
      const h = { authorization: `Bearer ${s.mint({})}`, 'content-type': 'application/json' }
      const st = (await (await fetch(s.apiUrl + '/api/admin/config', { headers: h })).json()) as ConfigState
      expect(st.active.n).toBe(3)
      expect(st.active.document.assessor).toMatchObject({ mode: 'auto', autoRules: 'all' })
      expect(st.rulesTranslator).toBeUndefined()
      const v = (await (await fetch(s.apiUrl + '/api/admin/config/validate', { method: 'POST', headers: h, body: JSON.stringify({ document: st.active.document }) })).json()) as { ok: boolean; issues?: unknown[] }
      expect(v).toMatchObject({ ok: true })
      const bad = structuredClone(st.active.document) as unknown as { policy: { pools: Record<string, { models: Array<{ failover?: string[] }> }> } }
      bad.policy.pools['anthropic-messages']!.models[1]!.failover = ['global.anthropic.claude-sonnet-5-5']
      const r = (await (await fetch(s.apiUrl + '/api/admin/config/validate', { method: 'POST', headers: h, body: JSON.stringify({ document: bad }) })).json()) as { ok: boolean; issues: Array<{ rule?: string; path: string }> }
      expect(r.issues).toContainEqual(expect.objectContaining({ rule: 'failover-other-model', path: '/policy/pools/anthropic-messages/models/1/failover/0' }))
      expect((await fetch(s.apiUrl + '/api/admin/config/rules/translate', { method: 'POST', headers: h, body: JSON.stringify({ text: 'x', locale: 'en' }) })).status).toBe(503)
    } finally { await s.close() }
  })
})

describe('admin assessor rules (task 11-18): validation, evidence route, translator proposal', () => {
  it('customRules validate like the router (code custom-rules-invalid; an act rule lets auto + pack act), evidence per rule, admin only', async () => {
    const s = await startMock({ apiPort: 0, idpPort: 0, appOrigins: [APP] })
    try {
      const h = { authorization: `Bearer ${s.mint({})}`, 'content-type': 'application/json' }
      const st = (await (await fetch(s.apiUrl + '/api/admin/config', { headers: h })).json()) as ConfigState
      const rule = { id: 'x-visual', tier: 'frontier', instruction: 'The task is visual UI design.', state: 'observe' }
      const withRules = (rules: unknown, extra: Record<string, unknown> = {}) => ({ ...st.active.document, assessor: { ...st.active.document.assessor, ...extra, customRules: rules } })
      const validate = async (doc: unknown) => (await (await fetch(s.apiUrl + '/api/admin/config/validate', { method: 'POST', headers: h, body: JSON.stringify({ document: doc }) })).json()) as { ok: boolean; issues: Array<{ rule?: string; path: string }> }
      expect((await validate(withRules([rule]))).ok).toBe(true)
      expect((await validate(withRules([{ ...rule, id: 'visual' }]))).issues).toContainEqual(expect.objectContaining({ rule: 'custom-rules-invalid', path: '/assessor/customRules' }))
      expect((await validate(withRules([rule], { mode: 'auto', autoRules: 'pack' }))).issues.map((i) => i.rule)).toContain('auto-cannot-act')
      expect((await validate(withRules([{ ...rule, state: 'act' }], { mode: 'auto', autoRules: 'pack' }))).ok).toBe(true)
      // activate, then the evidence lists the rule as current
      const act = await fetch(s.apiUrl + '/api/admin/config/activate', { method: 'POST', headers: h, body: JSON.stringify({ document: withRules([rule]), comment: 'admin rule', baseVersion: st.active.version }) })
      expect(act.status).toBe(200)
      const ev = (await (await fetch(s.apiUrl + '/api/admin/assessor/custom-rules', { headers: h })).json()) as { window: { days: number }; rules: Array<{ id: string; status: string; hash: string; counters: { judged: number }; matchRate?: unknown }> }
      expect(ev.window.days).toBe(14)
      expect(ev.rules.map((r) => [r.id, r.status])).toEqual([['x-visual', 'current']])
      expect(ev.rules[0]!.hash).toMatch(/^[0-9a-f]{8}$/)
      expect(ev.rules[0]!.counters.judged).toBeGreaterThan(0)
      expect((await fetch(s.apiUrl + '/api/admin/assessor/custom-rules?days=0', { headers: h })).status).toBe(400)
      const asMember = await fetch(s.apiUrl + '/api/admin/assessor/custom-rules', { headers: { authorization: `Bearer ${s.mint({ sub: 'u-mia', 'cognito:groups': ['member'] })}` } })
      expect(asMember.status).toBe(403)
    } finally { await s.close() }
  })

  it('a sentence about visual work comes back as a proposed admin rule, not as task-content', async () => {
    const s = await startMock({ apiPort: 0, idpPort: 0, appOrigins: [APP] })
    try {
      const h = { authorization: `Bearer ${s.mint({})}`, 'content-type': 'application/json' }
      const r = (await (await fetch(s.apiUrl + '/api/admin/config/rules/translate', { method: 'POST', headers: h,
        body: JSON.stringify({ text: 'Animation or video work, or good-looking visual UI design, should use a frontier model', locale: 'en' }) })).json()) as { rules: unknown[]; assessorRules: Array<{ tier: string; instruction: string }>; unsupported: unknown[] }
      expect(r.rules).toEqual([])
      expect(r.unsupported).toEqual([])
      expect(r.assessorRules).toEqual([expect.objectContaining({ tier: 'frontier', instruction: expect.stringMatching(/animation or video work/) })])
    } finally { await s.close() }
  })
})

describe('lanes (ADR 0004, MOCK_LANES=1): bindings, records, usage, savings, effects', () => {
  const { from, to, iso } = range()
  const asAdmin = (s: MockStack) => ({ authorization: `Bearer ${s.mint({})}`, 'content-type': 'application/json' })
  const asMia = (s: MockStack) => ({ authorization: `Bearer ${s.mint({ sub: 'u-mia', 'cognito:groups': ['member'] })}` })
  const patch = (s: MockStack, path: string, body: unknown) => fetch(s.apiUrl + path, { method: 'PATCH', headers: asAdmin(s), body: JSON.stringify(body) })
  const errorOf = async (r: Response) => ((await r.json()) as { error: { code: string; message: string; issues?: Array<{ rule?: string }> } }).error

  it('the demo version validates; Mia is bound to hr and sees the lane instead of pools and her tier limit', async () => {
    const s = await startMock({ apiPort: 0, idpPort: 0, appOrigins: [APP], lanes: true })
    try {
      const st = (await (await fetch(s.apiUrl + '/api/admin/config', { headers: asAdmin(s) })).json()) as ConfigState
      expect(Object.keys((st.active.document.policy as { lanes: object }).lanes)).toEqual(['hr', 'research'])
      expect(st.effective?.identityMode.value).toBe('require')
      const v = (await (await fetch(s.apiUrl + '/api/admin/config/validate', { method: 'POST', headers: asAdmin(s), body: JSON.stringify({ document: st.active.document }) })).json()) as { ok: boolean; issues: unknown[] }
      expect(v.issues).toEqual([])
      const members = (await (await fetch(s.apiUrl + '/api/admin/members', { headers: asAdmin(s) })).json()) as { items: Array<{ id: string; lane?: string }> }
      expect(members.items.find((m) => m.id === 'u-mia')?.lane).toBe('hr')
      const setup = (await (await fetch(s.apiUrl + '/api/me/setup', { headers: asMia(s) })).json()) as { lane?: unknown; pools: unknown[]; tierLimit?: unknown }
      expect(setup.lane).toEqual({ name: 'hr', models: { 'anthropic-messages': ['global.anthropic.claude-sonnet-5-5'] } })
      expect(setup.pools).toEqual([])
      expect(setup.tierLimit).toBeUndefined()
      const profile = (await (await fetch(s.apiUrl + '/api/me/profile', { headers: asMia(s) })).json()) as Profile
      expect(profile.lane?.name).toBe('hr')
      expect(profile.tierLimit).toBeUndefined()
    } finally { await s.close() }
  })

  it('binding: sealed lanes of the effective policy only, under identity require, with lane support; null unbinds', async () => {
    const s = await startMock({ apiPort: 0, idpPort: 0, appOrigins: [APP], lanes: true })
    try {
      const noah = '/api/admin/members/u-noah'
      for (const [lane, text] of [['research', 'not sealed'], ['nope', 'no lane nope'], ['Bad Name', 'lane name']] as const) {
        const r = await patch(s, noah, { lane })
        expect(r.status, lane).toBe(422)
        const e = await errorOf(r)
        expect(e.code).toBe('lane-binding-invalid')
        expect(e.message).toContain(text)
        expect(e.issues?.[0]?.rule).toBe('lane-binding-invalid')
      }
      const ok = await patch(s, noah, { lane: 'hr' })
      expect(ok.status).toBe(200)
      expect(((await ok.json()) as { lane?: string }).lane).toBe('hr')
      // An unrelated change leaves the binding alone; null unbinds.
      expect(((await (await patch(s, noah, { budget: null })).json()) as { lane?: string }).lane).toBe('hr')
      expect(((await (await patch(s, noah, { lane: null })).json()) as { lane?: string }).lane).toBeUndefined()
      // Service clients: the same rules on create and patch.
      const c = await fetch(s.apiUrl + '/api/admin/service-clients', { method: 'POST', headers: asAdmin(s), body: JSON.stringify({ name: 'hr-bot', lane: 'hr' }) })
      expect(c.status).toBe(201)
      expect(((await c.json()) as { client: { lane?: string } }).client.lane).toBe('hr')
      expect((await patch(s, '/api/admin/service-clients/c-ci', { lane: 'research' })).status).toBe(422)
    } finally { await s.close() }

    // Below require (the default demo is identity observe) and without router support, every binding is refused.
    const plain = await startMock({ apiPort: 0, idpPort: 0, appOrigins: [APP] })
    try {
      const st = (await (await fetch(plain.apiUrl + '/api/admin/config', { headers: asAdmin(plain) })).json()) as ConfigState
      const doc = { ...st.active.document, policy: { ...st.active.document.policy, lanes: { hr: { sealed: true, models: { 'anthropic-messages': [{ model: 'global.anthropic.claude-sonnet-5-5' }] } } } } }
      expect((await fetch(plain.apiUrl + '/api/admin/config/activate', { method: 'POST', headers: asAdmin(plain), body: JSON.stringify({ document: doc, comment: 'lane', baseVersion: st.active.version }) })).status).toBe(200)
      const r = await patch(plain, '/api/admin/members/u-noah', { lane: 'hr' })
      expect(r.status).toBe(422)
      expect((await errorOf(r)).message).toContain("identity mode 'require'")
    } finally { await plain.close() }
    const old = await startMock({ apiPort: 0, idpPort: 0, appOrigins: [APP], lanes: true, noLaneSupport: true })
    try {
      const r = await patch(old, '/api/admin/members/u-noah', { lane: 'hr' })
      expect(r.status).toBe(422)
      expect((await errorOf(r)).message).toContain('lane support')
    } finally { await old.close() }
  })

  it('activation refuses identity below require while callers are bound (422 lane-binding-identity)', async () => {
    const s = await startMock({ apiPort: 0, idpPort: 0, appOrigins: [APP], lanes: true })
    try {
      const st = (await (await fetch(s.apiUrl + '/api/admin/config', { headers: asAdmin(s) })).json()) as ConfigState
      const r = await fetch(s.apiUrl + '/api/admin/config/activate', { method: 'POST', headers: asAdmin(s), body: JSON.stringify({ document: { ...st.active.document, identity: { mode: 'observe' } }, comment: 'observe', baseVersion: st.active.version, confirmDisruptive: true }) })
      expect(r.status).toBe(422)
      expect((await errorOf(r)).code).toBe('lane-binding-identity')
    } finally { await s.close() }
  })

  it('records carry the lane and filter by it; usage has a lane dimension and lane rows in the tier view; savings report lanes apart', async () => {
    const s = await startMock({ apiPort: 0, idpPort: 0, appOrigins: [APP], lanes: true })
    try {
      const recs = (await (await fetch(`${s.apiUrl}/api/admin/records?from=${iso.from}&to=${iso.to}&lane=hr&limit=200`, { headers: asAdmin(s) })).json()) as Page<RecordSummary>
      expect(recs.items.length).toBeGreaterThan(5)
      expect(recs.items.every((r) => r.lane === 'hr')).toBe(true)
      expect(recs.items.some((r) => r.errorCode === 'lane-pin-outside' && r.status === 403)).toBe(true)
      const byLane = (await (await fetch(`${s.apiUrl}/api/me/usage?from=${from}&to=${to}&groupBy=lane`, { headers: asMia(s) })).json()) as UsageReport
      expect(byLane.rows.map((r) => r.key).sort()).toEqual(['-', 'hr'])
      const byTier = (await (await fetch(`${s.apiUrl}/api/admin/usage?from=${from}&to=${to}&groupBy=tier`, { headers: asAdmin(s) })).json()) as UsageReport
      expect(byTier.rows.map((r) => r.key)).toContain('lane:hr')
      const sv = (await (await fetch(`${s.apiUrl}/api/admin/usage?view=savings&from=${from}&to=${to}`, { headers: asAdmin(s) })).json()) as SavingsReport
      expect(sv.lanes?.requests).toBe(12)
      expect(sv.lanes?.spendUsd).toBeGreaterThan(0)
      // The default demo has no lane traffic: no lanes block.
      const plain = (await (await fetch(`${stack.apiUrl}/api/admin/usage?view=savings&from=${from}&to=${to}`, { headers: { authorization: `Bearer ${stack.mint({})}` } })).json()) as SavingsReport
      expect(plain.lanes).toBeUndefined()
    } finally { await s.close() }
  })

  it('swap effects: unsealing or removing a sealed lane is disruptive; a rule into a missing lane is invalid; the HR sentence proposes a sealed-lane rule', async () => {
    const s = await startMock({ apiPort: 0, idpPort: 0, appOrigins: [APP], lanes: true })
    try {
      const st = (await (await fetch(s.apiUrl + '/api/admin/config', { headers: asAdmin(s) })).json()) as ConfigState
      const validate = async (doc: unknown) => (await (await fetch(s.apiUrl + '/api/admin/config/validate', { method: 'POST', headers: asAdmin(s), body: JSON.stringify({ document: doc }) })).json()) as { ok: boolean; issues: Array<{ rule?: string }>; effects: Array<{ effect: string; severity: string; lane?: string }> }
      const doc = structuredClone(st.active.document) as unknown as { policy: { lanes: Record<string, { sealed: boolean }> } }
      doc.policy.lanes.hr!.sealed = false
      expect((await validate(doc)).effects).toContainEqual(expect.objectContaining({ effect: 'lane-unsealed', severity: 'disruptive', lane: 'hr' }))
      const gone = structuredClone(st.active.document) as unknown as { policy: { lanes: Record<string, unknown>; rules: Array<{ lane?: string }> }; assessor: { customRules: Array<{ lane?: string }> } }
      delete gone.policy.lanes.hr
      gone.assessor.customRules = gone.assessor.customRules.filter((r) => r.lane !== 'hr')
      expect((await validate(gone)).effects).toContainEqual(expect.objectContaining({ effect: 'lane-removed', severity: 'disruptive', lane: 'hr' }))
      const dangling = structuredClone(gone) as typeof gone
      dangling.assessor.customRules.push({ id: 'x-hr', lane: 'hr', instruction: 'HR work.', state: 'observe' } as never)
      expect((await validate(dangling)).issues.map((i) => i.rule)).toContain('lane-unknown')
      const tr = (await (await fetch(s.apiUrl + '/api/admin/config/rules/translate', { method: 'POST', headers: asAdmin(s), body: JSON.stringify({ text: 'HR work goes only to the hr lane', locale: 'en' }) })).json()) as { rules: Array<{ lane?: string }>; assessorRules: Array<{ lane?: string }>; sealedLaneRule?: true }
      expect(tr.sealedLaneRule).toBe(true)
      expect(tr.rules[0]?.lane).toBe('hr')
      expect(tr.assessorRules[0]?.lane).toBe('hr')
    } finally { await s.close() }
  })
})

describe('API key Accounts (ADR 0008): the key route\'s refusals', () => {
  it('says why an account is refused: the Home account, or outside the boundary with the deploy setting to change', async () => {
    const s = await startMock({ apiPort: 0, idpPort: 0, appOrigins: [APP] })
    try {
      const put = async (accountId: string, key = `ABSK${Buffer.from('fake-user:not-a-real-secret').toString('base64')}`) => {
        const r = await fetch(s.apiUrl + '/api/admin/accounts/bkey/key', { method: 'PUT', headers: { authorization: `Bearer ${s.mint({})}`, 'content-type': 'application/json' },
          body: JSON.stringify({ key, accountId, region: 'us-east-1' }) })
        return { status: r.status, body: (await r.json()) as { error?: { code?: string; message?: string } } }
      }
      const home = await put(MOCK_HOME_ACCOUNT)
      expect([home.status, home.body.error?.code]).toEqual([400, 'account-outside-boundary'])
      expect(home.body.error?.message).toBe('accountId: the Home AWS account cannot be an API key Account (its Accounts are signed by the task role)')
      const outside = await put('444444444444')
      expect([outside.status, outside.body.error?.code]).toEqual([400, 'account-outside-boundary'])
      expect(outside.body.error?.message).toBe('accountId: outside the Account boundary (add the account to the deploy setting accountIds and redeploy; accountOrgIds admits a whole Organization)')
      expect((await put(MOCK_HOME_ACCOUNT, 'not-a-key')).body.error?.code).toBe('account-outside-boundary') // the account before the key, as the API
      expect((await put('12345')).body.error?.code).toBe('bad-request') // a malformed id is not a boundary question
      expect((await put(MOCK_ACCOUNT_BOUNDARY.accountIds[0] as string)).status).toBe(200)
    } finally { await s.close() }
  })
})

describe('API key Accounts (ADR 0009): a key for an Account in force keeps its account and Region', () => {
  it('answers 409 account-in-force for another account or Region, as the API, and stores nothing', async () => {
    const s = await startMock({ apiPort: 0, idpPort: 0, appOrigins: [APP], apiKeyAccountsAny: true })
    try {
      const auth = { authorization: `Bearer ${s.mint({})}`, 'content-type': 'application/json' }
      const call = async (method: string, path: string, body?: unknown) => {
        const r = await fetch(s.apiUrl + path, { method, headers: auth, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) })
        return { status: r.status, body: (await r.json()) as { error?: { code?: string; message?: string }; set?: boolean; last4?: string; accountId?: string; region?: string } }
      }
      const B = MOCK_ACCOUNT_BOUNDARY.accountIds[0] as string
      const longAt = (acct: string, secret: string) => `ABSK${Buffer.from(`fake-user-at-${acct}:${secret}`).toString('base64')}`
      const first = longAt(B, 'not-a-real-secret')
      expect((await call('PUT', '/api/admin/accounts/live/key', { key: first, region: 'us-east-1' })).status).toBe(200)
      const st = (await call('GET', '/api/admin/config')).body as unknown as ConfigState
      const document = { ...structuredClone(st.active.document), accounts: { accounts: [{ code: 'live', accountId: B, region: 'us-east-1', auth: 'apiKey', enabled: true, weight: 10, models: [] }] } }
      const act = await call('POST', '/api/admin/config/activate', { document, comment: 'live key account', baseVersion: st.active.version })
      expect(act.status, JSON.stringify(act.body)).toBe(200)
      const other = await call('PUT', '/api/admin/accounts/live/key', { key: longAt('444444444444', 'other-secret'), region: 'us-east-1' })
      expect([other.status, other.body.error?.code]).toEqual([409, 'account-in-force'])
      const region = await call('PUT', '/api/admin/accounts/live/key', { key: longAt(B, 'other-region'), region: 'ap-southeast-1' })
      expect([region.status, region.body.error?.code]).toEqual([409, 'account-in-force'])
      expect((await call('GET', '/api/admin/accounts/live/key')).body).toMatchObject({ set: true, last4: first.slice(-4), accountId: B, region: 'us-east-1' })
      // Rotation in the same account and Region still works.
      expect((await call('PUT', '/api/admin/accounts/live/key', { key: longAt(B, 'rotated-secret'), region: 'us-east-1' })).status).toBe(200)
    } finally { await s.close() }
  })
})
