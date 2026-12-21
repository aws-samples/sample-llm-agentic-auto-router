// API key Accounts in the console (ADR 0008): the write-only key route (`<prefix>/accounts/<code>`), save-time checks
// (short-term keys decoded and their account looked up; long-term keys by format), validation of `auth: apiKey`, and
// the keys of removed Accounts scheduled for deletion at activation. Keys here are obvious fakes.
import { describe, expect, it } from 'vitest'
import type { ModelPrice, PriceCatalog } from '@auto-router/pricing'
import { MemoryAccountKeys } from './memory.ts'
import { ACCOUNT_IN_FORCE } from './routes/accounts.ts'
import { BAKED, baseDocument, call, ev, setup, type Setup } from './test-fixtures.ts'

const HOME = '111111111111'
const B = '222222222222'
const boundary = { accountIds: [B], orgIds: [], rolePrefix: 'llmar-bedrock-', regions: ['us-east-1'] }
const LONG = `ABSK${btoa('fake-key-user-at-222222222222:not-a-real-secret')}`
const NOW = Date.parse('2026-12-21T06:00:00.000Z')
const short = (o: { region?: string; date?: string; expires?: number } = {}) => {
  const cred = encodeURIComponent(`ASIAFAKEFAKEFAKEFAKE/20261221/${o.region ?? 'us-east-1'}/bedrock/aws4_request`)
  return `bedrock-api-key-${btoa(`bedrock.amazonaws.com/?Action=CallWithBearerToken&X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=${cred}&X-Amz-Date=${o.date ?? '20261221T055000Z'}&X-Amz-Expires=${o.expires ?? 3600}&X-Amz-SignedHeaders=host&X-Amz-Signature=fake&Version=1`)}`
}

function deployed(o: { apiKeys?: boolean; owner?: string | Error; any?: boolean } = {}): Setup & { keys: MemoryAccountKeys; lookups: string[] } {
  const s = setup()
  const keys = new MemoryAccountKeys()
  keys.now = () => NOW
  const lookups: string[] = []
  s.deps.now = () => NOW
  s.deps.env.accounts = { boundary: o.any ? { ...boundary, apiKeyAccounts: 'any' } : boundary, homeAccountId: HOME, ...(o.apiKeys !== false ? { apiKeys: true } : {}) }
  if (o.apiKeys !== false) {
    s.deps.env.accountKeyPrefix = 'llmar'
    s.deps.accountKeys = keys
    s.deps.accessKeyAccount = async (id) => { lookups.push(id); if (o.owner instanceof Error) throw o.owner; return o.owner ?? B }
  }
  // A Mantle OpenAI-dialect model in us-east-1 that an API key Account may list.
  const c = structuredClone(s.deps.catalog) as PriceCatalog
  const base = c.models.find((m) => m.dialects.includes('openai-chat') && !m.provider) as ModelPrice
  c.models.push({ ...structuredClone(base), modelId: 'openai.gpt-6-astra', endpointScope: 'in-region', service: 'mantle', pathPrefix: '/openai/v1', regions: ['us-east-1'], dialects: ['openai-chat', 'openai-responses'] })
  s.deps.catalog = c
  return Object.assign(s, { keys, lookups })
}
const put = (s: Setup, code: string, body: unknown) => call(s.handler, ev('PUT', `/api/admin/accounts/${code}/key`, { body }))
const docWith = (accounts: unknown) => ({ ...(baseDocument() as unknown as Record<string, unknown>), accounts })
const keyAccount = { code: 'bkey', accountId: B, region: 'us-east-1', auth: 'apiKey', enabled: true, weight: 50, models: ['openai.gpt-6-astra'] }

