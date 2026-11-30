import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { I18nRoot, loadLocale } from '../../i18n/I18n.tsx'
import type { Locale } from '../../i18n/locale.ts'
import { createTranslator, loadMessages } from '../../i18n/messages.ts'
import { PrefsRoot } from '../../prefs/prefs.tsx'
import { EffectsList } from './Policy.tsx'

describe.each(['en', 'zh-CN'] as Locale[])('activation effects (%s)', (locale) => {
  it('shows cannot-compare as its own error with the copy and the detail', async () => {
    const t = createTranslator(locale, await loadMessages(locale))
    render(<PrefsRoot><I18nRoot initial={await loadLocale(locale)}>
      <EffectsList effects={[{ effect: 'cannot-compare', severity: 'disruptive', detail: 'policy.mode: invalid' }]} />
    </I18nRoot></PrefsRoot>)
    const box = await screen.findByTestId('effect-cannot-compare')
    expect(box.textContent).toContain(t('config.effects.cannotCompare'))
    expect(box.textContent).toContain('policy.mode: invalid')
  })
})

describe.each(['en', 'zh-CN'] as Locale[])('console-api effects (%s)', (locale) => {
  it('identity and assessor effects render the console copy with the English detail', async () => {
    const t = createTranslator(locale, await loadMessages(locale))
    render(<PrefsRoot><I18nRoot initial={await loadLocale(locale)}>
      <EffectsList effects={[
        { effect: 'identity-weakened', severity: 'disruptive', detail: 'identity require → observe' },
        { effect: 'identity-strengthened', severity: 'info', detail: 'identity off → observe' },
        { effect: 'assessor-mode', severity: 'warn', detail: 'assessor auto → observe' },
      ]} />
    </I18nRoot></PrefsRoot>)
    expect((await screen.findByTestId('effect-identity-weakened')).textContent).toContain(t('ext.effects.identityWeakened'))
    expect(screen.getByTestId('effect-identity-weakened').textContent).toContain('identity require → observe')
    expect(screen.getByTestId('effect-identity-strengthened').textContent).toContain(t('ext.effects.identityStrengthened'))
    expect(screen.getByTestId('effect-assessor-mode').textContent).toContain(t('ext.effects.assessorMode'))
  })
})

describe.each(['en', 'zh-CN'] as Locale[])('lane effects (ADR 0004, %s)', (locale) => {
  it('render the console copy with the lane, the model and the severity; core detail kept', async () => {
    const t = createTranslator(locale, await loadMessages(locale))
    render(<PrefsRoot><I18nRoot initial={await loadLocale(locale)}>
      <EffectsList effects={[
        { effect: 'lane-added', severity: 'info', lane: 'hr', detail: 'lane hr added' },
        { effect: 'lane-removed', severity: 'disruptive', lane: 'legal', detail: 'lane legal removed: callers bound to it and sessions in it are refused at once' },
        { effect: 'lane-unsealed', severity: 'disruptive', lane: 'hr', detail: 'lane hr no longer sealed' },
        { effect: 'lane-sealed', severity: 'info', lane: 'eu', detail: 'lane eu sealed' },
        { effect: 'lane-model-removed', severity: 'warn', lane: 'eu', dialect: 'anthropic-messages', model: 'global.anthropic.claude-opus-5-5', detail: 'lane eu, anthropic-messages: removed' },
        { effect: 'lane-model-added', severity: 'info', lane: 'eu', model: 'global.anthropic.claude-sonnet-5-5', detail: 'joins' },
      ]} />
    </I18nRoot></PrefsRoot>)
    const text = (id: string) => screen.getByTestId(`effect-${id}`).textContent ?? ''
    expect(await screen.findByTestId('effect-lane-added')).toBeTruthy()
    expect(text('lane-added')).toContain(t('lanes.effect.added', { lane: 'hr' }))
    expect(text('lane-removed')).toContain(t('lanes.effect.removed', { lane: 'legal', severity: 'disruptive' }))
    expect(text('lane-removed')).toContain('refused at once')
    expect(t('lanes.effect.removed', { lane: 'legal', severity: 'disruptive' })).not.toBe(t('lanes.effect.removed', { lane: 'legal', severity: 'warn' }))
    expect(text('lane-unsealed')).toContain(t('lanes.effect.unsealed', { lane: 'hr' }))
    expect(text('lane-sealed')).toContain(t('lanes.effect.sealed', { lane: 'eu' }))
    expect(text('lane-model-removed')).toContain(t('lanes.effect.modelRemoved', { lane: 'eu', model: 'global.anthropic.claude-opus-5-5', severity: 'warn' }))
    expect(text('lane-model-added')).toContain('global.anthropic.claude-sonnet-5-5')
  })
})
