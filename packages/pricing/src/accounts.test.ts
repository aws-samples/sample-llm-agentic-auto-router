// Bedrock Accounts (ADR 0006, 0007): the boundary and the configuration document's accounts section; Mantle models of
// other Regions in the catalog (discovery, prices).
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { accountsIssues, modelRegions, validateAccountBoundary, type AccountsContext } from './accounts.ts'
import { buildCatalog, isOffered, type IdsSnapshot, type PriceListSnapshot } from './build.ts'
import { findModel, loadCatalog } from './catalog.ts'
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
})
