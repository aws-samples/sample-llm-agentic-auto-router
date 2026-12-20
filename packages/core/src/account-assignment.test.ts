// Bedrock Accounts (ADR 0006; task 12-20 multi-account-mantle PR 4): the lineage's Account assignments live in its
// state, one per serving set; a new Account within a set leaves that set's cache records behind (cold switch), counted
// once (not also as a miss); a chain's resp: alias carries them; decide() hands them to the router (no extra read); a
// failure another Account handles never arms failover; a ServiceQuotaExceeded (400) capacity failure counts as a 429.
import { describe, expect, it } from 'vitest'
import { LUNA, SONNET } from './__fixtures__/catalog.ts'
import { Conversation, Harness, SEC, T0, userText, assistantText } from './__fixtures__/traces.ts'
import type { SessionState, StateStore } from './types.ts'

const big = (n: number) => `context ${'x'.repeat(n * 4)}`
const EAST = 'b-use1,c-use1,home-use1'

describe('Account assignment in the lineage state', () => {
  it('a served call stores its Account per serving set; a switch within the set is cold, counted, and not a miss', async () => {
    const h = new Harness()
    const conv = new Conversation().push(userText(big(3000)))
    const a = await h.cc(conv.body(), {}, { account: 'home' })
    const lineage = a.summary.session.lineage
    expect(await h.store.get(lineage)).toMatchObject({ accounts: { home: 'home' } })
    expect(Object.keys((await h.store.get(lineage))!.perModel)).toEqual([SONNET])
    conv.push(assistantText('a'), userText('next'))
    // decide() carries the assignment it read (the router reads no state of its own).
    // The new Account reads nothing (its cache is cold): without the switch rule this would be a miss.
    const cold = { uncachedInputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: { '5m': 3000 }, outputTokens: 5, promptTokens: 3010 }
    const b = await h.cc(conv.body(), {}, { at: T0 + 10 * SEC, account: { set: 'home', code: 'b' }, usage: cold })
    expect(b.decision.accounts).toEqual({ home: 'home' })
    expect(b.result.accountSwitchedFrom).toBe('home')
    expect(b.result.miss).toBeUndefined()
    const st = await h.store.get(lineage)
    expect(st).toMatchObject({ accounts: { home: 'b' }, accountSwitches: 1 })
    expect(st!.lastMiss).toBeUndefined()
    const c = await h.cc(conv.push(assistantText('b'), userText('again')).body(), {}, { at: T0 + 20 * SEC, account: { set: 'home', code: 'b' } })
    expect(c.result.accountSwitchedFrom).toBeUndefined()
    expect(c.decision.accounts).toEqual({ home: 'b' })
  })

  it('moving between serving sets (a Home model, an east model) is no Account switch and keeps the other set\'s records', async () => {
    const h = new Harness()
    const conv = new Conversation().push(userText(big(3000)))
    const a = await h.cc(conv.body(), {}, { account: 'home' })
    const lineage = a.summary.session.lineage
    conv.push(assistantText('a'), userText('next'))
    // The next call is served on an east model (its own serving set): the Home model's record stays.
    const b = await h.cc(conv.body(), {}, { at: T0 + 10 * SEC, served: LUNA, account: { set: EAST, code: 'b-use1' } })
    expect(b.result.accountSwitchedFrom).toBeUndefined()
    let st = await h.store.get(lineage)
    expect(st).toMatchObject({ accounts: { home: 'home', [EAST]: 'b-use1' } })
    expect(st!.accountSwitches).toBeUndefined()
    expect(Object.keys(st!.perModel).sort()).toEqual([LUNA, SONNET].sort())
    // A switch within the east set clears only the east set's models.
    const c = await h.cc(conv.push(assistantText('b'), userText('again')).body(), {}, { at: T0 + 20 * SEC, served: LUNA, account: { set: EAST, code: 'c-use1', setModels: [LUNA] } })
    expect(c.result.accountSwitchedFrom).toBe('b-use1')
    st = await h.store.get(lineage)
    expect(st!.accounts).toEqual({ home: 'home', [EAST]: 'c-use1' })
    expect(st!.perModel[SONNET]).toBeDefined()
  })

  it('a Responses chain\'s alias carries the assignments: a chain without session headers finds its Account', async () => {
    const h = new Harness()
    await h.step('openai-responses', { model: 'auto:fast', input: 'hi' }, {}, { responseId: 'resp_1', account: { set: EAST, code: 'c-use1' } })
    expect((await h.store.get('resp:resp_1'))?.accounts).toEqual({ [EAST]: 'c-use1' })
    // No session header: the lineage is new, the alias names the Account.
    const s = await h.step('openai-responses', { model: 'auto:fast', previous_response_id: 'resp_1', input: [{ role: 'user', content: 'more' }] }, { 'x-session-id': 'other' }, { at: T0 + SEC })
    expect(s.decision.accounts).toEqual({ [EAST]: 'c-use1' })
  })

  it('a 429 that another Account handles does not arm failover; one that no Account handles does', async () => {
    const h = new Harness()
    const conv = new Conversation().push(userText('q'))
    const first = await h.cc(conv.body(), {}, { status: 429, accountFailover: true })
    expect((await h.store.get(first.summary.session.lineage))?.lastFailure).toBeUndefined()
    const h2 = new Harness()
    const second = await h2.cc(conv.body(), {}, { status: 429 })
    expect((await h2.store.get(second.summary.session.lineage))?.lastFailure).toMatchObject({ status: 429 })
  })

  it('ServiceQuotaExceeded (a 400 capacity failure) is recorded like a 429; another 400 is not recorded', async () => {
    const conv = new Conversation().push(userText('q'))
    const h = new Harness()
    const q = await h.cc(conv.body(), {}, { status: 400, capacity: true })
    expect((await h.store.get(q.summary.session.lineage))).toMatchObject({ lastFailure: { model: SONNET, status: 429 }, failureStatus: { [SONNET]: 429 } })
    const h2 = new Harness()
    const v = await h2.cc(conv.body(), {}, { status: 400 })
    expect(await h2.store.get(v.summary.session.lineage)).toBeUndefined()
  })

  it('decide() reads the lineage once for the assignment (no extra state read)', async () => {
    const h = new Harness()
    const conv = new Conversation().push(userText('q'))
    await h.cc(conv.body(), {}, { account: 'home' })
    const gets: string[] = []
    const real = h.store.get.bind(h.store)
    ;(h.store as StateStore).get = async (k: string): Promise<SessionState | undefined> => { gets.push(k); return real(k) }
    const s = h.engine.summarize('anthropic-messages', conv.push(assistantText('a'), userText('next')).body(), { 'x-claude-code-session-id': 'sess-1' }, T0 + SEC)
    const d = await h.engine.decide(s)
    expect(d.accounts).toEqual({ home: 'home' })
    expect(gets.filter((k) => k === s.session.lineage)).toHaveLength(1)
  })
})
