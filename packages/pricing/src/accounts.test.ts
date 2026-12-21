// Bedrock Accounts (ADR 0006, 0007): the boundary and the configuration document's accounts section; Mantle models of
// other Regions in the catalog (discovery, prices).
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { accountsIssues, apiKeyAccountRefusal, apiKeyRegionAllowed, apiKeyRegionRefusal, modelRegions, validateAccountBoundary, type AccountsContext } from './accounts.ts'
import { buildCatalog, isOffered, type IdsSnapshot, type PriceListSnapshot } from './build.ts'
import { findModel, loadCatalog, validateCatalog } from './catalog.ts'
import { priceIn } from './cost.ts'
import { captureSnapshot, mergeSnapshots, type CaptureClients } from './capture.ts'
import { discover } from './discover.ts'
import { seedModelsFile, shippedModelsFile, toModelMeta, type ModelsFileV2, type StoredModel } from './meta.ts'
import { packageDir } from './test-helpers.ts'
import type { ModelPrice, PriceCatalog } from './types.ts'

const HOME = '111111111111'
const B = '222222222222'
const C = '333333333333'
const NOW = '2026-12-20T00:00:00.000Z'
const catalog = (): PriceCatalog => {
  const c = structuredClone(loadCatalog('us-west-2')) as PriceCatalog
  const astra = findModel(c, 'global.openai.gpt-6-astra') as ModelPrice
  c.models.push({ ...structuredClone(astra), modelId: 'openai.gpt-6.3-astra', endpointScope: 'in-region', service: 'mantle', pathPrefix: '/openai/v1', regions: ['us-east-1'] },
    { ...structuredClone(astra), modelId: 'openai.gpt-6-astra', endpointScope: 'in-region', service: 'mantle', pathPrefix: '/openai/v1', regions: ['us-east-1', 'us-west-2'] })
  return c
}
const ctx = (over: Partial<AccountsContext> = {}): AccountsContext => ({
  boundary: { accountIds: [B, C], orgIds: [], rolePrefix: 'llmar-bedrock-', regions: ['us-east-1'] }, homeAccountId: HOME, deployRegion: 'us-west-2', catalog: catalog(), ...over,
})
const homeEast = { code: 'home-use1', accountId: HOME, region: 'us-east-1', enabled: true, weight: 100, models: ['openai.gpt-6.3-astra'] }
const bEast = { code: 'b-use1', accountId: B, region: 'us-east-1', roleArn: `arn:aws:iam::${B}:role/llmar-bedrock-invoke`, externalId: 'ext-1234', enabled: true, weight: 50, models: ['openai.gpt-6.3-astra'] }

describe('account boundary', () => {
  it('validates ids, orgs, prefix and Regions', () => {
    expect(validateAccountBoundary({ accountIds: [B], orgIds: ['o-abcdefghij'], rolePrefix: 'llmar-bedrock-', regions: ['us-east-1'] }).regions).toEqual(['us-east-1'])
    expect(() => validateAccountBoundary({ accountIds: ['12'], orgIds: [], rolePrefix: '', regions: [] })).toThrow(/accountIds/)
    expect(() => validateAccountBoundary({ accountIds: [], orgIds: ['org'], rolePrefix: 'a b', regions: ['x'] })).toThrow(/orgIds[\s\S]*regions[\s\S]*rolePrefix|orgIds/)
  })
  it('apiKeyAccounts (ADR 0009): any is kept, boundary (the default) is dropped, anything else refused', () => {
    const b = { accountIds: [B], orgIds: [], rolePrefix: 'llmar-bedrock-', regions: ['us-east-1'] }
    expect(validateAccountBoundary({ ...b, apiKeyAccounts: 'any' })).toEqual({ ...b, apiKeyAccounts: 'any' })
    expect(JSON.stringify(validateAccountBoundary({ ...b, apiKeyAccounts: 'boundary' }))).toBe(JSON.stringify(validateAccountBoundary(b)))
    expect(Object.keys(validateAccountBoundary(b))).toEqual(['accountIds', 'orgIds', 'rolePrefix', 'regions'])
    expect(() => validateAccountBoundary({ ...b, apiKeyAccounts: 'all' })).toThrow(/apiKeyAccounts: boundary \| any/)
    expect(() => validateAccountBoundary({ ...b, apiKeyAccounts: true })).toThrow(/apiKeyAccounts/)
  })
})

