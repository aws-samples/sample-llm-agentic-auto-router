// C1's CaptureClients over the SDK: Price List (us-east-1 endpoint, every page, TERM_MATCH regionCode) and Bedrock
// (ListInferenceProfiles SYSTEM_DEFINED, every page; ListFoundationModels) in the deploy Region. Same calls as
// packages/pricing/scripts/capture_prices.py. Mantle models come from bedrock-mantle `GET /v1/models` (SigV4, signing
// name bedrock-mantle; IAM bedrock-mantle:ListModels on the default project), a signed GET without an SDK client.
import { Sha256 } from '@aws-crypto/sha256-js'
import { BedrockClient, ListFoundationModelsCommand, ListInferenceProfilesCommand } from '@aws-sdk/client-bedrock'
import { paginateGetProducts, PricingClient } from '@aws-sdk/client-pricing'
import { HttpRequest } from '@smithy/protocol-http'
import { SignatureV4 } from '@smithy/signature-v4'
import type { CaptureClients } from '@auto-router/pricing'

type Credentials = () => Promise<{ accessKeyId: string; secretAccessKey: string; sessionToken?: string }>
const envCredentials: Credentials = async () => {
  const { AWS_ACCESS_KEY_ID: accessKeyId, AWS_SECRET_ACCESS_KEY: secretAccessKey, AWS_SESSION_TOKEN: sessionToken } = process.env
  if (!accessKeyId || !secretAccessKey) throw new Error('bedrock-mantle: no credentials in the environment')
  return { accessKeyId, secretAccessKey, ...(sessionToken ? { sessionToken } : {}) }
}

/** Mantle's public endpoint in `region` (the refresh Lambda runs outside the VPC). */
export const mantleEndpoint = (region: string): URL => new URL(`https://bedrock-mantle.${region}.api.aws`)

/**
 * The ids `GET /v1/models` lists with status `available`. Throws on any non-200 or unparseable answer (the capture
 * then records no Mantle listing). Errors carry the status only, never the body.
 */
export async function listMantleModels(region: string, o: { fetchImpl?: typeof fetch; credentials?: Credentials; endpoint?: URL } = {}): Promise<string[]> {
  const url = new URL('/v1/models', o.endpoint ?? mantleEndpoint(region))
  const signer = new SignatureV4({ service: 'bedrock-mantle', region, credentials: o.credentials ?? envCredentials, sha256: Sha256 })
  const signed = await signer.sign(new HttpRequest({ method: 'GET', protocol: url.protocol, hostname: url.hostname, ...(url.port ? { port: Number(url.port) } : {}),
    path: url.pathname, headers: { host: url.host, accept: 'application/json' } }))
  const headers: Record<string, string> = {}
  for (const [k, v] of Object.entries(signed.headers)) if (k.toLowerCase() !== 'host') headers[k] = v
  const res = await (o.fetchImpl ?? fetch)(url, { method: 'GET', headers, redirect: 'manual', signal: AbortSignal.timeout(10_000) })
  if (res.status !== 200) { await res.body?.cancel().catch(() => undefined); throw new Error(`bedrock-mantle ListModels: HTTP ${res.status}`) }
  const page = (await res.json()) as { data?: unknown; has_more?: unknown }
  const data = page.data
  if (!Array.isArray(data)) throw new Error('bedrock-mantle ListModels: no data array')
  // A partial or empty answer must not read as "Mantle offers only these" (discover would retire the rest): the
  // listing has no pages today, so a page marker or an empty list counts as a failed listing.
  if (page.has_more === true) throw new Error('bedrock-mantle ListModels: paged answer')
  if (data.length === 0) throw new Error('bedrock-mantle ListModels: empty list')
  return data.flatMap((m) => {
    const { id, status } = (m ?? {}) as { id?: unknown; status?: unknown }
    return typeof id === 'string' && id !== '' && (status === undefined || status === 'available') ? [id] : []
  })
}

export function sdkCaptureClients(pricing: PricingClient, bedrock: BedrockClient, mantle?: (region: string) => Promise<string[]>): CaptureClients {
  return {
    ...(mantle ? { listMantleModels: mantle } : {}),
    async *getProducts({ serviceCode, regionCode }) {
      const pages = paginateGetProducts({ client: pricing }, {
        ServiceCode: serviceCode, FormatVersion: 'aws_v1', Filters: [{ Type: 'TERM_MATCH', Field: 'regionCode', Value: regionCode }],
      })
      // PriceList entries are LazyJsonString (String objects) at runtime: yield primitive strings.
      for await (const page of pages) for (const item of (page.PriceList ?? []) as unknown[]) yield String(item)
    },
    async listInferenceProfiles() {
      const out: Array<{ inferenceProfileId: string; status?: string }> = []
      let nextToken: string | undefined
      do {
        const page = await bedrock.send(new ListInferenceProfilesCommand({ typeEquals: 'SYSTEM_DEFINED', maxResults: 1000, ...(nextToken ? { nextToken } : {}) }))
        for (const p of page.inferenceProfileSummaries ?? []) if (p.inferenceProfileId) out.push({ inferenceProfileId: p.inferenceProfileId, ...(p.status ? { status: p.status } : {}) })
        nextToken = page.nextToken
      } while (nextToken)
      return out
    },
    async listFoundationModels() {
      const page = await bedrock.send(new ListFoundationModelsCommand({}))
      return (page.modelSummaries ?? []).flatMap((m) => (m.modelId ? [{
        modelId: m.modelId,
        ...(m.modelName ? { modelName: m.modelName } : {}),
        ...(m.providerName ? { providerName: m.providerName } : {}),
        inferenceTypesSupported: [...(m.inferenceTypesSupported ?? [])],
        ...(m.modelLifecycle ? { modelLifecycle: { ...m.modelLifecycle } } : {}),
      }] : []))
    },
  }
}

/** Pricing API endpoint Region (the Price List API is served from us-east-1). */
export const PRICING_REGION = 'us-east-1'
export const pricingClient = (): PricingClient => new PricingClient({ region: PRICING_REGION })
export const bedrockClient = (region: string): BedrockClient => new BedrockClient({ region })
