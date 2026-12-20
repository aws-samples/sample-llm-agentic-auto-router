// The Mantle Bedrock service in the catalog (task 12-20 multi-account-mantle, PR 2): service and path prefix on the
// entries, Mantle availability from the GET /v1/models listing, mantle SKUs, discovery and id clashes.
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { buildCatalog, isOffered, usageKey, type IdsSnapshot, type PriceListSnapshot } from './build.ts'
import { findModel, loadCatalog, serviceOf, validateCatalog } from './catalog.ts'
import { captureSnapshot, mergeSnapshots, validateSnapshot, type CaptureClients, type CatalogSnapshot } from './capture.ts'
import { addModel, discover, mantleCandidates } from './discover.ts'
import { CatalogError } from './errors.ts'
import { editModel, seedModelsFile, shippedModelsFile, toModelMeta, validateModelsFile, type ModelsFileV2, type StoredModel } from './meta.ts'
import { familyDefaults, type FamilyDefaults } from './templates.ts'
import { packageDir } from './test-helpers.ts'
import type { ModelPrice } from './types.ts'

const NOW = '2026-12-20T00:00:00.000Z'
const readJson = <T>(f: string): T => JSON.parse(readFileSync(`${packageDir}data/${f}`, 'utf8')) as T
/** us-west-2 plus a Mantle listing: GPT-6 Astra (runtime is profile-only), GLM 4.7 (also runtime on-demand: a clash), Grok (unknown provider). */
function usw2(mantle: string[] | undefined = ['openai.gpt-6-astra', 'zai.glm-4.7', 'xai.grok-4.3']): CatalogSnapshot {
  const s = mergeSnapshots(readJson<PriceListSnapshot>('snapshots/price-list.us-west-2.json'), readJson<IdsSnapshot>('snapshots/bedrock-ids.us-west-2.json'))
  const astra = s.foundationModels.find((f) => f.modelId === 'openai.gpt-6-astra')
  if (astra) astra.modelName = 'GPT-6 Astra'
  if (mantle) s.mantleModelIds = mantle
  return s
}
const seeded = (): ModelsFileV2 => seedModelsFile(shippedModelsFile(), NOW)
const get = (f: ModelsFileV2, id: string) => f.models.find((m) => m.modelId === id) as StoredModel
const runtimeEntry = (): ModelPrice => structuredClone(findModel(loadCatalog('us-west-2'), 'global.openai.gpt-6-astra') as ModelPrice)
const mantleEntry = (over: Partial<ModelPrice> = {}): ModelPrice => ({ ...runtimeEntry(), modelId: 'openai.gpt-6-astra', endpointScope: 'in-region', service: 'mantle', pathPrefix: '/v1', ...over })
const catalogOf = (...models: ModelPrice[]) => ({ version: 'x.1', asOf: '2026-12-20', source: 't', region: 'us-west-2', models })

describe('catalog entries', () => {
  it('a mantle entry is valid in-Region with a path prefix; serviceOf defaults to runtime', () => {
    const c = validateCatalog(catalogOf(runtimeEntry(), mantleEntry(), mantleEntry({ modelId: 'openai.gpt-oss-120b', pathPrefix: '/openai/v1' })))
    expect(c.models.map(serviceOf)).toEqual(['runtime', 'mantle', 'mantle'])
    expect(serviceOf(undefined)).toBe('runtime')
  })

  it.each([
    [{ pathPrefix: undefined }, 'pathPrefix: /v1|/openai/v1 required'],
    [{ pathPrefix: '/v2' as never }, 'pathPrefix: /v1|/openai/v1 required'],
    [{ modelId: 'global.openai.gpt-6-astra', endpointScope: 'global' as const }, 'a mantle model is in-region'],
    [{ provider: 'acme', modelId: 'acme/gpt' }, 'a mantle model is a Bedrock model'],
    [{ service: 'other' as never }, "service: invalid 'other'"],
  ])('refuses %j', (over, problem) => {
    expect(() => validateCatalog(catalogOf(mantleEntry(over)))).toThrow(problem)
  })

  it('refuses a path prefix on a runtime entry, and the same id twice', () => {
    expect(() => validateCatalog(catalogOf({ ...runtimeEntry(), pathPrefix: '/v1' }))).toThrow('pathPrefix: only for a mantle model')
    expect(() => validateCatalog(catalogOf(mantleEntry(), mantleEntry()))).toThrow('modelId: duplicate')
  })

  it('stored models carry the service fields into the build input', () => {
    const f = seeded()
    const m = { ...get(f, 'global.openai.gpt-6-astra'), modelId: 'openai.gpt-6-astra', endpointScope: 'in-region' as const, service: 'mantle' as const, pathPrefix: '/v1' as const }
    const file = validateModelsFile({ ...f, models: [...f.models, m] })
    expect(toModelMeta(get(file, 'openai.gpt-6-astra'))).toMatchObject({ service: 'mantle', pathPrefix: '/v1' })
    expect(() => validateModelsFile({ ...f, models: [...f.models, { ...m, pathPrefix: undefined }] })).toThrow(CatalogError)
  })
})