describe('account key route (write-only)', () => {
  it('stores a long-term key with an optional expiry; GET answers set, last 4, kind and dates, never the key', async () => {
    const s = deployed()
    const r = await put(s, 'bkey', { key: LONG, accountId: B, region: 'us-east-1', expiresAt: '2027-03-01T00:00:00Z' })
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    expect(r.body).toEqual({ set: true, updatedAt: '2026-12-21T06:00:00.000Z', last4: LONG.slice(-4), kind: 'long-term', expiresAt: '2027-03-01T00:00:00.000Z', accountId: B, region: 'us-east-1' })
    const stored = s.keys.values.get('llmar/accounts/bkey')
    expect(JSON.parse(stored!.value)).toEqual({ v: 1, key: LONG, kind: 'long-term', accountId: B, region: 'us-east-1', expiresAt: '2027-03-01T00:00:00.000Z', savedAt: '2026-12-21T06:00:00.000Z' })
    const g = await call(s.handler, ev('GET', '/api/admin/accounts/bkey/key'))
    expect(g.body).toEqual(r.body)
    for (const x of [r, g]) expect(JSON.stringify(x.body)).not.toContain(LONG.slice(4, 20))
    expect(s.lookups).toEqual([]) // a long-term key's account is never looked up
    const audits = JSON.stringify(s.console.audit)
    expect(audits).not.toContain(LONG.slice(4, 20))
  })
  it('checks a short-term key: decoded Region and expiry, then its account with sts:GetAccessKeyInfo', async () => {
    const s = deployed()
    const r = await put(s, 'bkey', { key: short(), accountId: B, region: 'us-east-1' })
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    expect(r.body).toMatchObject({ kind: 'short-term', expiresAt: '2026-12-21T06:50:00.000Z' })
    expect(s.lookups).toEqual(['ASIAFAKEFAKEFAKEFAKE'])
    const codes = async (body: unknown, setupOver?: Parameters<typeof deployed>[0]) => { const x = await put(deployed(setupOver), 'bkey', body); return [x.status, x.body.error?.code] }
    expect(await codes({ key: short({ region: 'us-west-2' }), accountId: B, region: 'us-east-1' })).toEqual([400, 'key-region-mismatch'])
    expect(await codes({ key: short({ date: '20261221T040000Z' }), accountId: B, region: 'us-east-1' })).toEqual([400, 'key-expired'])
    expect(await codes({ key: short(), accountId: B, region: 'us-east-1' }, { owner: '444444444444' })).toEqual([400, 'key-account-mismatch'])
    expect(await codes({ key: short(), accountId: B, region: 'us-east-1' }, { owner: Object.assign(new Error('x'), { name: 'InvalidClientTokenId' }) })).toEqual([502, 'sts-unavailable'])
    expect(await codes({ key: short(), accountId: B, region: 'us-east-1', expiresAt: '2027-01-01T00:00:00Z' })).toEqual([400, 'bad-request'])
  })
  it('refuses keys outside the boundary, the Home account, bad keys and bad dates; messages never quote the key', async () => {
    const s = deployed()
    for (const [body, code] of [
      [{ key: LONG, accountId: '444444444444', region: 'us-east-1' }, 'account-outside-boundary'],
      [{ key: LONG, accountId: HOME, region: 'us-east-1' }, 'account-outside-boundary'],
      [{ key: LONG, accountId: B, region: 'eu-west-1' }, 'account-outside-boundary'],
      [{ key: 'sk-not-bedrock-0000', accountId: B, region: 'us-east-1' }, 'bad-key'],
      [{ key: LONG, accountId: B, region: 'us-east-1', expiresAt: '2020-01-01T00:00:00Z' }, 'bad-request'],
      [{ key: LONG, accountId: B, region: 'us-east-1', extra: 1 }, 'bad-request'],
      [{ key: `${LONG} x`, accountId: B, region: 'us-east-1' }, 'bad-request'],
    ] as const) {
      const r = await put(s, 'bkey', body)
      expect([r.status, r.body.error?.code], JSON.stringify(body).slice(0, 60)).toEqual([400, code])
      expect(JSON.stringify(r.body)).not.toContain(LONG.slice(4, 20))
    }
    expect(s.keys.values.size).toBe(0)
    expect((await put(s, 'home', { key: LONG, accountId: B, region: 'us-east-1' })).status).toBe(400)
  })
  it('says why an account is refused: the Home account, or outside the boundary with the deploy setting to change', async () => {
    const s = deployed()
    const msg = async (accountId: string) => (await put(s, 'bkey', { key: LONG, accountId, region: 'us-east-1' })).body.error?.message
    expect(await msg(HOME)).toBe('accountId: the Home AWS account cannot be an API key Account (its Accounts are signed by the task role)')
    const outside = await msg('444444444444')
    expect(outside).toBe('accountId: outside the Account boundary (add the account to the deploy setting accountIds and redeploy; accountOrgIds admits a whole Organization)')
    expect(outside).not.toContain('Home')
    expect((await put(s, 'bkey', { key: LONG, accountId: B, region: 'eu-west-1' })).body.error?.message)
      .toBe(`region: one of ${s.deps.env.region}, us-east-1 (add the Region to the deploy setting accountRegions and deploy its stacks)`)
    // An Organization boundary admits any account at save time, but never the Home account.
    const org = deployed()
    org.deps.env.accounts = { boundary: { ...boundary, accountIds: [], orgIds: ['o-abcdefghij'] }, homeAccountId: HOME, apiKeys: true }
    const h = await put(org, 'bkey', { key: LONG, accountId: HOME, region: 'us-east-1' })
    expect([h.status, h.body.error?.code]).toEqual([400, 'account-outside-boundary'])
    expect(h.body.error?.message).toContain('the Home AWS account cannot be an API key Account')
    const other = await put(org, 'bkey', { key: `ABSK${btoa('fake-key-user-at-444444444444:not-a-real-secret')}`, accountId: '444444444444', region: 'us-east-1' })
    expect(other.status, JSON.stringify(other.body)).toBe(200)
  })
  it('DELETE schedules deletion with a 7-day window; without the deploy flag every key route answers 503', async () => {
    const s = deployed()
    await put(s, 'bkey', { key: LONG, accountId: B, region: 'us-east-1' })
    const d = await call(s.handler, ev('DELETE', '/api/admin/accounts/bkey/key'))
    expect(d.body).toEqual({ set: false })
    expect(s.keys.values.get('llmar/accounts/bkey')?.deleted).toEqual({ recoveryDays: 7 })
    expect((await call(s.handler, ev('GET', '/api/admin/accounts/bkey/key'))).body).toEqual({ set: false })
    const off = deployed({ apiKeys: false })
    for (const [m, body] of [['GET', undefined], ['PUT', { key: LONG, accountId: B, region: 'us-east-1' }], ['DELETE', undefined]] as const) {
      const r = await call(off.handler, ev(m, '/api/admin/accounts/bkey/key', body ? { body } : {}))
      expect([r.status, r.body.error?.code]).toEqual([503, 'account-keys-unavailable'])
    }
    expect((await call(off.handler, ev('GET', '/api/admin/accounts'))).body.apiKeys).toBe(false)
    expect((await call(s.handler, ev('GET', '/api/admin/accounts'))).body.apiKeys).toBe(true)
  })
})