describe('accounts section', () => {
  it('accepts a Home-account Account in another Region (no role) and a cross-account one (role + ExternalId)', () => {
    expect(accountsIssues({ homeWeight: 0, accounts: [homeEast, bEast] }, ctx())).toEqual([])
  })
  it('refuses Accounts outside the boundary, bad roles, a role on the Home account and runtime models outside the deploy Region', () => {
    const issues = accountsIssues({ accounts: [
      { ...bEast, code: 'x1', accountId: '444444444444', roleArn: 'arn:aws:iam::444444444444:role/llmar-bedrock-x' },
      { ...bEast, code: 'x2', region: 'eu-west-1' },
      { ...bEast, code: 'x3', accountId: C, roleArn: `arn:aws:iam::${C}:role/other-role` },
      { ...bEast, code: 'x4', accountId: C, roleArn: `arn:aws:iam::${B}:role/llmar-bedrock-x`, externalId: 'x' },
      { ...homeEast, code: 'x5', region: 'us-east-1', roleArn: `arn:aws:iam::${HOME}:role/llmar-bedrock-x` },
      { ...homeEast, code: 'x6', region: 'us-east-1', accountId: HOME, models: ['global.openai.gpt-6-astra', 'nope.model'] },
      { ...homeEast, code: 'home' },
      { ...homeEast, code: 'x7', region: 'us-west-2' },
    ] }, ctx())
    const has = (s: string) => expect(issues.some((i) => i.includes(s)), s).toBe(true)
    has('(x1).accountId: outside the Account boundary')
    has('(x2).region: outside the Account boundary')
    has("(x3).roleArn: the role name must start with the Account boundary's prefix")
    has('(x4).roleArn: arn:aws:iam::<accountId>:role/<name>')
    has('(x4).externalId')
    has('(x5): an Account in the Home AWS account is signed by the task role')
    has("(x6).models: 'global.openai.gpt-6-astra' is a bedrock-runtime model")
    has("(x6).models: 'nope.model' is not in the catalog")
    has("(home).code: 'home' is the Home account")
    has('(x7): the Home account in the deploy Region is implicit')
    expect(issues.join('\n')).not.toContain('ext-1234')
  })
  it('a deployment without a boundary allows no other AWS accounts; Regions per model', () => {
    const none = ctx({ boundary: { accountIds: [], orgIds: [], rolePrefix: '', regions: [] } })
    expect(accountsIssues({ accounts: [bEast] }, none).some((i) => i.includes('allows no Accounts in other AWS accounts'))).toBe(true)
    expect(accountsIssues({ accounts: [{ ...bEast, models: ['openai.gpt-6.3-astra'] }] }, ctx({ boundary: { accountIds: [], orgIds: ['o-abcdefghij'], rolePrefix: 'llmar-bedrock-', regions: ['us-east-1'] } }))).toEqual([])
    const c = catalog()
    expect(modelRegions(findModel(c, 'openai.gpt-6.3-astra')!, 'us-west-2')).toEqual(['us-east-1'])
    expect(modelRegions(findModel(c, 'global.openai.gpt-6-astra')!, 'us-west-2')).toEqual(['us-west-2'])
  })
})

