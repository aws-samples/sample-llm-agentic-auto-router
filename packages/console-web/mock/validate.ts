// Config-document validation for the mock API, behind an interface. The production validators are
// `validateConfigDocument` (@auto-router/router/settings, with opts.assessor from the image manifest) and core's
// `policySwapEffects(prev, next, catalog)` (@auto-router/core/policy). They are in the C3/C4 branches, not yet on
// this branch's base, so `interimValidator` stands in: the router's own validatePolicy and checkPolicyAgainstCatalog,
// plus the document checks those modules make (version form, identity mode, group caps, assessor block). When C3/C4
// merge, `routerValidator` replaces it and the interim code goes.

import type { ConfigDocument, EgressBoundaryView, GroupName, SwapEffect, Tier, ValidationIssue } from '@auto-router/console-contract'
import { checkPolicyAgainstCatalog, failoverOtherModel, PolicyError, policySwapEffects, validatePolicy, type Policy } from '@auto-router/core'
import { accountsIssues, type AccountsContext, type PriceCatalog } from '@auto-router/pricing'
import { validateCustomRules } from '@auto-router/assessor/custom'
import { providerIssues } from './providers.ts'

/** `accounts.accounts[0] (code).roleArn` → ['accounts', 'accounts', '0', 'roleArn'] (labels in parentheses dropped; a linear scan). */
function accountsPathParts(head: string): string[] {
  const parts: string[] = []
  let cur = ''
  let depth = 0
  for (const ch of head) {
    if (ch === '(') { depth++; continue }
    if (ch === ')') { if (depth > 0) depth--; continue }
    if (depth > 0) continue
    if (ch === '.' || ch === '[' || ch === ']' || ch === ' ') { if (cur) parts.push(cur); cur = ''; continue }
    cur += ch
  }
  if (cur) parts.push(cur)
  return parts
}

export interface DocumentValidator {
  validate(doc: unknown): ValidationIssue[]
  effects(prev: ConfigDocument, next: ConfigDocument): SwapEffect[]
}

export interface ValidationContext {
  catalog: PriceCatalog
  universe: readonly string[]
  packs: ReadonlyArray<{ name: string; packVersion: string; autoCapable: boolean }>
  /**
   * ADR 0002: a document's providers section is checked against the deployment's egress boundary (console-api:
   * providersIssues, deployed). `catalog` and `universe` already hold the registry models that apply to the document.
   */
  providers?: { boundary: EgressBoundaryView; allowedArns: readonly string[] }
  /** ADR 0007: an accounts section is checked against the deployment's Account boundary (pricing accountsIssues). */
  accounts?: AccountsContext
}

const TIERS: readonly Tier[] = ['fast', 'standard', 'frontier']
const GROUPS: readonly GroupName[] = ['admin', 'member', 'service']
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const VERSION = /^(0|[1-9]\d{0,15})-[A-Za-z0-9:._+-]{1,64}$/

