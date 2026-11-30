// Lane binding (ADR 0004, GLOSSARY): a member or service client bound to a sealed lane is served by that lane only,
// whatever it asks for; the only way to keep a caller's prompts inside a lane. console-api refuses a binding (422
// lane-binding-invalid) unless the lane is a sealed lane of the effective policy, identity is 'require' and every
// router task supports lanes; the field offers sealed lanes only and stays off below 'require'.

import FormField from '@cloudscape-design/components/form-field'
import Select from '@cloudscape-design/components/select'
import type { ConfigState } from '@auto-router/console-contract'
import { useConfig } from '../../api/hooks.ts'
import { useI18n } from '../../i18n/I18n.tsx'
import { sealedLaneNames } from './routing/lanes.ts'
import type { PolicyDoc } from './routing/model.ts'

export interface LaneChoice {
  /** Sealed lanes of the effective policy (else of the active document). */
  sealed: string[]
  /** Why a new binding cannot be made now; undefined when it can. */
  blocked?: 'unknown' | 'identity' | 'none'
}

/** What a binding may name, from the config state (undefined = not loaded or unreadable). */
export function laneChoice(s: ConfigState | undefined): LaneChoice {
  if (!s) return { sealed: [], blocked: 'unknown' }
  const doc = s.effective?.document ?? s.active.document
  const sealed = sealedLaneNames(doc.policy as PolicyDoc)
  const identity = s.effective ? s.effective.identityMode.value : doc.identity?.mode
  if (identity !== 'require') return { sealed, blocked: 'identity' }
  if (sealed.length === 0) return { sealed, blocked: 'none' }
  return { sealed }
}

/** The patch value: undefined = unchanged (never re-validated), null = unbind, else the lane. */
export const lanePatch = (next: string, before: string | undefined): string | null | undefined =>
  next === (before ?? '') ? undefined : next === '' ? null : next

export function LaneBindingField({ value, before, onChange }: { value: string; before: string | undefined; onChange: (lane: string) => void }) {
  const { t } = useI18n()
  const cfg = useConfig()
  const c = laneChoice(cfg.data)
  const none = { value: '', label: t('lanes.binding.none') }
  // A binding the config no longer holds as a sealed lane stays listed, so it can be seen and removed.
  const names = [...c.sealed, ...(before && !c.sealed.includes(before) ? [before] : [])]
  const options = [none, ...names.map((n) => ({ value: n, label: n, ...(c.sealed.includes(n) ? {} : { tags: [t('lanes.badge.open')] }) }))]
  // Below 'require' (or no sealed lane) only unbinding is possible.
  const disabled = c.blocked !== undefined && !before
  const why = c.blocked === 'identity' ? t('lanes.binding.needsRequire') : c.blocked === 'none' ? t('lanes.binding.noSealed') : c.blocked === 'unknown' && !cfg.isLoading ? t('lanes.binding.unknown') : undefined
  return (
    <FormField label={t('lanes.binding.label')} description={t('lanes.binding.help')}
      warningText={before && !c.sealed.includes(before) && !cfg.isLoading ? t('lanes.binding.gone', { name: before }) : undefined}
      constraintText={why}>
      <Select ariaLabel={t('lanes.binding.label')} disabled={disabled} selectedOption={options.find((o) => o.value === value) ?? none}
        options={c.blocked !== undefined ? options.filter((o) => o.value === '' || o.value === before) : options}
        onChange={(e) => onChange(e.detail.selectedOption.value as string)} />
    </FormField>
  )
}