describe('Mantle models of other Regions', () => {
  const readJson = <T>(f: string): T => JSON.parse(readFileSync(`${packageDir}data/${f}`, 'utf8')) as T
  const snap = () => {
    const s = mergeSnapshots(readJson<PriceListSnapshot>('snapshots/price-list.us-west-2.json'), readJson<IdsSnapshot>('snapshots/bedrock-ids.us-west-2.json'))
    s.foundationModels.push({ modelId: 'openai.gpt-6.3-astra', inferenceTypesSupported: ['INFERENCE_PROFILE'], modelName: 'GPT-6.3 Astra' })
    s.mantleModelIds = ['openai.gpt-6-astra']
    s.mantleRegionModelIds = { 'us-east-1': ['openai.gpt-6-astra', 'openai.gpt-6.3-astra'] }
    s.regionRows = { 'us-east-1': { 'OpenAI GPT-6.3 Astra': { input_tokens_standard: 8.8, output_tokens_standard: 44, cache_read_tokens_standard: 0.44, cache_write_tokens_30m_standard: 11,
      input_tokens_long_ctx_standard: 17.6, output_tokens_long_ctx_standard: 66, cache_read_tokens_long_ctx_standard: 0.88, cache_write_tokens_30m_long_ctx_standard: 22 } } }
    return s
  }
  const get = (f: ModelsFileV2, id: string) => f.models.find((m) => m.modelId === id) as StoredModel

  it('discovers a model listed only in another Region with its Regions and that Region\'s prices', () => {
    const r = discover(seedModelsFile(shippedModelsFile(), NOW), snap(), NOW)
    expect(get(r.file, 'openai.gpt-6.3-astra')).toMatchObject({ service: 'mantle', regions: ['us-east-1'], pathPrefix: '/openai/v1', sku: { name: 'OpenAI GPT-6.3 Astra' } })
    expect(get(r.file, 'openai.gpt-6-astra').regions).toEqual(['us-east-1', 'us-west-2'])
    const s = snap()
    const meta = { ...toModelMeta(get(r.file, 'openai.gpt-6.3-astra')) }
    const built = buildCatalog({ schemaVersion: 1, models: [meta] }, { capturedAt: '2026-12-20', region: 'us-west-2', rows: s.rows, fallback: s.fallback, regionRows: s.regionRows! }, s)
    expect(built.models[0]).toMatchObject({ modelId: 'openai.gpt-6.3-astra', regions: ['us-east-1'], price: { input: 8.8, output: 44, cacheRead: 0.44 }, priceSource: 'price-list:us-east-1' })
  })

  it('a failed listing of one Region keeps that Region; a known one drops it', () => {
    const m = { modelId: 'openai.gpt-6.3-astra', endpointScope: 'in-region' as const, service: 'mantle' as const, regions: ['us-east-1'] }
    const ids = (east?: string[]): IdsSnapshot => ({ region: 'us-west-2', inferenceProfileIds: [], foundationModels: [], mantleModelIds: [], ...(east ? { mantleRegionModelIds: { 'us-east-1': east } } : {}) })
    expect(isOffered(m, ids())).toBe(true)
    expect(isOffered(m, ids([]))).toBe(false)
    expect(isOffered(m, ids(['openai.gpt-6.3-astra']))).toBe(true)
  })

  it('capture lists each Region and reads its prices; a failed Region has no key', async () => {
    const calls: string[] = []
    const clients: CaptureClients = {
      async *getProducts({ regionCode }) { calls.push(`prices:${regionCode}`) },
      listInferenceProfiles: async () => [], listFoundationModels: async () => [{ modelId: 'openai.gpt-6.3-astra', modelName: 'GPT-6.3 Astra', inferenceTypesSupported: ['INFERENCE_PROFILE'] }],
      listMantleModels: async (r) => { if (r === 'eu-west-1') throw new Error('403'); return r === 'us-east-1' ? ['openai.gpt-6.3-astra'] : ['openai.gpt-6-astra'] },
    }
    const s = await captureSnapshot(clients, { region: 'us-west-2', skuNames: [], mantleRegions: ['us-east-1', 'eu-west-1'] })
    expect(s.mantleModelIds).toEqual(['openai.gpt-6-astra'])
    expect(s.mantleRegionModelIds).toEqual({ 'us-east-1': ['openai.gpt-6.3-astra'] })
    expect(calls).toContain('prices:us-east-1')
  })

  it('a model offered in both Regions carries the other Region\'s prices; priceIn picks the serving Region\'s (N6)', () => {
    const r = discover(seedModelsFile(shippedModelsFile(), NOW), snap(), NOW)
    const s = snap()
    const meta = { ...toModelMeta(get(r.file, 'openai.gpt-6.3-astra')), regions: ['us-east-1', 'us-west-2'] }
    const west = { input_tokens_standard: 8, output_tokens_standard: 40, cache_read_tokens_standard: 0.4, cache_write_tokens_30m_standard: 10,
      input_tokens_long_ctx_standard: 16, output_tokens_long_ctx_standard: 60, cache_read_tokens_long_ctx_standard: 0.8, cache_write_tokens_30m_long_ctx_standard: 20 }
    const built = buildCatalog({ schemaVersion: 1, models: [meta] }, { capturedAt: '2026-12-20', region: 'us-west-2', rows: { ...s.rows, 'OpenAI GPT-6.3 Astra': west }, fallback: s.fallback, regionRows: s.regionRows! },
      { ...s, mantleModelIds: ['openai.gpt-6.3-astra'] })
    const e = built.models[0]!
    expect(e).toMatchObject({ price: { input: 8, output: 40 }, priceSource: 'price-list:us-west-2' })
    expect(e.regionPrices?.['us-east-1']).toMatchObject({ price: { input: 8.8, output: 44 }, priceSource: 'price-list:us-east-1' })
    expect(() => validateCatalog({ ...built, models: [e] })).not.toThrow()
    expect(priceIn(e, 'us-east-1')).toMatchObject({ price: { input: 8.8 }, longContext: { price: { input: 17.6 } }, priceSource: 'price-list:us-east-1' })
    expect(priceIn(e, 'us-east-1').regionPrices).toBeUndefined()
    expect(priceIn(e, 'us-west-2')).toBe(e)
    expect(priceIn(e, undefined)).toBe(e)
    expect(() => validateCatalog({ ...built, models: [{ ...e, regionPrices: { 'eu-west-1': e.regionPrices!['us-east-1']! } }] })).toThrow(/not one of regions/)
  })

  it('a Mantle model that moved to another Region stays offered: no retire-then-reoffer flap (S5)', () => {
    const first = discover(seedModelsFile(shippedModelsFile(), NOW), snap(), NOW).file
    const x = get(first, 'openai.gpt-6-astra')
    const file: ModelsFileV2 = { ...first, models: first.models.map((m) => (m.modelId === x.modelId ? { ...m, regions: undefined } : m)) }
    delete (file.models.find((m) => m.modelId === x.modelId) as StoredModel).regions
    const s = snap()
    s.mantleModelIds = [] // us-west-2 stops listing it
    s.mantleRegionModelIds = { 'us-east-1': ['openai.gpt-6-astra', 'openai.gpt-6.3-astra'] }
    const r = discover(file, s, NOW, { mantleRegions: ['us-east-1'] })
    const after = get(r.file, 'openai.gpt-6-astra')
    expect(after).toMatchObject({ regions: ['us-east-1'], state: x.state })
    expect(after.state).not.toBe('retired')
    expect(after.missedRefreshes).toBeUndefined()
    expect(r.changes.filter((c) => c.modelId === 'openai.gpt-6-astra').map((c) => c.kind)).not.toContain('reoffered')
  })

  it('a Region dropped from the deployment drops out of the models\' Regions (S6)', () => {
    const first = discover(seedModelsFile(shippedModelsFile(), NOW), snap(), NOW).file
    const s = snap()
    delete s.mantleRegionModelIds // us-east-1 is no longer listed at all
    const kept = discover(first, s, NOW, { mantleRegions: ['us-east-1'] }) // still configured, listing unknown: kept
    expect(get(kept.file, 'openai.gpt-6-astra').regions).toEqual(['us-east-1', 'us-west-2'])
    expect(get(kept.file, 'openai.gpt-6.3-astra').regions).toEqual(['us-east-1'])
    const dropped = discover(first, s, NOW, { mantleRegions: [] })
    expect(get(dropped.file, 'openai.gpt-6-astra').regions).toBeUndefined() // the deploy Region only
    expect(get(dropped.file, 'openai.gpt-6.3-astra').missedRefreshes ?? get(dropped.file, 'openai.gpt-6.3-astra').state).not.toBe(get(kept.file, 'openai.gpt-6.3-astra').missedRefreshes ?? get(kept.file, 'openai.gpt-6.3-astra').state)
  })

  it('a failed Price List read of an Account Region never fails the capture (N5); mantle=off skips the deploy Region listing (N7)', async () => {
    const listed: string[] = []
    const clients: CaptureClients = {
      async *getProducts({ regionCode }) { if (regionCode === 'us-east-1') throw new Error('ThrottlingException') },
      listInferenceProfiles: async () => [], listFoundationModels: async () => [],
      listMantleModels: async (r) => { listed.push(r); return ['openai.gpt-6.3-astra'] },
    }
    const s = await captureSnapshot(clients, { region: 'us-west-2', skuNames: ['OpenAI GPT-6.3 Astra'], mantleRegions: ['us-east-1'], mantleDeployRegion: false, fallbackRegion: 'us-west-2' })
    expect(listed).toEqual(['us-east-1'])
    expect(s.mantleModelIds).toBeUndefined()
    expect(s.mantleListingError).toBeUndefined()
    expect(s.mantleRegionModelIds).toEqual({ 'us-east-1': ['openai.gpt-6.3-astra'] })
    expect(s.regionRows).toBeUndefined()
  })
})

