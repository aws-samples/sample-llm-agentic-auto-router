// Bedrock Accounts in the console (ADR 0006, 0007; task 12-20 multi-account-mantle PR 3): the accounts section of the
// config document, validated by the router's validator under the deployment's Account boundary, and the accounts view.
import { describe, expect, it } from 'vitest'
import { EXTERNAL_ID_MASK } from '@auto-router/console-contract'
import { BAKED, baseDocument, call, ev, setup, type Setup } from './test-fixtures.ts'

const HOME = '111111111111'
const B = '222222222222'
const boundary = { accountIds: [B], orgIds: [], rolePrefix: 'llmar-bedrock-', regions: ['us-east-1'] }
const b = { code: 'b', accountId: B, roleArn: `arn:aws:iam::${B}:role/llmar-bedrock-invoke`, externalId: 'ext-0001', enabled: true, weight: 50, models: ['global.openai.gpt-6.1-sol'] }

function deployed(withBoundary = true): Setup {
  const s = setup()
  if (withBoundary) s.deps.env.accounts = { boundary, homeAccountId: HOME }
  return s
}
const docWith = (accounts: unknown) => ({ ...(baseDocument() as unknown as Record<string, unknown>), accounts })
const validate = (s: Setup, document: unknown) => call(s.handler, ev('POST', '/api/admin/config/validate', { body: { document } }))

describe('accounts section', () => {
  it('an Account inside the boundary validates; one outside it gets an accounts issue at its field', async () => {
    const s = deployed()
    const region = s.deps.env.region
    expect((await validate(s, docWith({ homeWeight: 0, accounts: [{ ...b, region }] }))).body).toMatchObject({ ok: true })
    const r = await validate(s, docWith({ accounts: [{ ...b, region, accountId: '999999999999', roleArn: 'arn:aws:iam::999999999999:role/llmar-bedrock-x' }] }))
    expect(r.body.ok).toBe(false)
    expect(r.body.issues).toEqual([{ path: '/accounts/accounts/0/accountId', code: 'accounts', rule: 'account-outside-boundary', message: 'outside the Account boundary' }])
  })
  it('without a deployment boundary the section is an unknown field', async () => {
    const r = await validate(deployed(false), docWith({ accounts: [] }))
    expect(r.body.ok).toBe(false)
  })
  it('GET /api/admin/accounts: the boundary, the Home account at weight 100, and no Accounts before a document has some', async () => {
    const s = deployed()
    const v = await call(s.handler, ev('GET', '/api/admin/accounts'))
    expect(v.status).toBe(200)
    expect(v.body).toEqual({ boundary, home: { code: 'home', accountId: HOME, region: s.deps.env.region, weight: 100 }, accounts: [], source: 'none', apiKeys: false })
    expect(BAKED).toBeTruthy()
  })
  it('ExternalIds are write-only: masked in every answer; a save with the mask keeps the stored value (N3)', async () => {
    const s = deployed()
    const region = s.deps.env.region
    const act = (document: unknown, baseVersion: string) => call(s.handler, ev('POST', '/api/admin/config/activate', { body: { document, comment: 'accounts', baseVersion } }))
    const first = await act(docWith({ accounts: [{ ...b, region }] }), BAKED)
    expect(first.status, JSON.stringify(first.body)).toBe(201)
    expect(first.body.version.changed).toEqual(['accounts'])
    const v1 = first.body.version.version as string
    const stored = () => [...s.objects.objects.entries()].filter(([k]) => k === 'config/active.json').map(([, v]) => JSON.parse(typeof v === 'string' ? v : (v as { body: string }).body))
    expect(JSON.stringify(stored())).toContain('ext-0001')
    // Every answer masks it.
    const view = await call(s.handler, ev('GET', '/api/admin/accounts'))
    expect(view.body.accounts[0].externalId).toBe(EXTERNAL_ID_MASK)
    const cfg = await call(s.handler, ev('GET', '/api/admin/config'))
    expect(JSON.stringify(cfg.body)).not.toContain('ext-0001')
    expect(cfg.body.active.document.accounts.accounts[0].externalId).toBe(EXTERNAL_ID_MASK)
    const ver = await call(s.handler, ev('GET', `/api/admin/config/versions/${v1}`))
    expect(JSON.stringify(ver.body)).not.toContain('ext-0001')
    // The editor sends the masked document back (weight changed): valid, and the stored value is kept.
    const edited = structuredClone(cfg.body.active.document)
    edited.accounts.accounts[0].weight = 70
    expect((await validate(s, edited)).body).toMatchObject({ ok: true })
    const draft = await call(s.handler, ev('PUT', '/api/admin/config/draft', { body: { document: edited, baseVersion: v1 } }))
    expect(JSON.stringify(draft.body)).not.toContain('ext-0001')
    const second = await act(edited, v1)
    expect(second.status, JSON.stringify(second.body)).toBe(201)
    expect(stored()[0].accounts.accounts[0]).toMatchObject({ weight: 70, externalId: 'ext-0001' })
    // An ExternalId changed in the draft: a mask sent back later (the editor reloaded) means the draft's value.
    const rotated = structuredClone(edited)
    rotated.accounts.accounts[0].externalId = 'ext-0002'
    const v2 = second.body.version.version as string
    expect((await call(s.handler, ev('PUT', '/api/admin/config', { body: { document: rotated, baseVersion: v2 } }))).status).toBe(200)
    const reloaded = (await call(s.handler, ev('GET', '/api/admin/config'))).body.draft.document
    expect(reloaded.accounts.accounts[0].externalId).toBe(EXTERNAL_ID_MASK)
    reloaded.accounts.accounts[0].weight = 60
    expect((await call(s.handler, ev('PUT', '/api/admin/config', { body: { document: reloaded, baseVersion: v2 } }))).status).toBe(200)
    expect(JSON.parse(JSON.stringify(await s.deps.console.getDraft())).document.accounts.accounts[0]).toMatchObject({ weight: 60, externalId: 'ext-0002' })
    const third = await act(reloaded, v2)
    expect(third.status, JSON.stringify(third.body)).toBe(201)
    expect(stored()[0].accounts.accounts[0]).toMatchObject({ weight: 60, externalId: 'ext-0002' })
    // A mask for an Account with another role or account matches nothing: refused, never saved.
    const other = structuredClone(edited)
    other.accounts.accounts[0].roleArn = `arn:aws:iam::${B}:role/llmar-bedrock-other`
    const r = await validate(s, other)
    expect(r.body.ok).toBe(false)
    expect(r.body.issues.map((i: { path: string }) => i.path)).toEqual(['/accounts/accounts/0/externalId'])
  })
})