describe('mantle SKUs and availability', () => {
  it('a model on the Mantle service reads the -mantle-…-standard rows (mantle scheme) or the regional rows (gpt)', () => {
    const kimi = { sku: { name: 'Kimi K2.5', scheme: 'mantle' as const, prefix: 'moonshotai.kimi-k2.5-mantle' }, endpointScope: 'in-region' as const, service: 'mantle' as const }
    expect(usageKey(kimi, 'input', false)).toBe('moonshotai.kimi-k2.5-mantle-input-tokens-standard')
    expect(usageKey(kimi, 'output', false, 'flex')).toBe('moonshotai.kimi-k2.5-mantle-output-tokens-flex')
    // The same id on bedrock-runtime in-Region reads the bare rows.
    expect(usageKey({ ...kimi, service: undefined, sku: { ...kimi.sku, prefix: 'moonshotai.kimi-k2.5' } }, 'input', false)).toBe('moonshotai.kimi-k2.5-input-tokens')
    expect(usageKey({ sku: { name: 'OpenAI GPT-6 Astra', scheme: 'gpt' }, endpointScope: 'in-region', service: 'mantle' }, 'input', false)).toBe('input_tokens_standard')
  })

  it('isOffered: the Mantle listing decides; an unknown listing counts as offered', () => {
    const ids: IdsSnapshot = { region: 'r', inferenceProfileIds: [], foundationModels: [], mantleModelIds: ['openai.gpt-6-astra'] }
    const m = { modelId: 'openai.gpt-6-astra', endpointScope: 'in-region' as const, service: 'mantle' as const }
    expect(isOffered(m, ids)).toBe(true)
    expect(isOffered({ ...m, modelId: 'openai.gpt-5.4' }, ids)).toBe(false)
    expect(isOffered({ ...m, modelId: 'openai.gpt-5.4' }, { ...ids, mantleModelIds: undefined })).toBe(true)
    // A runtime in-Region id is not offered by the Mantle listing.
    expect(isOffered({ modelId: 'openai.gpt-6-astra', endpointScope: 'in-region' }, ids)).toBe(false)
  })

  it('buildCatalog prices a Mantle model from its SKU and leaves it out when Mantle stops listing it', () => {
    const s = usw2()
    const meta = { ...toModelMeta(get(seeded(), 'global.openai.gpt-6-astra')), modelId: 'openai.gpt-6-astra', endpointScope: 'in-region' as const, service: 'mantle' as const, pathPrefix: '/v1' as const }
    const prices = { capturedAt: '2026-12-20', region: 'us-west-2', rows: s.rows, fallback: s.fallback }
    const built = buildCatalog({ schemaVersion: 1, models: [meta] }, prices, { ...s, mantleModelIds: ['openai.gpt-6-astra'] })
    expect(built.models[0]).toMatchObject({ modelId: 'openai.gpt-6-astra', service: 'mantle', pathPrefix: '/v1', price: { input: 11, output: 55 } })
    const gone = buildCatalog({ schemaVersion: 1, models: [meta] }, prices, { ...s, mantleModelIds: [] })
    expect(gone.models).toEqual([])
    expect(gone.excluded).toEqual([{ modelId: 'openai.gpt-6-astra', reason: 'not offered in us-west-2 (not in the bedrock-mantle model list)' }])
  })
})