describe('API key Accounts (ADR 0008)', () => {
  const bKey = { code: 'b-key', accountId: B, region: 'us-east-1', auth: 'apiKey', enabled: true, weight: 50, models: ['openai.gpt-6.3-astra'] }
  const keyCtx = (over: Partial<AccountsContext> = {}) => ctx({ apiKeys: true, ...over })
  it('accepts an API key Account inside the boundary, with Mantle OpenAI-dialect models and no role', () => {
    expect(accountsIssues({ accounts: [bKey, { ...bEast, accountId: C, roleArn: `arn:aws:iam::${C}:role/llmar-bedrock-invoke`, auth: 'role' }] }, keyCtx())).toEqual([])
  })
  it('missing auth is role: existing documents validate as before', () => {
    expect(accountsIssues({ accounts: [bEast] }, ctx())).toEqual([])
    expect(accountsIssues({ accounts: [{ ...bEast, auth: 'sso' }] }, ctx()).some((i) => i.includes('.auth: role | apiKey'))).toBe(true)
  })
  it('refuses API key Accounts without the deploy flag, in the Home account, outside the boundary, with a role, or with other models', () => {
    const has = (issues: string[], s: string) => expect(issues.some((i) => i.includes(s)), s).toBe(true)
    has(accountsIssues({ accounts: [bKey] }, ctx()), 'allows no API key Accounts (-c mantleApiKeys=on)')
    const issues = accountsIssues({ accounts: [
      { ...bKey, code: 'k1', accountId: HOME },
      { ...bKey, code: 'k2', accountId: '444444444444' },
      { ...bKey, code: 'k3', accountId: C, roleArn: `arn:aws:iam::${C}:role/llmar-bedrock-invoke`, externalId: 'ext-1234' },
      { ...bKey, code: 'k4', region: 'us-west-2', accountId: C, models: ['global.anthropic.claude-sonnet-5-5'] },
    ] }, keyCtx())
    has(issues, '(k1).accountId: the Home AWS account cannot be an API key Account')
    has(issues, '(k2).accountId: outside the Account boundary')
    has(issues, '(k3): an API key Account has no roleArn and no externalId')
    has(issues, "(k4).models: 'global.anthropic.claude-sonnet-5-5' is not a Mantle model of the OpenAI dialects only")
    has(accountsIssues({ accounts: [bKey] }, keyCtx({ boundary: { accountIds: [], orgIds: [], rolePrefix: '', regions: ['us-east-1'] } })), '(b-key).accountId: outside the Account boundary (add the account to the deploy setting accountIds')
  })
  it('an Organization boundary admits any account (the endpoint policy enforces it)', () => {
    expect(accountsIssues({ accounts: [{ ...bKey, accountId: '444444444444' }] }, keyCtx({ boundary: { accountIds: [], orgIds: ['o-abcdefghij'], rolePrefix: '', regions: ['us-east-1'] } }))).toEqual([])
  })
  it('apiKeyAccounts any (ADR 0009): an API key Account in any other account; Home, Regions and role Accounts still bounded', () => {
    const has = (issues: string[], s: string) => expect(issues.some((i) => i.includes(s)), s).toBe(true)
    const anyB = (b: Partial<AccountsContext['boundary']> = {}) => keyCtx({ boundary: { accountIds: [B, C], orgIds: [], rolePrefix: 'llmar-bedrock-', regions: ['us-east-1'], apiKeyAccounts: 'any', ...b } })
    const outside = { ...bKey, code: 'k-out', accountId: '444444444444' }
    expect(accountsIssues({ accounts: [outside, bKey] }, anyB())).toEqual([])
    // No accounts and no Organizations in the boundary at all: API key Accounts still may be anywhere.
    expect(accountsIssues({ accounts: [outside] }, anyB({ accountIds: [], rolePrefix: '' }))).toEqual([])
    expect(accountsIssues({ accounts: [outside] }, anyB({ accountIds: [], orgIds: ['o-abcdefghij'] }))).toEqual([])
    has(accountsIssues({ accounts: [{ ...outside, accountId: HOME }] }, anyB()), '(k-out).accountId: the Home AWS account cannot be an API key Account')
    has(accountsIssues({ accounts: [{ ...outside, region: 'eu-west-1' }] }, anyB()), '(k-out).region: one of us-west-2, us-east-1 (add the Region to the deploy setting accountRegions')
    has(accountsIssues({ accounts: [outside] }, ctx({ boundary: anyB().boundary })), 'allows no API key Accounts (-c mantleApiKeys=on)')
    // Role Accounts keep every check.
    const roleOut = { ...bEast, code: 'r-out', accountId: '444444444444', roleArn: 'arn:aws:iam::444444444444:role/llmar-bedrock-invoke' }
    has(accountsIssues({ accounts: [roleOut] }, anyB()), '(r-out).accountId: outside the Account boundary')
    has(accountsIssues({ accounts: [roleOut] }, anyB({ accountIds: [], rolePrefix: '' })), '(r-out).accountId: this deployment allows no Accounts in other AWS accounts')
    has(accountsIssues({ accounts: [{ ...bEast, roleArn: `arn:aws:iam::${B}:role/other` }] }, anyB()), "must start with the Account boundary's prefix")
    // The same documents under boundary (the default) are refused exactly as before.
    has(accountsIssues({ accounts: [outside] }, keyCtx()), '(k-out).accountId: outside the Account boundary (add the account to the deploy setting accountIds')
  })
  it('accountServes skips a model an API key Account cannot call', async () => {
    const { accountServes } = await import('./accounts.ts')
    const c = catalog()
    const astra = c.models.find((m) => m.modelId === 'openai.gpt-6.3-astra') as ModelPrice
    expect(accountServes(bKey as never, 'openai.gpt-6.3-astra', astra, 'us-west-2')).toBe(true)
    expect(accountServes(bKey as never, 'openai.gpt-6.3-astra', { ...astra, dialects: ['openai-chat', 'anthropic-messages'] }, 'us-west-2')).toBe(false)
    expect(accountServes({ ...bKey, auth: 'role' } as never, 'openai.gpt-6.3-astra', { ...astra, dialects: ['openai-chat', 'anthropic-messages'] }, 'us-west-2')).toBe(true)
  })
})

