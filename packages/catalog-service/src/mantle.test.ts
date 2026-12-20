// Mantle in catalog-service (task 12-20 multi-account-mantle, PR 2): the signed GET /v1/models listing, and the grant
// sync of a confirmed Mantle model (bedrock-mantle:CreateInference on the default project, by model).
import { createServer, type IncomingMessage } from 'node:http'
import type { AddressInfo } from 'node:net'
import { catalogKeys, loadCatalog, publishPointer, readModelsFile, seedModelsFile, setModelState, shippedModelsFile, type PriceCatalog } from '@auto-router/pricing'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { listMantleModels, mantleEndpoint } from './capture-sdk.ts'
import { configFromEnv } from './grant-handler.ts'
import { desiredModels, syncFromStore } from './grant-sync.ts'
import { documentModelIds, documentText, policyDocument } from './grant-policies.ts'
import { runRefresh, type RefreshDeps } from './refresh.ts'
import { committedSnapshot, fakeCapture, FakeIam, MemoryStore, stepClock } from './test-helpers.ts'

const ACCT = '1'.repeat(12)
const REGION = 'us-west-2'
const NOW = '2026-12-20T03:00:00.000Z'
const creds = async () => ({ accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'secret', sessionToken: 'token' })

describe('listMantleModels (fake Mantle on 127.0.0.1)', () => {
  let seen: IncomingMessage | undefined
  let reply: { status: number; body: string } = { status: 200, body: '' }
  const server = createServer((req, res) => { seen = req; res.writeHead(reply.status, { 'content-type': 'application/json' }); res.end(reply.body) })
  let endpoint: URL
  beforeAll(async () => {
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok))
    endpoint = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)
  })
  afterAll(() => new Promise<void>((ok) => server.close(() => ok())))

  it('signs GET /v1/models with the bedrock-mantle signing name and keeps the available ids', async () => {
    reply = { status: 200, body: JSON.stringify({ data: [
      { id: 'openai.gpt-6-astra', object: 'model', status: 'available' }, { id: 'openai.gpt-x', status: 'deprecated' }, { id: 'zai.glm-5' }, { nope: 1 },
    ] }) }
    expect(await listMantleModels(REGION, { endpoint, credentials: creds })).toEqual(['openai.gpt-6-astra', 'zai.glm-5'])
    expect(seen?.method).toBe('GET')
    expect(seen?.url).toBe('/v1/models')
    expect(String(seen?.headers.authorization)).toMatch(/Credential=AKIDEXAMPLE\/\d{8}\/us-west-2\/bedrock-mantle\/aws4_request/)
    expect(seen?.headers['x-amz-security-token']).toBe('token')
  })

  it('throws on a non-200 or a body without data (the capture then records no listing)', async () => {
    reply = { status: 403, body: '{"error":{"message":"secret detail"}}' }
    await expect(listMantleModels(REGION, { endpoint, credentials: creds })).rejects.toThrow(/^bedrock-mantle ListModels: HTTP 403$/)
    reply = { status: 200, body: '{}' }
    await expect(listMantleModels(REGION, { endpoint, credentials: creds })).rejects.toThrow('no data array')
    // A partial or empty answer is a failed listing, never "Mantle offers nothing".
    reply = { status: 200, body: '{"data":[]}' }
    await expect(listMantleModels(REGION, { endpoint, credentials: creds })).rejects.toThrow('empty list')
    reply = { status: 200, body: '{"data":[{"id":"openai.gpt-6-astra"}],"has_more":true}' }
    await expect(listMantleModels(REGION, { endpoint, credentials: creds })).rejects.toThrow('paged answer')
  })

  it('the public endpoint of the Region', () => {
    expect(mantleEndpoint('us-west-2').href).toBe('https://bedrock-mantle.us-west-2.api.aws/')
  })
})