export function interimValidator(ctx: ValidationContext): DocumentValidator {
  return {
    validate(doc) {
      const issues: ValidationIssue[] = []
      const add = (path: string, message: string, code: ValidationIssue['code'], rule?: string) => issues.push(rule ? { path, message, code, rule } : { path, message, code })
      if (!isObj(doc)) return [{ path: '', message: 'document: object required', code: 'schema' }]
      for (const k of Object.keys(doc)) if (!['schemaVersion', 'version', 'policy', 'assessor', 'identity', 'access', 'providers', ...(ctx.accounts ? ['accounts'] : [])].includes(k)) add(`/${k}`, `${k}: unknown field`, 'schema')
      if (doc.accounts !== undefined && ctx.accounts) {
        for (const m of accountsIssues(doc.accounts, { ...ctx.accounts, catalog: ctx.catalog })) {
          const i = m.indexOf(': ')
          add(`/${accountsPathParts(m.slice(0, i)).join('/')}`, m.slice(i + 2), 'accounts')
        }
      }
      if (doc.providers !== undefined && ctx.providers) issues.push(...providerIssues(doc.providers, ctx.providers.boundary, ctx.providers.allowedArns))
      if (doc.schemaVersion !== 1) add('/schemaVersion', 'schemaVersion: 1 required', 'schema')
      if (typeof doc.version !== 'string' || !VERSION.test(doc.version)) add('/version', `version: "<n>-<suffix>" required, got ${JSON.stringify(doc.version)?.slice(0, 80)}`, 'schema')
      let policy: Policy | undefined
      try { policy = validatePolicy(doc.policy) } catch (e) {
        for (const m of e instanceof PolicyError ? e.issues : [(e as Error).message]) add('/policy', m, 'schema')
      }
      if (policy) {
        try { checkPolicyAgainstCatalog(policy, ctx.catalog) } catch (e) {
          for (const m of e instanceof PolicyError ? e.issues : [(e as Error).message]) add('/policy', m, 'catalog')
        }
        for (const [d, pool] of Object.entries(policy.pools)) {
          pool?.models.forEach((m, i) => {
            if (!ctx.universe.includes(m.model)) add(`/policy/pools/${d}/models/${i}/model`, `model '${m.model}' is outside the allowed model universe`, 'universe')
          })
        }
        // ADR 0004: lane models come from the same universe as pool models.
        for (const [name, lane] of Object.entries(policy.lanes ?? {})) {
          for (const [d, list] of Object.entries(lane.models)) {
            list?.forEach((m, i) => {
              if (!ctx.universe.includes(m.model)) add(`/policy/lanes/${name}/models/${d}/${i}/model`, `model '${m.model}' is outside the allowed model universe`, 'universe')
            })
          }
        }
        // 11-10 C1 (console-api config-doc.ts): failover holds other entry points of the same model only.
        for (const f of failoverOtherModel(policy)) {
          add(`/policy/pools/${f.dialect}/models/${f.index}/failover/${f.failoverIndex}`, `${f.failover} is another model, not another entry point of ${f.model}`, 'schema', 'failover-other-model')
        }
      }
      const id = doc.identity
      if (id !== undefined && (!isObj(id) || !['off', 'observe', 'require'].includes(id.mode as string))) add('/identity/mode', "identity.mode: 'off' | 'observe' | 'require'", 'identity')
      const acc = doc.access
      if (!isObj(acc) || !isObj(acc.groups)) add('/access', 'access.groups: object required', 'access')
      else {
        for (const [g, cap] of Object.entries(acc.groups)) {
          if (!GROUPS.includes(g as GroupName)) { add(`/access/groups/${g}`, `access.groups.${g}: unknown group`, 'access'); continue }
          if (!isObj(cap)) { add(`/access/groups/${g}`, 'cap: object required', 'access'); continue }
          if (cap.maxTier !== undefined && !TIERS.includes(cap.maxTier as Tier)) add(`/access/groups/${g}/maxTier`, 'maxTier: fast | standard | frontier', 'access')
          if (cap.allowPins !== undefined && (!Array.isArray(cap.allowPins) || !cap.allowPins.every((p) => typeof p === 'string'))) add(`/access/groups/${g}/allowPins`, 'allowPins: list of model ids', 'access')
        }
      }
      const a = doc.assessor
      if (a !== undefined) {
        if (!isObj(a) || !['off', 'observe', 'auto'].includes(a.mode as string)) add('/assessor/mode', "assessor.mode: 'off' | 'observe' | 'auto'", 'assessor', 'mode-invalid')
        else {
          const off = a.mode === 'off'
          const present = (k: string) => !(off && a[k] === undefined)
          const pack = ctx.packs.find((p) => p.name === a.pack)
          if (present('pack') && !pack) add('/assessor/pack', `pack: one of ${ctx.packs.map((p) => p.name).join(' | ')}`, 'assessor', 'pack-unknown')
          if (pack && typeof a.packVersion === 'string' && a.packVersion !== pack.packVersion) {
            add('/assessor/packVersion', `pack ${pack.name} is ${pack.packVersion} in the running image, the settings were saved for ${a.packVersion}`, 'assessor', 'pack-version-drift')
          }
          const am = present('model') ? ctx.catalog.models.find((m) => m.modelId === a.model) : undefined
          if (present('model') && !am) add('/assessor/model', `model '${String(a.model)}' is not in the ${ctx.catalog.region} catalog`, 'assessor', 'model-not-in-catalog')
          if (am?.provider) add('/assessor/model', `${am.modelId} is a provider registry model; the assessor runs on Bedrock models only`, 'assessor', 'assessor-model-external')
          if (present('threshold') && (typeof a.threshold !== 'number' || a.threshold < 0 || a.threshold > 1)) add('/assessor/threshold', 'threshold: number in [0, 1]', 'assessor', 'threshold-invalid')
          if (present('timeoutMs') && (typeof a.timeoutMs !== 'number' || !Number.isInteger(a.timeoutMs) || a.timeoutMs < 100 || a.timeoutMs > 30_000)) add('/assessor/timeoutMs', 'timeoutMs: integer 100..30000', 'assessor', 'timeout-invalid')
          if (present('autoRules') && a.autoRules !== 'pack' && a.autoRules !== 'all') add('/assessor/autoRules', "autoRules: 'pack' | 'all'", 'assessor', 'auto-rules-invalid')
          // Admin rules (task 11-18): the router's own validator; an act-state rule can act by itself (router settings.ts).
          let customCanAct = false
          if (a.customRules !== undefined) {
            const c = validateCustomRules(a.customRules)
            if (c.ok) {
              customCanAct = c.value.some((r) => r.state === 'act')
              // The router refuses a lane rule whose lane the policy lacks (lane-unknown, ADR 0004).
              const lanes = Object.keys(policy?.lanes ?? {})
              for (const r of c.value) if (r.lane !== undefined && policy && !lanes.includes(r.lane)) add('/assessor/customRules', `rule ${r.id}: the policy has no lane '${r.lane}'`, 'assessor', 'lane-unknown')
            } else add('/assessor/customRules', c.issues.slice(0, 5).join('; '), 'assessor', 'custom-rules-invalid')
          }
          if (a.mode === 'auto' && a.autoRules === 'pack' && pack && !pack.autoCapable && !customCanAct) add('/assessor/autoRules', `every rule of pack ${pack.name} is auto:false, so with autoRules 'pack' the assessor could never act`, 'assessor', 'auto-cannot-act')
        }
      }
      return issues
    },
    effects: (prev, next) => interimSwapEffects(prev, next, ctx.catalog),
  }
}