describe('API key Accounts in the configuration', () => {
  const validate = (s: Setup, document: unknown) => call(s.handler, ev('POST', '/api/admin/config/validate', { body: { document } }))
  it('validates with the deploy flag, refused without it', async () => {
    expect((await validate(deployed(), docWith({ accounts: [keyAccount] }))).body).toMatchObject({ ok: true })
    const r = await validate(deployed({ apiKeys: false }), docWith({ accounts: [keyAccount] }))
    expect(r.body.ok).toBe(false)
    expect(JSON.stringify(r.body.issues)).toContain('mantleApiKeys=on')
  })
  it('an activation that removes an API key Account schedules its key for deletion; others keep theirs', async () => {
    const s = deployed()
    await put(s, 'bkey', { key: LONG, accountId: B, region: 'us-east-1' })
    const act = (document: unknown, baseVersion: string) => call(s.handler, ev('POST', '/api/admin/config/activate', { body: { document, comment: 'keys', baseVersion } }))
    const first = await act(docWith({ accounts: [keyAccount] }), BAKED)
    expect(first.status, JSON.stringify(first.body)).toBe(201)
    expect(s.keys.values.get('llmar/accounts/bkey')?.deleted).toBeUndefined()
    // The config document never holds the key.
    expect(JSON.stringify([...s.objects.objects.values()])).not.toContain(LONG.slice(4, 20))
    const second = await act(docWith({ accounts: [] }), first.body.version.version)
    expect(second.status, JSON.stringify(second.body)).toBe(201)
    expect(s.keys.values.get('llmar/accounts/bkey')?.deleted).toEqual({ recoveryDays: 7 })
  })
  it('a roll back to a version with the API key Account restores its key from scheduled deletion', async () => {
    const s = deployed()
    await put(s, 'bkey', { key: LONG, accountId: B, region: 'us-east-1' })
    const act = (document: unknown, baseVersion: string, rollbackOf?: string) => call(s.handler, ev('POST', '/api/admin/config/activate', { body: { document, comment: 'keys', baseVersion, ...(rollbackOf ? { rollbackOf } : {}) } }))
    const v1 = (await act(docWith({ accounts: [keyAccount] }), BAKED)).body.version.version as string
    const v2 = (await act(docWith({ accounts: [] }), v1)).body.version.version as string
    expect(s.keys.values.get('llmar/accounts/bkey')?.deleted).toEqual({ recoveryDays: 7 })
    const back = await act(docWith({ accounts: [keyAccount] }), v2, v1)
    expect(back.status, JSON.stringify(back.body)).toBe(201)
    expect(s.keys.values.get('llmar/accounts/bkey')?.deleted).toBeUndefined()
    expect(s.console.audit.some((e) => e.action === 'account.key.set' && e.summary.includes('restored'))).toBe(true)
  })
  it('a removal whose delivery failed still schedules the key for deletion (the version is in force)', async () => {
    const s = deployed()
    await put(s, 'bkey', { key: LONG, accountId: B, region: 'us-east-1' })
    const act = (document: unknown, baseVersion: string) => call(s.handler, ev('POST', '/api/admin/config/activate', { body: { document, comment: 'keys', baseVersion } }))
    const v1 = (await act(docWith({ accounts: [keyAccount] }), BAKED)).body.version.version as string
    s.objects.failPut = (k) => k === 'config/active.json'
    const r = await act(docWith({ accounts: [] }), v1)
    expect(r.body.error?.code).toBe('delivery-failed')
    expect(s.keys.values.get('llmar/accounts/bkey')?.deleted).toEqual({ recoveryDays: 7 })
  })
  it('a key removed with DELETE is never restored by a roll back or a re-add (review N9)', async () => {
    const s = deployed()
    await put(s, 'bkey', { key: LONG, accountId: B, region: 'us-east-1' })
    const act = (document: unknown, baseVersion: string, rollbackOf?: string) => call(s.handler, ev('POST', '/api/admin/config/activate', { body: { document, comment: 'keys', baseVersion, ...(rollbackOf ? { rollbackOf } : {}) } }))
    const v1 = (await act(docWith({ accounts: [keyAccount] }), BAKED)).body.version.version as string
    await call(s.handler, ev('DELETE', '/api/admin/accounts/bkey/key'))
    const v2 = (await act(docWith({ accounts: [] }), v1)).body.version.version as string
    expect(s.keys.values.get('llmar/accounts/bkey')?.tags['llmar:retired-by']).toBe('delete')
    expect((await act(docWith({ accounts: [keyAccount] }), v2, v1)).status).toBe(201)
    expect(s.keys.values.get('llmar/accounts/bkey')?.deleted).toEqual({ recoveryDays: 7 })
  })
  it('a DELETE after an activation retired the key keeps it removed on a roll back (recheck nit 2)', async () => {
    const s = deployed()
    await put(s, 'bkey', { key: LONG, accountId: B, region: 'us-east-1' })
    const act = (document: unknown, baseVersion: string, rollbackOf?: string) => call(s.handler, ev('POST', '/api/admin/config/activate', { body: { document, comment: 'keys', baseVersion, ...(rollbackOf ? { rollbackOf } : {}) } }))
    const v1 = (await act(docWith({ accounts: [keyAccount] }), BAKED)).body.version.version as string
    const v2 = (await act(docWith({ accounts: [] }), v1)).body.version.version as string
    expect(s.keys.values.get('llmar/accounts/bkey')?.tags['llmar:retired-by']).toBe('activation')
    await call(s.handler, ev('DELETE', '/api/admin/accounts/bkey/key'))
    expect(s.keys.values.get('llmar/accounts/bkey')?.tags['llmar:retired-by']).toBe('delete')
    expect((await act(docWith({ accounts: [keyAccount] }), v2, v1)).status).toBe(201)
    expect(s.keys.values.get('llmar/accounts/bkey')?.deleted).toEqual({ recoveryDays: 7 })
  })
  it('a restore whose re-tag failed is audited as restored, with a note (recheck nit 3)', async () => {
    const s = deployed()
    await put(s, 'bkey', { key: LONG, accountId: B, region: 'us-east-1' })
    const act = (document: unknown, baseVersion: string, rollbackOf?: string) => call(s.handler, ev('POST', '/api/admin/config/activate', { body: { document, comment: 'keys', baseVersion, ...(rollbackOf ? { rollbackOf } : {}) } }))
    const v1 = (await act(docWith({ accounts: [keyAccount] }), BAKED)).body.version.version as string
    const v2 = (await act(docWith({ accounts: [] }), v1)).body.version.version as string
    s.keys.failRestoreTag = true
    expect((await act(docWith({ accounts: [keyAccount] }), v2, v1)).status).toBe(201)
    expect(s.keys.values.get('llmar/accounts/bkey')?.deleted).toBeUndefined()
    const e = s.console.audit.find((x) => x.action === 'account.key.set' && x.summary.includes('restored'))
    expect(e).toMatchObject({ result: 'succeeded' })
    expect(e?.summary).toContain('retired-by tag could not be cleared')
  })
  it('a long-term key whose alias names another account is refused; an alias without one is checked by format only (review N2)', async () => {
    const s = deployed()
    const other = `ABSK${btoa('fake-key-user-at-333333333333:not-a-real-secret')}`
    const r = await put(s, 'bkey', { key: other, accountId: B, region: 'us-east-1' })
    expect([r.status, r.body.error?.code]).toEqual([400, 'key-account-mismatch'])
    expect(JSON.stringify(r.body)).not.toContain('333333333333')
    const plain = `ABSK${btoa('an-alias-without-account:not-a-real-secret')}`
    expect((await put(s, 'bkey', { key: plain, accountId: B, region: 'us-east-1' })).status).toBe(200)
  })
  it('a key stored whose status tags could not be updated is audited as stored, with a note', async () => {
    const s = deployed()
    await put(s, 'bkey', { key: LONG, accountId: B, region: 'us-east-1' })
    s.keys.failTags = true
    const other = `ABSK${btoa('fake-key-user-at-222222222222:second-fake-secret')}`
    const r = await put(s, 'bkey', { key: other, accountId: B, region: 'us-east-1' })
    expect(r.status).toBe(200)
    expect(JSON.parse(s.keys.values.get('llmar/accounts/bkey')!.value).key).toBe(other)
    expect(s.console.audit.at(-1)).toMatchObject({ action: 'account.key.set', result: 'succeeded' })
    expect(s.console.audit.at(-1)?.summary).toContain('status tags were not updated')
  })
})

