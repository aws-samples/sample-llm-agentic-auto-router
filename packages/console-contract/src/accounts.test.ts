import { describe, expect, it } from 'vitest'
import { EXTERNAL_ID_MASK, externalIdChanges, maskExternalIds, unmaskExternalIds } from './accounts.ts'

const acct = (over: Record<string, unknown> = {}) => ({ code: 'b', accountId: '222222222222', roleArn: 'arn:aws:iam::222222222222:role/llmar-bedrock-invoke', externalId: 'ext-1', ...over })
const doc = (...accounts: unknown[]) => ({ version: 'v', accounts: { accounts } })

describe('write-only ExternalIds', () => {
  it('masks every set ExternalId without touching the input', () => {
    const d = doc(acct(), { code: 'home-use1', accountId: '111111111111' })
    expect(maskExternalIds(d)).toEqual(doc(acct({ externalId: EXTERNAL_ID_MASK }), { code: 'home-use1', accountId: '111111111111' }))
    expect(d.accounts.accounts[0]).toMatchObject({ externalId: 'ext-1' })
    expect(maskExternalIds({ version: 'v' })).toEqual({ version: 'v' })
  })
  it('restores a mask from the first stored document with the same code, account id and role; else leaves it', () => {
    const sent = doc(acct({ externalId: EXTERNAL_ID_MASK }), acct({ code: 'c', externalId: EXTERNAL_ID_MASK }), acct({ code: 'd', externalId: 'new' }))
    const out = unmaskExternalIds(sent, [undefined, doc(acct({ externalId: 'ext-draft' })), doc(acct(), acct({ code: 'c', roleArn: 'arn:aws:iam::222222222222:role/llmar-bedrock-other' }))])
    expect((out.accounts.accounts as Array<{ externalId?: string }>).map((a) => a.externalId)).toEqual(['ext-draft', EXTERNAL_ID_MASK, 'new'])
  })
})

describe('externalIdChanges', () => {
  it('names the Accounts whose ExternalId the draft changes, for the same account and role only', () => {
    const live = doc(acct(), acct({ code: 'c' }), acct({ code: 'd' }))
    expect(externalIdChanges(doc(acct({ externalId: 'ext-2' }), acct({ code: 'c' }), acct({ code: 'd', roleArn: 'arn:aws:iam::222222222222:role/llmar-bedrock-x', externalId: 'ext-3' })), live)).toEqual(['b'])
    expect(externalIdChanges(doc(acct()), undefined)).toEqual([])
    expect(externalIdChanges(undefined, live)).toEqual([])
  })
})