describe('discovery', () => {
  it('adds known-provider Mantle models as pending Mantle models; refuses ids bedrock-runtime also uses', () => {
    const r = discover(seeded(), usw2(), NOW)
    const astra = get(r.file, 'openai.gpt-6-astra')
    // OpenAI models on Mantle use /openai/v1 (model cards; family-defaults gpt mantlePathPrefix).
    expect(astra).toMatchObject({ state: 'pending', service: 'mantle', pathPrefix: '/openai/v1', endpointScope: 'in-region', family: 'gpt', tier: 'frontier',
      sku: { name: 'OpenAI GPT-6 Astra', scheme: 'gpt' } })
    expect(astra.stateReason).toBeUndefined() // priced by its SKU
    expect(r.changes).toContainEqual(expect.objectContaining({ kind: 'added', modelId: 'openai.gpt-6-astra' }))
    // zai.glm-4.7 is a bedrock-runtime on-demand id too: refused. xai is not a family provider: skipped.
    expect(r.mantleClashes).toEqual(['zai.glm-4.7'])
    expect(r.file.models.filter((m) => m.service === 'mantle').map((m) => m.modelId)).toEqual(['openai.gpt-6-astra'])
  })

  it('takes the path prefix from the family defaults, /v1 when the family sets none', () => {
    const d: FamilyDefaults = structuredClone(familyDefaults())
    delete d.families.find((f) => f.family === 'gpt')!.defaults.mantlePathPrefix
    expect(get(discover(seeded(), usw2(), NOW, { defaults: d }).file, 'openai.gpt-6-astra').pathPrefix).toBe('/v1')
  })

  it('a missing Mantle listing changes nothing about Mantle models; a listing without the model counts a miss', () => {
    const first = discover(seeded(), usw2(), NOW).file
    const confirmed = { ...first, models: first.models.map((m) => (m.modelId === 'openai.gpt-6-astra' ? { ...m, state: 'confirmed' as const } : m)) }
    const blind = discover(confirmed, usw2(undefined), NOW)
    expect(get(blind.file, 'openai.gpt-6-astra')).toMatchObject({ state: 'confirmed' })
    expect(get(blind.file, 'openai.gpt-6-astra').missedRefreshes).toBeUndefined()
    const without = discover(confirmed, usw2([]), NOW)
    expect(get(without.file, 'openai.gpt-6-astra')).toMatchObject({ state: 'confirmed', missedRefreshes: 1 })
  })

  it('a Mantle listing that lost most of its confirmed models is ignored (its own guard); acceptIncomplete applies it', () => {
    const first = discover(seeded(), usw2(), NOW).file
    const confirmed = { ...first, models: first.models.map((m) => (m.modelId === 'openai.gpt-6-astra' ? { ...m, state: 'confirmed' as const } : m)) }
    const before = usw2()
    const shrunk = usw2(['xai.grok-4.3'])
    const r = discover(confirmed, shrunk, NOW, { previous: before })
    expect(r.mantleListingIncomplete).toMatchObject({ missing: ['openai.gpt-6-astra'], previouslyOffered: 1 })
    expect(r.listingIncomplete).toBeUndefined()
    expect(get(r.file, 'openai.gpt-6-astra').missedRefreshes).toBeUndefined()
    const forced = discover(confirmed, shrunk, NOW, { previous: before, acceptIncomplete: true })
    expect(forced.mantleListingIncomplete).toBeUndefined()
    expect(get(forced.file, 'openai.gpt-6-astra').missedRefreshes).toBe(1)
  })

  it('a Mantle loss never trips the runtime listing guard (review S2)', () => {
    const first = discover(seeded(), usw2(), NOW).file
    const confirmed = { ...first, models: first.models.map((m) => (m.modelId === 'openai.gpt-6-astra' ? { ...m, state: 'confirmed' as const } : m)) }
    // Only Mantle models of the file are confirmed beyond the shipped ones; dropping all of them is a Mantle matter.
    const r = discover(confirmed, usw2(['xai.grok-4.3']), NOW, { previous: usw2() })
    expect(r.listingIncomplete).toBeUndefined()
    expect(r.mantleListingIncomplete).toBeDefined()
  })

  it('an admin can add a Mantle id of the listing whose provider has no family rule (review N1)', () => {
    const r = addModel(seeded(), usw2(), 'xai.grok-4.3', NOW)
    expect(r.file.models.find((m) => m.modelId === 'xai.grok-4.3')).toMatchObject({ service: 'mantle', pathPrefix: '/v1', state: 'unclassified' })
    expect(() => addModel(seeded(), usw2(), 'xai.grok-9', NOW)).toThrow(/not offered/)
  })

  it('skips LEGACY Mantle ids, as runtime discovery does', () => {
    const s = usw2()
    s.foundationModels.find((f) => f.modelId === 'openai.gpt-6-astra')!.lifecycle = { status: 'LEGACY' }
    expect(discover(seeded(), s, NOW).file.models.some((m) => m.modelId === 'openai.gpt-6-astra')).toBe(false)
  })

  it('an admin can correct a Mantle path prefix; a runtime model cannot have one', () => {
    const f = discover(seeded(), usw2(), NOW).file
    expect(get(f, 'openai.gpt-6-astra').fieldSources.pathPrefix).toBe('template:gpt')
    const edited = editModel(f, 'openai.gpt-6-astra', { pathPrefix: '/v1' }, NOW)
    expect(get(edited, 'openai.gpt-6-astra')).toMatchObject({ pathPrefix: '/v1', fieldSources: { pathPrefix: 'admin' } })
    expect(() => editModel(f, 'global.openai.gpt-6-astra', { pathPrefix: '/v1' }, NOW)).toThrow('pathPrefix: only for a mantle model')
  })

  it('reports a Mantle model of the file whose id bedrock-runtime starts offering', () => {
    const first = discover(seeded(), usw2(), NOW).file
    const s = usw2()
    s.foundationModels.push({ modelId: 'openai.gpt-6-astra-x', inferenceTypesSupported: ['ON_DEMAND'] })
    const withMantle = { ...first, models: first.models.map((m) => (m.modelId === 'openai.gpt-6-astra' ? { ...m, modelId: 'openai.gpt-6-astra-x' } : m)) }
    expect(mantleCandidates(s, withMantle).clashes).toEqual(['openai.gpt-6-astra-x', 'zai.glm-4.7'])
  })
})

