// @auto-router/core public API (parent design.md §3 + core design.md §8).
export type {
  AssessedTurn, Assessment, AssessmentStatus, AssessorResult, CacheState, CardContext, Decision, DecideExtras, DecisionPoint, Engine,
  LaneDecision, LaneSource, LastTurn, MissAttribution, RootLane, MissReason, PrefixRecord, ReasoningItem, RecordOutcome, RecordResult, RequestSummary, SessionKey, SessionState,
  SideCall, StateStore, StripSet, TierAssessor,
} from './types.ts'
export { ASSESSOR_DEFAULTS, type AssessorMode } from './assess.ts'
export type { DecisionPatch, DeferredField } from './deferred.ts'
export type { Lane, LaneEntry, LineageKind, Policy, PolicyInput, PolicyRule, PoolEntry, Portability, Tier } from './policy.ts'
export type { PolicyCheckCatalog } from './policy.ts'
export { assessorModelOf, guardedModelIds, policyModelIdsOf } from './guarded.ts'
export { baseModelId, checkPolicyAgainstCatalog, DEFAULT_ALIASES, DEFAULT_PORTABILITY, failoverOtherModel, isLaneName, LANE_LIMITS, LANE_NAME_RE, LANE_RESERVED, laneModelIds, POLICY_DEFAULTS, PolicyError, RETRYABLE_STATUS, RULE_WHEN_KEYS, STRIP_KEYS_MAX,
  STRIPPABLE_TAGS, validatePolicy, validateRules, WHEN_TOKEN_RE } from './policy.ts'
export { createEngine, type EngineOptions } from './engine.ts'
export { AccessCapError, BREAK_POINTS, LaneError, NoEligibleModelError, PinNotPortableError, type LaneErrorCode } from './decide.ts'
export { InMemoryStateStore } from './store-memory.ts'
export { templateFamilyOf } from './summarize/index.ts'
export { defaultEstimateTokens } from './summarize/tokens.ts'
export { estimateCost, type CostEstimate, type CostInput } from './cost.ts'
export { policyPresets } from './presets.ts'
export { pinAllowedByCap, tierWithinCap, validateCap, type Cap } from './cap.ts'
export { modelForTier, tierOfPoolModel } from './tiers.ts'
export { TTL_MS, writeTtlFor } from './warmth.ts'
export { parseReason, type ParsedReason, type ReasonPrefix } from './reason.ts'
export { policySwapEffects, type SwapEffect, type SwapSeverity } from './swap-effects.ts'
