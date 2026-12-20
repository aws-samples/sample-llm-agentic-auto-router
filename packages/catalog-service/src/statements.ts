// Bedrock invoke statements: the single source for the CloudFormation grants (infra RouterStack, ConsoleStack, runner)
// and the dynamic grants the catalog-grant Lambda writes (grant-policies.ts). Pure; no AWS SDK.
import type { ModelPrice } from '@auto-router/pricing'

/** Actions of the per-model invoke statements. */
export const INVOKE_ACTIONS = ['bedrock:InvokeModel', 'bedrock:InvokeModelWithResponseStream'] as const
/** Actions of the Responses default-project statement. */
export const PROJECT_ACTIONS = ['bedrock:InvokeModel'] as const
/** Actions of the Mantle statement: inference on the default project (chat completions, responses, messages). */
export const MANTLE_ACTIONS = ['bedrock-mantle:CreateInference'] as const

/** What the statements need from a catalog entry: a `PriceCatalog` satisfies `ScopeCatalog`. */
export type ScopeEntry = Pick<ModelPrice, 'modelId' | 'endpointScope' | 'service' | 'regions'>
export interface ScopeCatalog { readonly models: readonly ScopeEntry[] }

/** `global.anthropic.claude-haiku-5-5` -> `anthropic.claude-haiku-5-5` (the foundation model behind a profile). */
export const baseModelId = (id: string): string => id.replace(/^(global|[a-z]{2,4})\.(?=[a-z]+\.)/, '')

export interface InvokeStatement { sid: string; resources: string[]; conditions?: Record<string, Record<string, string | string[]>> }

/**
 * bedrock:InvokeModel* statements following the documented cross-Region inference IAM patterns:
 * - global profiles: the profile in the deploy Region, the foundation model in that Region, and the global
 *   foundation model `arn:aws:bedrock:::foundation-model/<id>` with aws:RequestedRegion = "unspecified", each
 *   model statement tied to the profile ARNs with bedrock:InferenceProfileArn;
 * - geographic profiles: the profile, and the foundation model in any destination Region of that profile;
 * - in-Region models: the foundation model in the deploy Region.
 */
export function invokeStatements(ids: readonly string[], catalog: ScopeCatalog, region: string, account: string): InvokeStatement[] {
  // Mantle models are not bedrock-runtime resources: mantleStatement grants them.
  const scope = (id: string) => { const m = catalog.models.find((x) => x.modelId === id); return m?.service === 'mantle' ? undefined : m?.endpointScope }
  const profileArn = (id: string) => `arn:aws:bedrock:${region}:${account}:inference-profile/${id}`
  const global = ids.filter((id) => scope(id) === 'global')
  const geo = ids.filter((id) => scope(id) === 'geo')
  const local = ids.filter((id) => scope(id) === 'in-region')
  const profiles = [...global, ...geo]
  const out: InvokeStatement[] = []
  if (profiles.length) {
    out.push({ sid: 'InferenceProfiles', resources: profiles.map(profileArn), conditions: { StringEquals: { 'aws:RequestedRegion': region } } })
    out.push({ sid: 'ProfileModelsInRegion', resources: [...new Set(profiles.map((id) => `arn:aws:bedrock:${region}::foundation-model/${baseModelId(id)}`))],
      conditions: { StringEquals: { 'aws:RequestedRegion': region, 'bedrock:InferenceProfileArn': profiles.map(profileArn) } } })
  }
  if (global.length) {
    out.push({ sid: 'GlobalProfileModels', resources: global.map((id) => `arn:aws:bedrock:::foundation-model/${baseModelId(id)}`),
      conditions: { StringEquals: { 'aws:RequestedRegion': 'unspecified', 'bedrock:InferenceProfileArn': global.map(profileArn) } } })
  }
  if (geo.length) {
    out.push({ sid: 'GeoProfileModels', resources: [...new Set(geo.map((id) => `arn:aws:bedrock:*::foundation-model/${baseModelId(id)}`))],
      conditions: { StringEquals: { 'bedrock:InferenceProfileArn': geo.map(profileArn) } } })
  }
  if (local.length) out.push({ sid: 'InRegionModels', resources: local.map((id) => `arn:aws:bedrock:${region}::foundation-model/${id}`) })
  return out
}

/**
 * The Responses API on bedrock-runtime also authorizes bedrock:InvokeModel on the account's default project
 * (Bedrock User Guide, "Using the Responses API on the bedrock-runtime endpoint" > Permissions). The project
 * authorization carries bedrock:ModelArn (the inference profile the request named), which limits the grant to these
 * models. Stored-response management (GetInvoke/CancelInvoke/DeleteInvoke) is not granted: GET/DELETE are out of scope.
 */
