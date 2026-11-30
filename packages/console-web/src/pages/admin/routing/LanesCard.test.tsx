// Lanes card (ADR 0004): add a lane with core's name rules, seal it, the warning for APIs without models (refused
// when sealed, back to the pool otherwise), and removing it with what points at it.
import { loadCatalog } from '@auto-router/pricing'
import type { CatalogModelView, ConfigDocument, Dialect, Tier } from '@auto-router/console-contract'
import { fireEvent, render, screen, within } from '@testing-library/react'
import { useState } from 'react'
import { describe, expect, it } from 'vitest'
import { I18nRoot, loadLocale } from '../../../i18n/I18n.tsx'
import { createTranslator, loadMessages } from '../../../i18n/messages.ts'
import { v11 } from './fixtures.ts'
import { LanesCard, LaneTargetNote } from './LanesCard.tsx'
import { setLaneModels } from './lanes.ts'
import { policyOf, type RoutingCtx } from './model.ts'

const catalog: CatalogModelView[] = loadCatalog('ap-southeast-1').models.map((m) => ({ modelId: m.modelId, tier: m.tier as Tier, dialects: m.dialects as Dialect[], contextWindow: m.contextWindow }))
const ctx: RoutingCtx = { catalog, universe: catalog.map((m) => m.modelId) }

function Harness({ start, onDoc }: { start: ConfigDocument; onDoc: (d: ConfigDocument) => void }) {
  const [doc, setDoc] = useState(start)
  return <LanesCard doc={doc} ctx={ctx} onChange={(d) => { setDoc(d); onDoc(d) }} />
}

const input = (label: string) => screen.getByLabelText(label).closest('input') ?? (screen.getByLabelText(label) as HTMLInputElement)

describe('LanesCard', () => {
  it('adds a sealed lane, refuses bad names, warns per API without models, unseals and removes', async () => {
    const t = createTranslator('en', await loadMessages('en'))
    let last: ConfigDocument = v11()
    render(<I18nRoot initial={await loadLocale('en')}><Harness start={v11()} onDoc={(d) => { last = d }} /></I18nRoot>)
    expect(screen.getByText(t('lanes.empty'))).toBeTruthy()
    const name = input(t('lanes.name'))
    fireEvent.change(name, { target: { value: 'fast' } })
    expect(screen.getByText(t('lanes.name.error.reserved'))).toBeTruthy()
    fireEvent.change(name, { target: { value: 'Hr' } })
    expect(screen.getByText(t('lanes.name.error.pattern'))).toBeTruthy()
    fireEvent.change(name, { target: { value: 'hr' } })
    fireEvent.click(screen.getByRole('button', { name: t('lanes.add') }))
    expect(policyOf(last).lanes).toEqual({ hr: { sealed: true, models: {} } })
    const lane = screen.getByTestId('lane-hr')
    expect(within(lane).getByText(t('lanes.noModelAtAll'))).toBeTruthy()

    // With a model for Claude clients only, the two OpenAI APIs say what happens to their requests.
    const withModel = setLaneModels(last, 'hr', 'anthropic-messages', ['global.anthropic.claude-sonnet-5-5'])
    render(<I18nRoot initial={await loadLocale('en')}><Harness start={withModel} onDoc={(d) => { last = d }} /></I18nRoot>)
    const cards = screen.getAllByTestId('lane-hr')
    const card = cards[cards.length - 1] as HTMLElement
    expect(within(card).getAllByText(t('lanes.missing.sealed')).length).toBe(2)
    fireEvent.click(within(card).getByRole('switch', { name: `${t('lanes.sealed')} hr` }))
    expect(policyOf(last).lanes?.hr?.sealed).toBe(false)
    expect(within(card).getAllByText(t('lanes.missing.open')).length).toBe(2)
    fireEvent.click(within(card).getByRole('button', { name: t('lanes.remove', { name: 'hr' }) }))
    expect(policyOf(last).lanes).toBeUndefined()
  })

  it('a rule into a sealed lane carries the best-effort note; a lane the draft lacks is an error', async () => {
    const t = createTranslator('zh-CN', await loadMessages('zh-CN'))
    const doc = setLaneModels(v11(), 'hr', 'anthropic-messages', ['global.anthropic.claude-sonnet-5-5'])
    policyOf(doc).lanes = { hr: { sealed: true, models: { 'anthropic-messages': [{ model: 'global.anthropic.claude-sonnet-5-5' }] } }, research: { sealed: false, models: { 'anthropic-messages': [{ model: 'global.anthropic.claude-opus-5-5' }] } } }
    render(<I18nRoot initial={await loadLocale('zh-CN')}>
      <div data-testid="a"><LaneTargetNote doc={doc} lane="hr" /></div>
      <div data-testid="b"><LaneTargetNote doc={doc} lane="research" /></div>
      <div data-testid="c"><LaneTargetNote doc={doc} lane="legal" /></div>
      <div data-testid="d"><LaneTargetNote doc={doc} lane={undefined} /></div>
    </I18nRoot>)
    expect(screen.getByTestId('a').textContent).toBe(t('lanes.bestEffort'))
    expect(screen.getByTestId('b').textContent).toBe('')
    expect(screen.getByTestId('c').textContent).toBe(t('lanes.rule.unknownLane', { name: 'legal' }))
    expect(screen.getByTestId('d').textContent).toBe('')
  })
})
