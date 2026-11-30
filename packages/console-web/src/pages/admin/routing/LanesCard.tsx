// Lanes (ADR 0004): admin-defined routes beside the tier ladder. Add or remove a lane, seal it, and pick its models per
// client type from the same sources as the pool pickers. Sealed vs not sealed is explained in the card; a dialect
// without models gets a warning that says what happens to its requests.

import Alert from '@cloudscape-design/components/alert'
import Box from '@cloudscape-design/components/box'
import Button from '@cloudscape-design/components/button'
import Container from '@cloudscape-design/components/container'
import FormField from '@cloudscape-design/components/form-field'
import Header from '@cloudscape-design/components/header'
import Input from '@cloudscape-design/components/input'
import Multiselect from '@cloudscape-design/components/multiselect'
import SpaceBetween from '@cloudscape-design/components/space-between'
import Toggle from '@cloudscape-design/components/toggle'
import type { ConfigDocument, Dialect } from '@auto-router/console-contract'
import { useState } from 'react'
import { LaneBadge } from '../../../components/values.tsx'
import { useI18n } from '../../../i18n/I18n.tsx'
import { Rich } from './ModeCard.tsx'
import { addLane, LANE_LIMITS, laneModelOptions, laneModels, laneNameIssue, laneRefs, lanesOf, missingDialects, refCount, removeLane, setLaneModels, setLaneSealed } from './lanes.ts'
import { DIALECTS, policyOf, type LaneDoc, type RoutingCtx } from './model.ts'
import { dollars, modelName, priceOf } from './names.ts'

export function LanesCard({ doc, ctx, onChange }: { doc: ConfigDocument; ctx: RoutingCtx; onChange: (d: ConfigDocument) => void }) {
  const { t } = useI18n()
  const lanes = lanesOf(policyOf(doc))
  const [name, setName] = useState('')
  const issue = name === '' ? undefined : laneNameIssue(name, lanes.map(([n]) => n))
  const full = lanes.length >= LANE_LIMITS.maxLanes
  const add = () => { if (name && !issue && !full) { onChange(addLane(doc, name, true)); setName('') } }
  return (
    <Container data-testid="lanes-card" header={<Header variant="h2" description={t('lanes.help')} counter={`(${lanes.length}/${LANE_LIMITS.maxLanes})`}>{t('lanes.title')}</Header>}>
      <SpaceBetween size="l">
        <SpaceBetween size="xxs">
          <Box variant="small" color="text-body-secondary">{t('lanes.sealed.help')}</Box>
          <Box variant="small" color="text-body-secondary"><Rich text={t('lanes.compliance')} /></Box>
        </SpaceBetween>
        {lanes.length === 0 && <Box color="text-body-secondary">{t('lanes.empty')}</Box>}
        {lanes.map(([n, lane]) => <LaneSection key={n} name={n} lane={lane} doc={doc} ctx={ctx} onChange={onChange} />)}
        <SpaceBetween direction="horizontal" size="xs" alignItems="end">
          <FormField label={t('lanes.name')} description={t('lanes.name.help')} errorText={issue ? t(`lanes.name.error.${issue}`) : undefined} constraintText={full ? t('lanes.max', { max: LANE_LIMITS.maxLanes }) : undefined}>
            <Input ariaLabel={t('lanes.name')} value={name} disabled={full} onChange={(e) => setName(e.detail.value.trim())} onKeyDown={(e) => { if (e.detail.key === 'Enter') add() }} />
          </FormField>
          <Button iconName="add-plus" disabled={!name || issue !== undefined || full} onClick={add}>{t('lanes.add')}</Button>
        </SpaceBetween>
      </SpaceBetween>
    </Container>
  )
}

function LaneSection({ name, lane, doc, ctx, onChange }: { name: string; lane: LaneDoc; doc: ConfigDocument; ctx: RoutingCtx; onChange: (d: ConfigDocument) => void }) {
  const { t } = useI18n()
  const refs = refCount(laneRefs(doc, name))
  const missing = missingDialects(lane)
  return (
    <div data-testid={`lane-${name}`}>
      <SpaceBetween size="s">
        <SpaceBetween direction="horizontal" size="s" alignItems="center">
          <LaneBadge lane={name} />
          <Toggle checked={lane.sealed} ariaLabel={`${t('lanes.sealed')} ${name}`} onChange={(e) => onChange(setLaneSealed(doc, name, e.detail.checked))}>{t('lanes.sealed')}</Toggle>
          <Button variant="icon" iconName="remove" ariaLabel={t('lanes.remove', { name })} onClick={() => onChange(removeLane(doc, name))} />
          {refs > 0 && <Box variant="small" color="text-status-warning">{t('lanes.remove.refs', { count: refs })}</Box>}
        </SpaceBetween>
        <Box variant="small" color="text-body-secondary"><Rich text={t('lanes.alias', { alias: `\`auto:${name}\`` })} /></Box>
        {missing.length === DIALECTS.length && <Alert type="warning">{t('lanes.noModelAtAll')}</Alert>}
        {DIALECTS.map((d) => <LaneModels key={d} name={name} lane={lane} d={d} doc={doc} ctx={ctx} onChange={onChange} />)}
      </SpaceBetween>
    </div>
  )
}

function LaneModels({ name, lane, d, doc, ctx, onChange }: { name: string; lane: LaneDoc; d: Dialect; doc: ConfigDocument; ctx: RoutingCtx; onChange: (d: ConfigDocument) => void }) {
  const { t } = useI18n()
  const chosen = laneModels(lane, d)
  const option = (m: string) => {
    const pr = priceOf(ctx.catalog, m)
    return { value: m, label: modelName(m), description: pr ? `${m} · ${t('policy.pools.price', { input: dollars(pr.input).slice(1), output: dollars(pr.output).slice(1) })}` : m }
  }
  // A model the document lists but the pickers do not offer (outside the universe) stays visible and removable.
  const options = [...new Set([...laneModelOptions(ctx, d), ...chosen])].map(option)
  const tooMany = chosen.length > LANE_LIMITS.maxModelsPerDialect
  const missing = chosen.length === 0
  const label = t(`policy.client.${d}`)
  return (
    <FormField label={label} errorText={tooMany ? t('lanes.models.max', { max: LANE_LIMITS.maxModelsPerDialect }) : undefined}
      warningText={missing && missingDialects(lane).length < DIALECTS.length ? t(lane.sealed ? 'lanes.missing.sealed' : 'lanes.missing.open') : undefined}>
      <Multiselect ariaLabel={`${name} ${label}`} placeholder={t('lanes.models.placeholder')} filteringType="auto" expandToViewport
        options={options} selectedOptions={options.filter((o) => chosen.includes(o.value))}
        onChange={(e) => onChange(setLaneModels(doc, name, d, e.detail.selectedOptions.map((o) => o.value as string)))} />
    </FormField>
  )
}

/**
 * ADR 0004: under a rule that targets a sealed lane, the persistent reminder that rules are best effort (only a
 * member or client binding keeps a caller inside the lane); a lane the draft lacks is an error.
 */
export function LaneTargetNote({ doc, lane }: { doc: ConfigDocument; lane: string | undefined }) {
  const { t } = useI18n()
  if (lane === undefined) return null
  const l = policyOf(doc).lanes?.[lane]
  if (!l) return <Box variant="small" color="text-status-error" data-testid="lane-unknown">{t('lanes.rule.unknownLane', { name: lane })}</Box>
  return l.sealed ? <Box variant="small" color="text-status-warning" data-testid="lane-best-effort">{t('lanes.bestEffort')}</Box> : null
}