const TOP = ['policy', 'assessor', 'identity', 'access', 'providers'] as const

export function changedSections(prev: ConfigDocument, next: ConfigDocument): string[] {
  return [...TOP, 'accounts' as const].filter((k) => JSON.stringify((prev as unknown as Record<string, unknown>)[k]) !== JSON.stringify((next as unknown as Record<string, unknown>)[k]))
}

/** Stand-in for core policySwapEffects: same shape and severity rule (disruptive only for removals that fail at once). */
function interimSwapEffects(prev: ConfigDocument, next: ConfigDocument, catalog: PriceCatalog): SwapEffect[] {
  // console-api: an active policy that no longer validates (e.g. a model left the catalog) cannot be diffed.
  try { validatePolicy(prev.policy) } catch (e) {
    return [{ effect: 'cannot-compare', severity: 'disruptive', detail: `the active policy no longer validates: ${(e as Error).message.split('\n')[0]}` }]
  }
  const out: SwapEffect[] = []
  type P = { mode?: string; pools?: Record<string, { defaultTier?: string; models?: Array<{ model: string }> }>; aliases?: Record<string, string> }
  const pp = prev.policy as P
  const np = next.policy as P
  if (pp.mode !== np.mode) out.push({ effect: 'mode', severity: 'warn', detail: `mode ${pp.mode} -> ${np.mode}: lineages move at their next break point` })
  for (const [d, pool] of Object.entries(pp.pools ?? {})) {
    const nextPool = np.pools?.[d]
    if (!nextPool) { out.push({ effect: 'pool-removed', severity: 'disruptive', dialect: d as never, detail: `${d}: pool removed; its requests fail at once` }); continue }
    const nextModels = new Set((nextPool.models ?? []).map((m) => m.model))
    for (const m of pool.models ?? []) {
      if (!nextModels.has(m.model)) out.push({ effect: 'model-removed', severity: 'disruptive', dialect: d as never, model: m.model, detail: `${d}: ${m.model} removed; its pins fail at once with 400 pin-not-allowed` })
    }
    for (const m of nextPool.models ?? []) if (!(pool.models ?? []).some((x) => x.model === m.model)) out.push({ effect: 'model-added', severity: 'info', dialect: d as never, model: m.model, detail: `${d}: ${m.model} added` })
    if (pool.defaultTier !== nextPool.defaultTier) out.push({ effect: 'default-tier', severity: 'info', dialect: d as never, detail: `${d}: default tier ${pool.defaultTier} -> ${nextPool.defaultTier}; new lineages` })
  }
  for (const a of Object.keys(pp.aliases ?? {})) if (!(a in (np.aliases ?? {}))) out.push({ effect: 'alias-removed', severity: 'disruptive', detail: `alias ${a} removed; requests using it fail at once` })
  // Lanes (ADR 0004): core's own lane effects (the next document validated before effects are asked for).
  try {
    out.push(...policySwapEffects(validatePolicy(prev.policy), validatePolicy(next.policy), catalog).filter((e) => e.effect.startsWith('lane-')) as SwapEffect[])
  } catch { /* the next policy is invalid: validate() reports it */ }
  return out
}