describe('grant sync of a Mantle model', () => {
  function setup() {
    const store = new MemoryStore()
    const iam = new FakeIam(ACCT)
    const file = seedModelsFile(shippedModelsFile(), NOW)
    const catalog = structuredClone(loadCatalog(REGION)) as PriceCatalog
    catalog.version = '2026-12-20.1'
    const from = file.models.find((m) => m.modelId === 'global.openai.gpt-6-astra')!
    file.models.push({ ...structuredClone(from), modelId: 'openai.gpt-6-astra', endpointScope: 'in-region', service: 'mantle', pathPrefix: '/v1', state: 'confirmed' })
    catalog.models.push({ ...structuredClone(catalog.models.find((m) => m.modelId === 'global.openai.gpt-6-astra')!), modelId: 'openai.gpt-6-astra',
      endpointScope: 'in-region', service: 'mantle', pathPrefix: '/v1' })
    store.setJson(catalogKeys.models, file)
    store.setJson(catalogKeys.version('2026-12-20.1'), catalog)
    store.setJson(catalogKeys.current, publishPointer(undefined, '2026-12-20.1', NOW))
    const env = { PREFIX: 'llmar', ROLE_NAME: 'llmar-router-task', REGION, ACCOUNT_ID: ACCT, BASE_UNIVERSE: 'global.openai.gpt-6-astra', PROPAGATION_DELAY_MS: '0' }
    return { store, iam, file, catalog, deps: configFromEnv(env, iam, store, async () => {}, stepClock()) }
  }

  it('desiredModels carries the service; the written policy grants CreateInference on the default project for that model only', async () => {
    const { store, iam, file, catalog, deps } = setup()
    const want = desiredModels(file, catalog, new Set(['global.openai.gpt-6-astra']), new Set(shippedModelsFile().models.map((m) => m.modelId)))
    expect(want.models).toEqual([{ id: 'openai.gpt-6-astra', endpointScope: 'in-region', dialects: ['openai-chat', 'openai-responses'], service: 'mantle' }])
    const r = await syncFromStore({ ...deps, unconfirmDelayMs: 0 })
    expect(r).toMatchObject({ outcome: 'synced', granted: ['openai.gpt-6-astra'] })
    const docs = [...iam.policies.values()].map((p) => JSON.parse(p.versions.find((v) => v.isDefault)!.doc))
    const statements = docs.flatMap((d) => d.Statement)
    expect(statements).toEqual([{ Sid: 'DynMantleInference', Effect: 'Allow', Action: ['bedrock-mantle:CreateInference'],
      Resource: [`arn:aws:bedrock-mantle:${REGION}:${ACCT}:project/default`], Condition: { StringEquals: { 'bedrock-mantle:Model': ['openai.gpt-6-astra'] } } }])
    expect(store.json(catalogKeys.universe).models).toEqual([expect.objectContaining({ modelId: 'openai.gpt-6-astra',
      arns: [`arn:aws:bedrock-mantle:${REGION}:${ACCT}:project/default`] })])
  })
})

