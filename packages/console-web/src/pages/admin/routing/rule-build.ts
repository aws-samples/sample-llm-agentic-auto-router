// The structured rule editor's pure part (design §5): condition rows → a PolicyRuleView, and the rule's target as
// one code, a tier or `lane:<name>` (ADR 0004: a rule may send matching requests into a lane, best effort).

import type { PolicyRuleView, Tier } from '@auto-router/console-contract'
import { TOKEN_KEYS, WHEN_TOKEN_RE } from './model.ts'

export type Kind = keyof PolicyRuleView['when']
export interface Cond { kind: Kind; text: string }
export type CondError = 'number' | 'minMax' | 'list' | 'token'

const TIERS: readonly string[] = ['fast', 'standard', 'frontier']
export const isTokenKind = (k: Kind): k is (typeof TOKEN_KEYS)[number] => (TOKEN_KEYS as readonly string[]).includes(k)
const list = (s: string) => s.split(/[\s,]+/).filter(Boolean)

/** A rule target code: 'fast' | 'standard' | 'frontier' | `lane:<name>`. */
export type TargetCode = Tier | `lane:${string}`
export const ruleTarget = (r: Pick<PolicyRuleView, 'tier' | 'lane'>): TargetCode => (r.lane !== undefined ? `lane:${r.lane}` : r.tier ?? 'standard')
export const targetFieldsOf = (code: string): Pick<PolicyRuleView, 'tier' | 'lane'> =>
  TIERS.includes(code) ? { tier: code as Tier } : { lane: code.startsWith('lane:') ? code.slice(5) : code }

/** The rule the editor holds, and the error per condition row when it has one. `target`: a tier or `lane:<name>`. */
export function buildRule(id: string, target: string, conds: Cond[]): { rule: PolicyRuleView; errors: Array<CondError | undefined> } {
  const when: PolicyRuleView['when'] = {}
  const errors = conds.map((c): CondError | undefined => {
    if (c.kind === 'lineageKind') { when.lineageKind = c.text === 'root' ? 'root' : 'subagent'; return undefined }
    if (c.kind === 'minPromptTokens' || c.kind === 'maxPromptTokens') {
      const n = Number(c.text)
      if (c.text.trim() === '' || !Number.isInteger(n) || n < 0) return 'number'
      when[c.kind] = n
      return undefined
    }
    const v = list(c.text)
    if (v.length === 0) return 'list'
    if (isTokenKind(c.kind) && !v.every((x) => WHEN_TOKEN_RE.test(x))) return 'token'
    when[c.kind] = v
    return undefined
  })
  const out: Array<CondError | undefined> = errors
  if (when.minPromptTokens !== undefined && when.maxPromptTokens !== undefined && when.minPromptTokens > when.maxPromptTokens) {
    const i = conds.findIndex((c) => c.kind === 'maxPromptTokens')
    out[i] = 'minMax'
  }
  return { rule: { id, when, ...targetFieldsOf(target) }, errors: out }
}
