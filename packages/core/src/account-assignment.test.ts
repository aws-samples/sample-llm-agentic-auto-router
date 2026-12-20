// Bedrock Accounts (ADR 0006; task 12-20 multi-account-mantle PR 4): the lineage's Account assignment lives in its
// state; a new Account leaves every cache record behind (cold switch); a failure another Account handles never arms
// model or profile failover.
import { describe, expect, it } from 'vitest'
import { SONNET } from './__fixtures__/catalog.ts'
import { Conversation, Harness, SEC, T0, userText, assistantText } from './__fixtures__/traces.ts'

const big = (n: number) => `context ${'x'.repeat(n * 4)}`

describe('Account assignment in the lineage state', () => {
  it('a served call stores its Account; a switch is cold (no warmth carried) and counted', async () => {
    const h = new Harness()
    const conv = new Conversation().push(userText(big(3000)))
    const a = await h.cc(conv.body(), {}, { account: 'home' })
    const lineage = a.summary.session.lineage
    expect((await h.store.get(lineage))).toMatchObject({ account: 'home' })
    expect(Object.keys((await h.store.get(lineage))!.perModel)).toEqual([SONNET])
    conv.push(assistantText('a'), userText('next'))
    const b = await h.cc(conv.body(), {}, { at: T0 + 10 * SEC, account: 'b' })
    expect(b.result.accountSwitchedFrom).toBe('home')
    const st = await h.store.get(lineage)
    expect(st).toMatchObject({ account: 'b', accountSwitches: 1 })
    // Only the record of this call on the new Account remains (the home Account's records stayed behind).
    expect(st!.perModel[SONNET]?.cachedTokens ?? 0).toBeGreaterThan(0)
    const c = await h.cc(conv.push(assistantText('b'), userText('again')).body(), {}, { at: T0 + 20 * SEC, account: 'b' })
    expect(c.result.accountSwitchedFrom).toBeUndefined()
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
})