export function responsesProjectStatement(ids: readonly string[], region: string, account: string): InvokeStatement | undefined {
  if (!ids.length) return undefined
  return {
    sid: 'ResponsesDefaultProject',
    resources: [`arn:aws:bedrock:${region}:${account}:project/*`],
    conditions: { StringEquals: { 'bedrock:ModelArn': ids.map((id) => `arn:aws:bedrock:${region}:${account}:inference-profile/${id}`) } },
  }
}

/** The account's default Mantle project: the resource every Mantle inference is authorized on. */
export const mantleProjectArn = (region: string, account: string): string => `arn:aws:bedrock-mantle:${region}:${account}:project/default`

/** The Mantle models among `ids` (catalog entries with service `mantle`), sorted. */
export const mantleIds = (ids: readonly string[], catalog: ScopeCatalog): string[] =>
  ids.filter((id) => catalog.models.some((m) => m.modelId === id && m.service === 'mantle')).sort()

/** The Regions of the Mantle models among `ids` (their catalog `regions`, else `region`), sorted. */
export const mantleRegionsFor = (ids: readonly string[], catalog: ScopeCatalog, region: string): string[] =>
  [...new Set(ids.flatMap((id) => { const m = catalog.models.find((x) => x.modelId === id); return m?.service === 'mantle' ? (m.regions?.length ? m.regions : [region]) : [] }))].sort()

/**
 * bedrock-mantle:CreateInference on the default project of each Region (the deploy Region, or the Home AWS account's
 * Accounts in other Regions, which the task role signs for itself), limited to these models with the
 * bedrock-mantle:Model condition key (Service Authorization Reference, Amazon Bedrock Powered by AWS Mantle).
 * Undefined for none. `regions` may be one Region (a string) for the deploy Region alone.
 */
export function mantleStatement(ids: readonly string[], regions: string | readonly string[], account: string): InvokeStatement | undefined {
  if (!ids.length) return undefined
  const rs = typeof regions === 'string' ? [regions] : [...new Set(regions)].sort()
  return { sid: 'MantleInference', resources: rs.map((r) => mantleProjectArn(r, account)), conditions: { StringEquals: { 'bedrock-mantle:Model': [...ids].sort() } } }
}

/** `MantleInference` for the deploy Region, `MantleInference<Region>` (e.g. `MantleInferenceUsEast1`) for another. */
export const mantleSid = (region: string, deployRegion: string): string =>
  region === deployRegion ? 'MantleInference' : `MantleInference${region.split('-').map((p) => p.charAt(0).toUpperCase() + p.slice(1)).join('')}`

/**
 * One mantleStatement per Region, each with the Mantle models among `ids` offered there (their catalog `regions`, else
 * the deploy Region), so a model is granted only in the Regions that list it. `allowed`: the Regions to grant in (the
 * others are left out); absent = every Region the models list.
 */
export function mantleStatements(ids: readonly string[], catalog: ScopeCatalog, region: string, account: string, allowed?: readonly string[]): InvokeStatement[] {
  const byRegion = new Map<string, string[]>()
  for (const id of mantleIds(ids, catalog)) {
    const m = catalog.models.find((x) => x.modelId === id)
    for (const r of m?.regions?.length ? m.regions : [region]) {
      if (allowed && !allowed.includes(r)) continue
      byRegion.set(r, [...(byRegion.get(r) ?? []), id])
    }
  }
  return [...byRegion.keys()].sort().map((r) => ({ ...(mantleStatement(byRegion.get(r)!, r, account) as InvokeStatement), sid: mantleSid(r, region) }))
}

/**
 * The Bedrock part of the router task role's permissions boundary: every resource shape invokeStatements and
 * responsesProjectStatement and (with `mantle`) mantleStatement can produce, and nothing else. No conditions: the identity policies carry them.
 * The foundation-model ARN without a Region is listed on its own (not left to `*` matching an empty segment).
 */
export interface BoundaryStatement { sid: string; actions: readonly string[]; resources: string[] }
export function boundaryBedrockStatements(region: string, account: string, opts: { mantle?: boolean; mantleRegions?: readonly string[] } = {}): BoundaryStatement[] {
  // The deploy Region with -c mantle=on, plus the Regions of Accounts in the Home AWS account (-c accountRegions).
  const mantle = [...(opts.mantle ? [region] : []), ...(opts.mantleRegions ?? [])]
  return [
    { sid: 'BedrockInvoke', actions: INVOKE_ACTIONS, resources: [`arn:aws:bedrock:${region}:${account}:inference-profile/*`,
      'arn:aws:bedrock:*::foundation-model/*', 'arn:aws:bedrock:::foundation-model/*'] },
    { sid: 'BedrockResponsesProject', actions: PROJECT_ACTIONS, resources: [`arn:aws:bedrock:${region}:${account}:project/*`] },
    // Without -c mantle=on and without Account Regions the boundary allows no Mantle inference.
    ...(mantle.length ? [{ sid: 'BedrockMantleInference', actions: MANTLE_ACTIONS, resources: [...new Set(mantle)].sort().map((r) => mantleProjectArn(r, account)) }] : []),
  ]
}