describe('API key Account save-time refusals (ADR 0008)', () => {
  const ids = { accountIds: ['222222222222'], orgIds: [], rolePrefix: 'llmar-bedrock-', regions: ['us-east-1'] }
  it('names the Home account, or the deploy setting for an account or Region outside the boundary', () => {
    expect(apiKeyAccountRefusal(ids, '111111111111', '111111111111')).toMatch(/^accountId: the Home AWS account cannot be an API key Account/)
    expect(apiKeyAccountRefusal(ids, '111111111111', '222222222222')).toBeUndefined()
    expect(apiKeyAccountRefusal(ids, '111111111111', '444444444444')).toMatch(/^accountId: outside the Account boundary \(add the account to the deploy setting accountIds/)
    const org = { ...ids, accountIds: [], orgIds: ['o-abcdefghij'] }
    expect(apiKeyAccountRefusal(org, '111111111111', '444444444444')).toBeUndefined()
    expect(apiKeyAccountRefusal(org, '111111111111', '111111111111')).toMatch(/Home AWS account/)
    expect([apiKeyRegionAllowed(ids, 'us-west-2', 'us-west-2'), apiKeyRegionAllowed(ids, 'us-west-2', 'us-east-1'), apiKeyRegionAllowed(ids, 'us-west-2', 'eu-west-1'), apiKeyRegionAllowed(ids, 'us-west-2', 7)])
      .toEqual([true, true, false, false])
    expect(apiKeyRegionRefusal(ids, 'us-west-2')).toBe('region: one of us-west-2, us-east-1 (add the Region to the deploy setting accountRegions and deploy its stacks)')
  })
})