describe('refresh with a Mantle listing', () => {
  it('a much shorter Mantle listing changes nothing in the published catalog (review S1)', async () => {
    const snap = committedSnapshot(REGION)
    const astra = snap.foundationModels.find((f) => f.modelId === 'openai.gpt-6-astra')
    if (astra) astra.modelName = 'GPT-6 Astra'
    snap.mantleModelIds = ['openai.gpt-6-astra']
    const store = new MemoryStore()
    store.setJson('config/baked.json', { schemaVersion: 1, version: '0-baked.test', seq: 0, policy: {}, access: { groups: {} } })
    const capture = fakeCapture(snap)
    const deps: RefreshDeps = { store, capture, region: REGION, now: stepClock(), sleep: async () => {}, random: () => 0 }
    await runRefresh(deps, { mode: 'manual' })
    const file = readModelsFile(store.json(catalogKeys.models))
    expect(file.models.find((m) => m.modelId === 'openai.gpt-6-astra')).toMatchObject({ state: 'pending', service: 'mantle' })
    store.setJson(catalogKeys.models, setModelState(file, 'openai.gpt-6-astra', 'confirmed', NOW, 'admin'))
    const published = await runRefresh(deps, { mode: 'manual' })
    expect(published.outcome).toBe('published')
    const inCatalog = () => (store.json(store.json(catalogKeys.current).key) as PriceCatalog).models.some((m) => m.modelId === 'openai.gpt-6-astra')
    expect(inCatalog()).toBe(true)
    const confirmed = () => readModelsFile(store.json(catalogKeys.models)).models.find((m) => m.modelId === 'openai.gpt-6-astra')
    const bump = () => { const r = capture.snapshot.rows['Claude Opus 5.5'] ?? Object.values(capture.snapshot.rows)[0]!; for (const k of Object.keys(r)) r[k] = Number((r[k]! * 1.01).toFixed(6)) }
    capture.snapshot.mantleModelIds = ['xai.grok-4.3']
    const short = await runRefresh(deps, { mode: 'manual' })
    expect(short.mantle).toMatchObject({ listed: true, incomplete: { missing: ['openai.gpt-6-astra'] }, carried: true })
    expect(inCatalog()).toBe(true)
    expect(confirmed()).toMatchObject({ state: 'confirmed' })
    // Review R1: short listings that publish for another reason (a price change) never become the next baseline.
    for (let i = 0; i < 2; i++) {
      bump()
      const r = await runRefresh(deps, { mode: 'manual' })
      expect(r).toMatchObject({ outcome: 'published', mantle: { carried: true } })
      expect(inCatalog()).toBe(true)
      expect(confirmed()).toMatchObject({ state: 'confirmed' })
      expect(confirmed()?.missedRefreshes).toBeUndefined()
    }
    // A failed listing that publishes keeps the baseline too.
    const lister = capture.listMantleModels
    capture.listMantleModels = async () => { throw new Error('bedrock-mantle ListModels: HTTP 403') }
    bump()
    const failed = await runRefresh(deps, { mode: 'manual' })
    expect(failed).toMatchObject({ outcome: 'published', mantle: { listed: false, error: 'bedrock-mantle ListModels: HTTP 403', carried: true } })
    expect(inCatalog()).toBe(true)
    // A full listing again: trusted, nothing carried.
    capture.listMantleModels = lister
    capture.snapshot.mantleModelIds = ['openai.gpt-6-astra', 'xai.grok-4.3']
    const back = await runRefresh(deps, { mode: 'manual' })
    expect(back.mantle?.carried).toBeUndefined()
    expect(back.mantle?.incomplete).toBeUndefined()
    expect(inCatalog()).toBe(true)
  })

  it('a Region dropped from -c accountRegions is not carried into the next snapshot (S6)', async () => {
    const snap = committedSnapshot(REGION)
    snap.mantleModelIds = ['openai.gpt-6-astra']
    const store = new MemoryStore()
    store.setJson('config/baked.json', { schemaVersion: 1, version: '0-baked.test', seq: 0, policy: {}, access: { groups: {} } })
    const capture = fakeCapture(snap)
    const listed: string[] = []
    capture.listMantleModels = async (r: string) => { listed.push(r); return r === 'us-east-1' ? ['openai.gpt-6.3-astra'] : ['openai.gpt-6-astra'] }
    const base: RefreshDeps = { store, capture, region: REGION, now: stepClock(), sleep: async () => {}, random: () => 0 }
    const lastSnapshot = () => store.json([...store.writes].reverse().find((k) => k.startsWith('catalog/snapshots/'))!)
    await runRefresh({ ...base, mantleRegions: ['us-east-1'] }, { mode: 'manual' })
    expect(lastSnapshot().mantleRegionModelIds).toEqual({ 'us-east-1': ['openai.gpt-6.3-astra'] })
    listed.length = 0
    await runRefresh({ ...base, mantleRegions: [] }, { mode: 'manual' })
    expect(listed).toEqual([REGION])
    expect(lastSnapshot().mantleRegionModelIds).toBeUndefined()
  })
})

describe('Mantle grants per Region (N4)', () => {
  it('one statement per Region with the models offered there', () => {
    const doc = policyDocument([
      { id: 'openai.a', endpointScope: 'in-region', dialects: ['openai-chat'], service: 'mantle' },
      { id: 'openai.b', endpointScope: 'in-region', dialects: ['openai-chat'], service: 'mantle', regions: ['us-east-1'] },
      { id: 'openai.c', endpointScope: 'in-region', dialects: ['openai-chat'], service: 'mantle', regions: ['us-east-1', REGION] },
    ], REGION, ACCT)
    expect(doc.Statement.map((s) => [s.Sid, s.Resource, s.Condition])).toEqual([
      ['DynMantleInferenceUsEast1', [`arn:aws:bedrock-mantle:us-east-1:${ACCT}:project/default`], { StringEquals: { 'bedrock-mantle:Model': ['openai.b', 'openai.c'] } }],
      ['DynMantleInference', [`arn:aws:bedrock-mantle:${REGION}:${ACCT}:project/default`], { StringEquals: { 'bedrock-mantle:Model': ['openai.a', 'openai.c'] } }],
    ])
    expect(documentModelIds(documentText(doc))).toEqual(['openai.a', 'openai.b', 'openai.c'])
  })
})
