// Lanes (ADR 0004, GLOSSARY): admin-defined routes beside the tier ladder, each served by the models listed per
// dialect. Pure patches doc → doc' over `policy.lanes`, like the pool patches in model.ts: a patch that changes
// nothing returns the input itself. Name rules and limits are core's own (@auto-router/core/policy); the server
// validates authoritatively on Validate and Activate.

import type { ConfigDocument, Dialect, PolicyRuleView } from '@auto-router/console-contract'
import { LANE_LIMITS, LANE_NAME_RE, LANE_RESERVED } from '@auto-router/core/policy'
import { rulesOfBlock, withRules } from '../assessor/admin-rules.ts'
import { DIALECTS, laneOfAlias, policyOf, readRules, type LaneDoc, type LaneEntry, type PolicyDoc, type RoutingCtx } from './model.ts'

export { LANE_LIMITS }

/** The document's lanes in document order (absent = none). */
export const lanesOf = (p: PolicyDoc): Array<[string, LaneDoc]> => Object.entries(p.lanes ?? {})
/** Names of the sealed lanes: the only lanes a member or service client can be bound to. */
export const sealedLaneNames = (p: PolicyDoc | undefined): string[] => lanesOf(p ?? {}).filter(([, l]) => l.sealed === true).map(([n]) => n)

export type LaneNameIssue = 'pattern' | 'reserved' | 'taken'
/** Why a new lane name would be refused (core LANE_NAME_RE / LANE_RESERVED), else undefined. */
export function laneNameIssue(name: string, taken: readonly string[]): LaneNameIssue | undefined {
  if (LANE_RESERVED.includes(name)) return 'reserved'
  if (!LANE_NAME_RE.test(name)) return 'pattern'
  if (taken.includes(name)) return 'taken'
  return undefined
}

function patchLanes(doc: ConfigDocument, fn: (lanes: Record<string, LaneDoc>, p: PolicyDoc) => void): ConfigDocument {
  const next = structuredClone(doc)
  const p = policyOf(next)
  const lanes = p.lanes ?? {}
  fn(lanes, p)
  if (Object.keys(lanes).length) p.lanes = lanes
  else delete p.lanes
  return JSON.stringify(policyOf(next)) === JSON.stringify(policyOf(doc)) ? doc : next
}

/** A new lane with no models yet (core needs at least one dialect with a model before it validates). */
export function addLane(doc: ConfigDocument, name: string, sealed: boolean): ConfigDocument {
  const lanes = lanesOf(policyOf(doc))
  if (laneNameIssue(name, lanes.map(([n]) => n)) || lanes.length >= LANE_LIMITS.maxLanes) return doc
  return patchLanes(doc, (l) => { l[name] = { sealed, models: {} } })
}

/** What sends requests to a lane besides bindings: policy rules, aliases (`lane:<name>`) and admin assessor rules. */
export interface LaneRefs { rules: string[]; aliases: string[]; adminRules: string[] }
export function laneRefs(doc: ConfigDocument, name: string): LaneRefs {
  const p = policyOf(doc)
  return {
    rules: (readRules(p.rules) ?? []).filter((r) => r.lane === name).map((r) => r.id),
    aliases: Object.entries(p.aliases ?? {}).filter(([, v]) => laneOfAlias(v) === name).map(([k]) => k),
    adminRules: rulesOfBlock(doc.assessor).filter((r) => r.lane === name).map((r) => r.id),
  }
}
export const refCount = (r: LaneRefs): number => r.rules.length + r.aliases.length + r.adminRules.length

/** Removes the lane and what points at it (policy rules, aliases, admin rules), so the document stays valid. */
export function removeLane(doc: ConfigDocument, name: string): ConfigDocument {
  if (!policyOf(doc).lanes?.[name]) return doc
  const refs = laneRefs(doc, name)
  const next = patchLanes(doc, (l, p) => {
    delete l[name]
    if (refs.rules.length) p.rules = (readRules(p.rules) ?? []).filter((r: PolicyRuleView) => r.lane !== name)
    if (refs.aliases.length && p.aliases) for (const k of refs.aliases) delete p.aliases[k]
  })
  if (refs.adminRules.length && next.assessor) next.assessor = withRules(next.assessor, rulesOfBlock(next.assessor).filter((r) => r.lane !== name))
  return next
}

export function setLaneSealed(doc: ConfigDocument, name: string, sealed: boolean): ConfigDocument {
  if (!policyOf(doc).lanes?.[name]) return doc
  return patchLanes(doc, (l) => { (l[name] as LaneDoc).sealed = sealed })
}

/** Sets the lane's models for dialect d, in this order; entries kept keep their failover profiles. */
export function setLaneModels(doc: ConfigDocument, name: string, d: Dialect, models: readonly string[]): ConfigDocument {
  const lane = policyOf(doc).lanes?.[name]
  if (!lane) return doc
  const before = new Map((lane.models[d] ?? []).map((e) => [e.model, e]))
  return patchLanes(doc, (l) => {
    const ln = l[name] as LaneDoc
    const list = [...new Set(models)].map((m): LaneEntry => structuredClone(before.get(m) ?? { model: m }))
    if (list.length) ln.models = { ...ln.models, [d]: list }
    else { const { [d]: _gone, ...rest } = ln.models; ln.models = rest }
  })
}

/** Models a lane may list for dialect d: universe ∩ catalog ∩ dialect, the same source as the pool pickers. */
export const laneModelOptions = (ctx: Pick<RoutingCtx, 'catalog' | 'universe'>, d: Dialect): string[] =>
  ctx.universe.filter((m) => ctx.catalog.find((c) => c.modelId === m)?.dialects.includes(d))

/** Model ids of the lane for dialect d (entries only, failover profiles left out). */
export const laneModels = (lane: LaneDoc | undefined, d: Dialect): string[] => (lane?.models[d] ?? []).map((e) => e.model)
/** Dialects (display order) the lane has no model for: refused in a sealed lane, back to the pool otherwise. */
export const missingDialects = (lane: LaneDoc): Dialect[] => DIALECTS.filter((d) => laneModels(lane, d).length === 0)
