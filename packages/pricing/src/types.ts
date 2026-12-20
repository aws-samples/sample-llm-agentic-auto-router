// Contract types for @auto-router/pricing. Names and shapes follow the parent design.md §3;
// fields marked "additive" are optional extensions agreed with the parent task.

export type Dialect = 'anthropic-messages' | 'openai-chat' | 'openai-responses'
export type CacheTtl = '5m' | '1h' | '30m' | '12h'

export interface NormalizedUsage {
  uncachedInputTokens: number // billed at base input price
  cacheReadTokens: number
  cacheWriteTokens: Partial<Record<CacheTtl, number>> // by TTL
  outputTokens: number // billed output, reasoning included
  reasoningTokens?: number
  promptTokens: number // uncached + read + written (tier selection)
}

export interface UsdPerMTok {
  input: number
  output: number
  cacheRead: number
  cacheWrite: Partial<Record<CacheTtl, number>>
}

/**
 * Bedrock service tier (request body `service_tier` on the OpenAI-compatible APIs). `default` is the Standard tier;
 * `flex` is a discount and `priority` a premium for the models that support them.
 */
export type ServiceTier = 'default' | 'flex' | 'priority'
/** Service tiers with their own prices (`ModelPrice.tierPrices`); `default` is `ModelPrice.price`. */
export type PricedServiceTier = Exclude<ServiceTier, 'default'>

/** Prices of one non-default service tier; `longContext` is required when the model has a long-context tier. */
export interface TierPrice { price: UsdPerMTok; longContext?: UsdPerMTok }

/**
 * The Bedrock service a model is called on (GLOSSARY "Bedrock service"): `runtime` (bedrock-runtime, signing name
 * `bedrock`) or `mantle` (bedrock-mantle, signing name `bedrock-mantle`). A Mantle model has its own id.
 */
export type BedrockService = 'runtime' | 'mantle'
/** Path prefix of a Mantle model's OpenAI-compatible routes; a wrong one gets "model X isn't supported on this route". */
export type MantlePathPrefix = '/v1' | '/openai/v1'

export interface ModelPrice {
  modelId: string // Bedrock model or inference profile id; `<provider>/<upstreamModel>` for a registry model
  /** additive: provider id (packages/pricing/src/providers.ts). Absent = 'bedrock'; required when modelId has a '/'. */
  provider?: string
  family: 'claude' | 'gpt' | 'kimi' | 'glm' | 'nova' | 'other'
  tier: 'frontier' | 'standard' | 'fast'
  dialects: Dialect[] // APIs that reach it on bedrock-runtime
  endpointScope: 'global' | 'geo' | 'in-region'
  /**
   * additive: the Bedrock service the model is called on. Absent = `runtime`. A `mantle` model is a Bedrock model
   * (no provider), in-Region (no inference profiles) and has a `pathPrefix`.
   */
  service?: BedrockService
  /** additive: Mantle only, the prefix of its OpenAI-compatible routes (`/v1/chat/completions`, `/v1/responses`). */
  pathPrefix?: MantlePathPrefix
  /**
   * additive: Mantle only, the Regions whose bedrock-mantle lists the model (sorted; Accounts there can serve it).
   * Absent = the catalog's Region only.
   */
  regions?: string[]
  contextWindow: number
  price: UsdPerMTok
  longContext?: { aboveTokens: number; price: UsdPerMTok } // whole request re-priced above threshold
  cache: { mode: 'explicit' | 'implicit' | 'both' | 'none'; minTokens: number; ttls: CacheTtl[]; defaultTtl: CacheTtl }
  /**
   * additive: the service tier the router asks for when the client sends none (OpenAI-compatible APIs only). Absent =
   * `default` (nothing is sent).
   */
  serviceTier?: ServiceTier
  /** additive: prices of the non-default service tiers (Price List tier rows, a model-card price or a multiplier). */
  tierPrices?: Partial<Record<PricedServiceTier, TierPrice>>
  /** additive: where the price came from (e.g. 'price-list:ap-northeast-1', 'model-card') */
  priceSource?: string
  /**
   * additive: Mantle only, the prices of the other Regions in `regions` whose Price List rows were captured (an Account
   * there is priced from its own Region, ADR 0006; priceIn). Absent for a Region: the entry's own prices.
   */
  regionPrices?: Record<string, RegionPrice>
  /** additive: where contextWindow came from */
  contextWindowSource?: string
  /** additive: free-form caveats (per-dialect cache differences, quota burn rates, ...) */
  notes?: string
}

/** A Mantle model's prices in one other Region (ModelPrice.regionPrices). */
export interface RegionPrice {
  price: UsdPerMTok
  longContext?: { aboveTokens: number; price: UsdPerMTok }
  tierPrices?: ModelPrice['tierPrices']
  priceSource: string
}

export interface PriceCatalog {
  version: string
  asOf: string
  source: string
  region: string
  models: ModelPrice[]
  /** additive: models seen in the region but deliberately left out, with the reason */
  excluded?: { modelId: string; reason: string }[]
}

export interface CostBreakdown {
  input: number
  cacheRead: number
  cacheWrite: number
  output: number
  total: number
  tier: 'base' | 'long'
  /** The request was served at a service tier the catalog has no price for: priced at the base (default) price. */
  tierUnpriced?: true
}

export interface StreamUsageAccumulator {
  push(event: { event?: string; data: string }): void
  result(): NormalizedUsage | undefined
}
