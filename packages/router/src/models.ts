// Which concrete model ids the router may ever send upstream (review fix 5): catalog ∩ (pool models ∪ failover
// profiles ∪ observe defaults ∪ lane models and their profiles). Pins, decisions and failover targets outside this set are refused, and the task
// role's bedrock:InvokeModel* grants (infra/src/models.ts reads the same policy file) cover exactly these.
import { laneModelIds, type Policy, type Tier } from '@auto-router/core'
import type { Dialect, PriceCatalog } from '@auto-router/pricing'
import type { PoolModel } from './beta.ts'

export function allowedModels(policy: Policy, catalog: PriceCatalog): ReadonlySet<string> {
  const known = new Set(catalog.models.map((m) => m.modelId))
  const ids = new Set<string>()
  for (const pool of Object.values(policy.pools)) {
    for (const e of pool?.models ?? []) { ids.add(e.model); for (const f of e.failover ?? []) ids.add(f) }
  }
  for (const m of Object.values(policy.observeDefaults ?? {})) if (m) ids.add(m)
  for (const lane of Object.values(policy.lanes ?? {})) for (const m of laneModelIds(lane)) ids.add(m)
  return new Set([...ids].filter((id) => known.has(id)))
}

/**
 * A lane's models of one dialect for the beta veto (ADR 0004): all on one rank, since lanes are not ranked, so the
 * veto may pick any lane model and never one outside the lane.
 */
export function laneTiers(policy: Policy, lane: string, dialect: Dialect): PoolModel[] {
  return (policy.lanes?.[lane]?.models[dialect] ?? []).map((e) => ({ model: e.model, tier: 'standard' as const }))
}

/** Pool models of one dialect with their effective tier (pool override, else catalog tier). */
export function poolTiers(policy: Policy, catalog: PriceCatalog, dialect: Dialect): PoolModel[] {
  const tierOf = (id: string): Tier | undefined => catalog.models.find((m) => m.modelId === id)?.tier as Tier | undefined
  return (policy.pools[dialect]?.models ?? []).flatMap((e) => {
    const tier = e.tier ?? tierOf(e.model)
    return tier ? [{ model: e.model, tier }] : []
  })
}
