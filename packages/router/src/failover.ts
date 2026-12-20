// Same-model, other-profile retry (design §2.6, D9). One retry, only before the first byte reaches the client, and only
// for statuses in policy.failover.profileRotateOn (default 429).
import type { Policy } from '@auto-router/core'
import { BEDROCK_PROVIDER, providerOf, serviceOf, type Dialect, type ModelPrice } from '@auto-router/pricing'

// The retryable set is core's (policy validation of profileRotateOn uses the same one); re-exported for callers.
export { RETRYABLE_STATUS } from '@auto-router/core'

/**
 * The pool entry's `failover` list for `model` (other profiles of the same model, if the region has any); empty when
 * none is configured. A decision in a lane (ADR 0004) uses the lane entry's list only, never the pool's.
 */
export function failoverTargets(policy: Policy, dialect: Dialect, model: string, lane?: string): string[] {
  const entry = lane !== undefined
    ? policy.lanes?.[lane]?.models[dialect]?.find((m) => m.model === model)
    : policy.pools[dialect]?.models.find((m) => m.model === model)
  return entry?.failover ? [...entry.failover] : []
}

/** Jittered 50–150 ms pause before the retry. */
export function jitterMs(random: () => number = Math.random): number {
  return 50 + Math.floor(random() * 100)
}

/**
 * The profile to rotate to: the first failover target inside the model universe that is a Bedrock model on the same
 * Bedrock service as `model` (profiles are a Bedrock notion, and there is no failover between runtime and Mantle; the
 * policy check refuses such a list, this is the router's own guard).
 */
export function rotationTarget(targets: readonly string[], model: string, universe: ReadonlySet<string>, entry: (id: string) => Pick<ModelPrice, 'service'> | undefined): string | undefined {
  const service = serviceOf(entry(model))
  return targets.find((m) => universe.has(m) && providerOf(m) === BEDROCK_PROVIDER && serviceOf(entry(m)) === service)
}
