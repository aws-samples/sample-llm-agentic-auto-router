// Codex auto-review side call (fix 2026-12-10; live session f429a83c, req b963cb2a): with `approvals_reviewer =
// "auto_review"`, Codex 0.175 hands each approval request to a guardian sub-agent that names a small model of its own
// (live `gpt-5.6-luna`). The router refused it with 400 pin-not-allowed and Codex rejected the action every time.
// Bodies here are hand-built after the shapes of an offline Codex 0.175 capture: the guardian request has the main
// session's `session_id`, its own `thread_id`, `thread_source: guardian_review` and `subagent_kind: guardian`.
import { describe, expect, it } from 'vitest'
import { ASTRA, LUNA, SOL } from './__fixtures__/catalog.ts'
import { Harness, T0, testPolicy } from './__fixtures__/traces.ts'
import { parseReason } from './reason.ts'
import { summarize } from './summarize/index.ts'
import type { AssessorResult, DecideExtras, TierAssessor } from './types.ts'

const R = 'openai-responses' as const
const SID = '01a2601a-bce8-7683-821c-6698d363d19c'
const GUARDIAN_THREAD = '01a2601a-bd0c-7b03-9434-3580dc19e18d'
const meta = (fields: Record<string, unknown>) => ({ 'x-codex-turn-metadata': JSON.stringify({ session_id: SID, thread_id: SID, agent_name: '/root', request_kind: 'turn', thread_source: 'user', ...fields }) })
const guardianMeta = (fields: Record<string, unknown> = {}) =>
  meta({ thread_id: GUARDIAN_THREAD, parent_thread_id: SID, subagent_kind: 'guardian', thread_source: 'guardian_review', ...fields })
const dev = (v: string) => ({ type: 'message', role: 'developer', content: [{ type: 'input_text', text: v }] })
const user = (t: string) => ({ type: 'message', role: 'user', content: [{ type: 'input_text', text: t }] })
const tools = (...names: string[]) => names.map((name) => ({ type: 'function', name, parameters: { type: 'object', properties: {} } }))
const VERDICT = { format: { type: 'json_schema', name: 'guardian_assessment', strict: false, schema: { type: 'object', properties: { outcome: { type: 'string' } } } } }
/** A guardian review: a few read-only tools, a structured verdict, `guardian:<session>` as cache key. */
const guardianBody = (model = 'gpt-5.6-luna', extra: Record<string, unknown> = {}) => ({
  model, tools: tools('exec_command', 'write_stdin', 'view_image'), input: [dev('review policy'), user('Approve `touch x`?')], text: VERDICT,
  prompt_cache_key: `guardian:${SID}`, stream: true, store: false, client_metadata: guardianMeta(), ...extra,
})
const turnBody = (model = 'auto') => ({
  model, tools: tools('exec_command', 'write_stdin', 'request_user_input', 'view_image'), input: [dev('main'), user('touch x')],
  prompt_cache_key: SID, stream: true, store: false, client_metadata: meta({}),
})

function setup(extras: DecideExtras = {}) {
  const calls = { assess: 0 }
  const assessor: TierAssessor = {
    id: 'fake/v1',
    assess: async (): Promise<AssessorResult> => { calls.assess++; return { status: 'ok', tier: 'frontier', confidence: 0.95, audit: {}, latencyMs: 1 } },
  }
  return { hz: new Harness(testPolicy(), { assessor, assessorMode: 'auto' }, extras), calls }
}

describe('Codex auto-review side call', () => {
  it('thread_source guardian_review sets the hint; its session is its own, not a sub-agent of the main session', () => {
    const g = summarize(R, guardianBody(), {}, T0)
    expect(g.hints.sideCall).toBe('auto-review')
    expect(g.hints).not.toHaveProperty('subagent') // its thread id differs from the session id, but it is no spawned agent
    expect(g.session).toEqual({ root: `${SID}/side:auto-review`, lineage: `${SID}/side:auto-review/c:/root`, source: 'header' })
    // The main turn of the same session is untouched.
    const m = summarize(R, turnBody(), {}, T0)
    expect(m.hints).not.toHaveProperty('sideCall')
    expect(m.session).toEqual({ root: SID, lineage: `${SID}/c:/root`, source: 'header' })
    // Only the exact value: other spellings, and the subagent_kind alone, are no side call.
    for (const v of ['guardian', 'Guardian_Review', 'guardian-review', 'subagent']) {
      expect(summarize(R, { ...guardianBody(), client_metadata: guardianMeta({ thread_source: v }) }, {}, T0).hints).not.toHaveProperty('sideCall')
    }
  })

  it('auto: a session start on the fast tier with reason code auto-review; the assessor is not consulted', async () => {
    const { hz, calls } = setup()
    const t = await hz.step(R, guardianBody('auto'))
    expect(t.decision).toMatchObject({ action: 'initialize', model: LUNA, point: 'session-start', mode: 'auto' })
    expect(t.decision.reason).toMatch(/^auto-review: tier=fast via side-call:auto-review → global\.openai\.gpt-6-luna; family=[0-9a-f]{12} est=\d+$/)
    expect(parseReason(t.decision.reason).code).toBe('auto-review')
    expect(t.decision.assessment).toBeUndefined()
    expect(calls.assess).toBe(0)
    expect((await hz.store.get(t.summary.session.lineage))?.kind).toBe('root')
    // A tool loop inside the review stays on the fast model.
    const loop = await hz.step(R, guardianBody('auto', {
      input: [...guardianBody().input, { type: 'function_call', call_id: 'c1', name: 'exec_command', arguments: '{"cmd":"ls"}' }, { type: 'function_call_output', call_id: 'c1', output: 'x' }],
    }))
    expect(loop.decision).toMatchObject({ model: LUNA })
    expect(calls.assess).toBe(0)
  })

  it('ignoreBodyModel (the router found the body model not allowed, live gpt-5.6-luna): the fast tier, not a pin', async () => {
    const { hz } = setup({ ignoreBodyModel: true })
    const first = await hz.step(R, guardianBody('gpt-5.6-luna'))
    expect(first.decision).toMatchObject({ action: 'initialize', model: LUNA, point: 'session-start' })
    // The next review of the session (another built-in name) is on the same side lineage: kept on the fast model.
    const next = await hz.step(R, guardianBody('codex-auto-review'))
    expect(next.summary.session.lineage).toBe(first.summary.session.lineage)
    expect(next.decision).toMatchObject({ action: 'retain', model: LUNA })
    // An allowed concrete model and an x-router-pin stay pins.
    expect((await new Harness().step(R, guardianBody(SOL))).decision).toMatchObject({ action: 'pin', model: SOL })
    expect((await hz.step(R, guardianBody(), { 'x-router-pin': ASTRA })).decision).toMatchObject({ action: 'pin', model: ASTRA })
  })
})
