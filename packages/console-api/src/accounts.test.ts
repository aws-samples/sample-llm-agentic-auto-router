// Bedrock Accounts in the console (ADR 0006, 0007; task 12-20 multi-account-mantle PR 3): the accounts section of the
// config document, validated by the router's validator under the deployment's Account boundary, and the accounts view.
import { describe, expect, it } from 'vitest'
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
    expect(v.body).toEqual({ boundary, home: { code: 'home', accountId: HOME, region: s.deps.env.region, weight: 100 }, accounts: [], source: 'none' })
    expect(BAKED).toBeTruthy()
  })
})