describe('capture', () => {
  const clients = (mantle?: () => Promise<string[]>): CaptureClients => ({
    async *getProducts() { /* no rows */ },
    listInferenceProfiles: async () => [],
    listFoundationModels: async () => [],
    ...(mantle ? { listMantleModels: mantle } : {}),
  })
  it('records the provider-filtered Mantle listing, and none when the listing fails', async () => {
    const ok = await captureSnapshot(clients(async () => ['xai.grok-4.3', 'openai.gpt-6-astra', 'openai.gpt-6-astra']), { region: 'us-west-2', skuNames: [] })
    expect(ok.mantleModelIds).toEqual(['openai.gpt-6-astra'])
    expect(validateSnapshot(ok).mantleModelIds).toEqual(['openai.gpt-6-astra'])
    const failed = await captureSnapshot(clients(async () => { throw new Error('403') }), { region: 'us-west-2', skuNames: [] })
    expect(failed.mantleModelIds).toBeUndefined()
    expect(failed.mantleListingError).toBe('403') // logged by catalog-refresh (review N3)
    expect((await captureSnapshot(clients(), { region: 'us-west-2', skuNames: [] })).mantleModelIds).toBeUndefined()
    expect(() => validateSnapshot({ ...ok, mantleModelIds: [1] })).toThrow('mantleModelIds')
  })
})