describe('the account comes from the key (ADR 0009)', () => {
  const OUT = '444444444444'
  const longAt = (acct: string) => `ABSK${btoa(`fake-key-user-at-${acct}:not-a-real-secret`)}`
  const PLAIN = `ABSK${btoa('an-alias-without-account:not-a-real-secret')}`
  const info = (s: Setup, body: unknown) => call(s.handler, ev('POST', '/api/admin/accounts/key-info', { body }))
  it('key-info answers kind, account and its source, never the key, and stores nothing', async () => {
    const s = deployed()
    const st = await info(s, { key: short() })
    expect(st.status, JSON.stringify(st.body)).toBe(200)
    expect(st.body).toEqual({ kind: 'short-term', accountId: B, accountSource: 'sts', region: 'us-east-1', expiresAt: '2026-12-21T06:50:00.000Z' })
    expect(s.lookups).toEqual(['ASIAFAKEFAKEFAKEFAKE'])
    expect((await info(s, { key: LONG })).body).toEqual({ kind: 'long-term', accountId: B, accountSource: 'alias' })
    expect((await info(s, { key: PLAIN })).body).toEqual({ kind: 'long-term', accountSource: 'none' })
    expect(s.lookups).toHaveLength(1)
    // Information only: an account outside the boundary or the Home account is answered too (PUT refuses them).
    expect((await info(deployed({ owner: HOME }), { key: short() })).body).toMatchObject({ accountId: HOME, accountSource: 'sts' })
    for (const r of [st]) expect(JSON.stringify(r.body)).not.toContain('Signature')
    expect(s.keys.values.size).toBe(0)
    expect(s.console.audit).toHaveLength(0)
    const codes = async (sx: Setup, body: unknown) => { const r = await info(sx, body); return [r.status, r.body.error?.code] }
    expect(await codes(s, { key: 'sk-not-bedrock-0000' })).toEqual([400, 'bad-key'])
    expect(await codes(s, { key: LONG, accountId: B })).toEqual([400, 'bad-request'])
    expect(await codes(deployed({ owner: Object.assign(new Error('x'), { name: 'AccessDenied' }) }), { key: short() })).toEqual([502, 'sts-unavailable'])
    expect(await codes(deployed({ apiKeys: false }), { key: LONG })).toEqual([503, 'account-keys-unavailable'])
  })
  it('PUT takes the account from the key; the body names it only when the key does not; a different one is refused', async () => {
    const s = deployed()
    const st = await put(s, 'bkey', { key: short(), region: 'us-east-1' })
    expect([st.status, st.body.accountId], JSON.stringify(st.body)).toEqual([200, B])
    expect(JSON.parse(s.keys.values.get('llmar/accounts/bkey')!.value)).toMatchObject({ accountId: B, kind: 'short-term' })
    expect((await put(s, 'bkey', { key: LONG, region: 'us-east-1' })).body).toMatchObject({ accountId: B, kind: 'long-term' })
    const missing = await put(s, 'bkey', { key: PLAIN, region: 'us-east-1' })
    expect([missing.status, missing.body.error?.code, missing.body.error?.message]).toEqual([400, 'bad-request', 'accountId: required, because this key does not name its AWS account'])
    expect((await put(s, 'bkey', { key: PLAIN, accountId: B, region: 'us-east-1' })).body).toMatchObject({ accountId: B })
    expect((await put(deployed({ owner: '333333333333' }), 'bkey', { key: short(), accountId: B, region: 'us-east-1' })).body.error?.code).toBe('key-account-mismatch')
  })
  it('boundary mode: a key whose account is outside the boundary or the Home account is refused, given or derived', async () => {
    for (const [o, body] of [
      [{}, { key: longAt(OUT), region: 'us-east-1' }],
      [{}, { key: longAt(HOME), region: 'us-east-1' }],
      [{ owner: OUT }, { key: short(), region: 'us-east-1' }],
      [{ owner: HOME }, { key: short(), region: 'us-east-1' }],
      [{}, { key: PLAIN, accountId: OUT, region: 'us-east-1' }],
    ] as const) {
      const s = deployed(o)
      const r = await put(s, 'bkey', body)
      expect([r.status, r.body.error?.code], JSON.stringify(body).slice(0, 80)).toEqual([400, 'account-outside-boundary'])
      expect(s.keys.values.size).toBe(0)
    }
  })
  it('any mode: a key of any account but the Home one is stored; the Region still has to be inside the boundary', async () => {
    const s = deployed({ any: true, owner: OUT })
    expect((await put(s, 'k1', { key: longAt(OUT), region: 'us-east-1' })).body).toMatchObject({ set: true, accountId: OUT })
    expect((await put(s, 'k2', { key: short(), region: 'us-east-1' })).body).toMatchObject({ set: true, accountId: OUT, kind: 'short-term' })
    expect((await put(s, 'k3', { key: PLAIN, accountId: OUT, region: 'us-east-1' })).body).toMatchObject({ set: true, accountId: OUT })
    for (const [o, body, code] of [
      [{ any: true }, { key: longAt(HOME), region: 'us-east-1' }, 'account-outside-boundary'],
      [{ any: true, owner: HOME }, { key: short(), region: 'us-east-1' }, 'account-outside-boundary'],
      [{ any: true }, { key: PLAIN, accountId: HOME, region: 'us-east-1' }, 'account-outside-boundary'],
      [{ any: true }, { key: longAt(OUT), region: 'eu-west-1' }, 'account-outside-boundary'],
      [{ any: true, owner: OUT }, { key: short({ region: 'eu-west-1' }), region: 'eu-west-1' }, 'account-outside-boundary'],
    ] as const) {
      const sx = deployed(o)
      const r = await put(sx, 'bkey', body)
      expect([r.status, r.body.error?.code], JSON.stringify(body).slice(0, 80)).toEqual([400, code])
      expect(sx.keys.values.size).toBe(0)
    }
  })
  it('any mode: config validation admits an API key Account outside the boundary, never a role Account', async () => {
    const validate = (s: Setup, document: unknown) => call(s.handler, ev('POST', '/api/admin/config/validate', { body: { document } }))
    const outside = { ...keyAccount, code: 'kout', accountId: OUT }
    expect((await validate(deployed({ any: true }), docWith({ accounts: [outside] }))).body).toMatchObject({ ok: true })
    const bounded = await validate(deployed(), docWith({ accounts: [outside] }))
    expect(bounded.body.ok).toBe(false)
    expect(bounded.body.issues).toContainEqual(expect.objectContaining({ rule: 'account-outside-boundary' }))
    const role = { code: 'rout', accountId: OUT, region: 'us-east-1', roleArn: `arn:aws:iam::${OUT}:role/llmar-bedrock-invoke`, externalId: 'ext-1234', enabled: true, weight: 1, models: ['openai.gpt-6-astra'] }
    const r = await validate(deployed({ any: true }), docWith({ accounts: [role] }))
    expect(r.body.ok).toBe(false)
    expect(r.body.issues).toContainEqual(expect.objectContaining({ rule: 'account-outside-boundary' }))
    const home = await validate(deployed({ any: true }), docWith({ accounts: [{ ...outside, accountId: HOME }] }))
    expect(home.body.ok).toBe(false)
    // GET /api/admin/accounts shows the mode with the boundary.
    expect((await call(deployed({ any: true }).handler, ev('GET', '/api/admin/accounts'))).body.boundary).toMatchObject({ apiKeyAccounts: 'any' })
    expect((await call(deployed().handler, ev('GET', '/api/admin/accounts'))).body.boundary).not.toHaveProperty('apiKeyAccounts')
  })
  it('a missing or malformed Region is a bad request; a well-formed one outside the boundary is refused as such (#17 review)', async () => {
    const s = deployed()
    for (const region of [undefined, 7, '', 'not-a-region']) {
      const r = await put(s, 'bkey', { key: LONG, accountId: B, ...(region !== undefined ? { region } : {}) })
      expect([r.status, r.body.error?.code, r.body.error?.message], String(region)).toEqual([400, 'bad-request', "region: the Account's AWS Region required"])
    }
    expect((await put(s, 'bkey', { key: LONG, accountId: B, region: 'eu-west-1' })).body.error?.code).toBe('account-outside-boundary')
  })
  it('config validation uses the key route\'s refusals for API key Accounts (#17 review); role Accounts keep theirs', async () => {
    const validate = (s: Setup, document: unknown) => call(s.handler, ev('POST', '/api/admin/config/validate', { body: { document } }))
    const issues = async (accounts: unknown[]) => (await validate(deployed(), docWith({ accounts }))).body.issues as Array<{ path: string; message: string; rule: string }>
    expect(await issues([{ ...keyAccount, accountId: OUT }])).toContainEqual(expect.objectContaining({ path: '/accounts/accounts/0/accountId', rule: 'account-outside-boundary',
      message: 'outside the Account boundary (add the account to the deploy setting accountIds and redeploy; accountOrgIds admits a whole Organization)' }))
    expect(await issues([{ ...keyAccount, accountId: HOME }])).toContainEqual(expect.objectContaining({ path: '/accounts/accounts/0/accountId',
      message: 'the Home AWS account cannot be an API key Account (its Accounts are signed by the task role)' }))
    const region = await issues([{ ...keyAccount, region: 'eu-west-1' }])
    expect(region).toContainEqual(expect.objectContaining({ path: '/accounts/accounts/0/region', rule: 'account-outside-boundary', message: expect.stringContaining('add the Region to the deploy setting accountRegions') }))
    const role = await issues([{ code: 'rout', accountId: OUT, region: 'us-east-1', roleArn: `arn:aws:iam::${OUT}:role/llmar-bedrock-invoke`, externalId: 'ext-1234', enabled: true, weight: 1, models: ['openai.gpt-6-astra'] }])
    expect(role).toContainEqual(expect.objectContaining({ path: '/accounts/accounts/0/accountId', rule: 'account-outside-boundary', message: 'outside the Account boundary' }))
  })
  it('a key for an API key Account in force keeps its account and Region: 409 account-in-force before anything is stored (review S2)', async () => {
    const s = deployed({ any: true, owner: B })
    expect((await put(s, 'bkey', { key: LONG, region: 'us-east-1' })).status).toBe(200)
    const act = await call(s.handler, ev('POST', '/api/admin/config/activate', { body: { document: docWith({ accounts: [keyAccount] }), comment: 'live', baseVersion: BAKED } }))
    expect(act.status, JSON.stringify(act.body)).toBe(201)
    const stored = () => s.keys.values.get('llmar/accounts/bkey')!.value
    const before = stored()
    // Another account (from the key's alias, no accountId in the body, as a stale page or a direct call would send it).
    const acct = await put(s, 'bkey', { key: longAt(OUT), region: 'us-east-1' })
    expect([acct.status, acct.body.error?.code]).toEqual([409, 'account-in-force'])
    expect(acct.body.error?.message).toBe(ACCOUNT_IN_FORCE)
    // Another Region (a short-term key made there, owned by the same account).
    const region = await put(s, 'bkey', { key: short({ region: s.deps.env.region }), region: s.deps.env.region })
    expect([region.status, region.body.error?.code]).toEqual([409, 'account-in-force'])
    expect(stored()).toBe(before)
    expect(s.console.audit.filter((e) => e.action === 'account.key.set' && e.summary.includes('stored'))).toHaveLength(1)
    // Rotation inside the same account and Region still works; another code is free.
    expect((await put(s, 'bkey', { key: short(), region: 'us-east-1' })).status).toBe(200)
    expect((await put(s, 'other', { key: longAt(OUT), region: 'us-east-1' })).status).toBe(200)
  })
  it('logs never carry the key or its signature: key-info and PUT, on success and on an STS failure (review N5)', async () => {
    const st = short()
    const secretBits = [st.slice(16, 60), LONG.slice(4, 30), 'not-a-real-secret', 'X-Amz-Signature', 'Signature=fake']
    for (const owner of [B, Object.assign(new Error('x'), { name: 'AccessDenied' })]) {
      const s = deployed({ owner })
      const lines: unknown[] = []
      s.deps.log = (l) => { lines.push(l) }
      await info(s, { key: st })
      await info(s, { key: LONG })
      await put(s, 'bkey', { key: st, region: 'us-east-1' })
      await put(s, 'bkey', { key: LONG, region: 'us-east-1' })
      const text = JSON.stringify(lines)
      expect(lines.length, 'something was logged').toBeGreaterThan(0)
      for (const bit of secretBits) expect(text, bit).not.toContain(bit)
      if (owner instanceof Error) expect(text).toContain('get-access-key-info')
      else expect(text).toContain('console-api-account-key-set')
    }
  })
})
