// Bedrock accounts (ADR 0006, 0007): the configuration document's accounts section, edited here and applied like
// routing (validate, review, activate as a new configuration version). The Home account (the deploy account in the
// deploy Region) is always there and serves every catalog model of its Region; only its weight can change (down to 0).
// The deployment's Account boundary is shown read-only: it is a deploy decision the IAM policies and VPC endpoints
// enforce, and the router's validator refuses an Account outside it.
import Alert from '@cloudscape-design/components/alert'
import Box from '@cloudscape-design/components/box'
import Button from '@cloudscape-design/components/button'
import ColumnLayout from '@cloudscape-design/components/column-layout'
import Container from '@cloudscape-design/components/container'
import ContentLayout from '@cloudscape-design/components/content-layout'
import FormField from '@cloudscape-design/components/form-field'
import Header from '@cloudscape-design/components/header'
import Input from '@cloudscape-design/components/input'
import KeyValuePairs from '@cloudscape-design/components/key-value-pairs'
import Modal from '@cloudscape-design/components/modal'
import Multiselect from '@cloudscape-design/components/multiselect'
import Select from '@cloudscape-design/components/select'
import SpaceBetween from '@cloudscape-design/components/space-between'
import Table from '@cloudscape-design/components/table'
import Toggle from '@cloudscape-design/components/toggle'
import type { AccountsSectionDoc, AccountsView, BedrockAccountDoc, ConfigDocument, ConfigState, ValidationIssue } from '@auto-router/console-contract'
import { useEffect, useState } from 'react'
import { useAccounts, useConfig, useValidateConfig } from '../../api/hooks.ts'
import { DeliveryBanner } from '../../components/delivery.tsx'
import { QueryView } from '../../components/states.tsx'
import { Mono } from '../../components/values.tsx'
import { useI18n } from '../../i18n/I18n.tsx'
import { ActivateModal } from './Policy.tsx'

const CODE_RE = /^[a-z][a-z0-9-]{0,31}$/
const ACCOUNT_RE = /^\d{12}$/
const opt = (v: string, label?: string) => ({ value: v, label: label ?? v })
export const newAccount = (region: string): BedrockAccountDoc => ({ code: '', accountId: '', region, enabled: true, weight: 100, models: [] })
const roleName = (arn: string | undefined): string => (arn ? arn.slice(arn.lastIndexOf('/') + 1) : '')
const underAccount = (issues: readonly ValidationIssue[], i: number) => issues.filter((x) => x.path === `/accounts/accounts/${i}` || x.path.startsWith(`/accounts/accounts/${i}/`))

export default function BedrockAccounts() {
  const { t } = useI18n()
  const cfg = useConfig()
  const view = useAccounts()
  if (cfg.data && view.data) return <Editor cfg={cfg.data} view={view.data} />
  return (
    <ContentLayout header={<Header variant="h1" description={t('accounts.description')}>{t('accounts.title')}</Header>}>
      <QueryView q={cfg} notFound="config">{() => <QueryView q={view}>{() => null}</QueryView>}</QueryView>
    </ContentLayout>
  )
}

function Editor({ cfg, view }: { cfg: ConfigState; view: AccountsView }) {
  const { t } = useI18n()
  const from = cfg.effective?.document ?? cfg.active.document
  const start: AccountsSectionDoc = from.accounts ?? { accounts: [] }
  const [homeWeight, setHomeWeight] = useState<number>(start.homeWeight ?? view.home.weight)
  const [list, setList] = useState<BedrockAccountDoc[]>(() => structuredClone(start.accounts))
  const [editing, setEditing] = useState<{ index: number | undefined; draft: BedrockAccountDoc } | undefined>()
  const [activating, setActivating] = useState(false)
  const validate = useValidateConfig()
  useEffect(() => { setList(structuredClone(start.accounts)); setHomeWeight(start.homeWeight ?? view.home.weight) }, [cfg.active.version])
  useEffect(() => { validate.reset() }, [list, homeWeight])
  const section: AccountsSectionDoc = { ...(homeWeight !== 100 ? { homeWeight } : {}), accounts: list }
  const dirty = JSON.stringify(section) !== JSON.stringify({ ...(start.homeWeight !== undefined && start.homeWeight !== 100 ? { homeWeight: start.homeWeight } : {}), accounts: start.accounts })
  const next: ConfigDocument = dirty ? { ...from, accounts: section } : from
  const issues = validate.data && !validate.data.ok ? validate.data.issues : []
  const sectionIssues = issues.filter((x) => x.path.startsWith('/accounts') && !/^\/accounts\/accounts\/\d+(\/|$)/.test(x.path))
  const regions = [view.home.region, ...view.boundary.regions]
  const models = cfg.catalog.models.filter((m) => !m.provider).map((m) => m.modelId)
  return (
    <ContentLayout header={<Header variant="h1" description={t('accounts.description')} actions={
      <SpaceBetween direction="horizontal" size="xs">
        <Button iconName="add-plus" onClick={() => setEditing({ index: undefined, draft: newAccount(view.home.region) })}>{t('accounts.add')}</Button>
        <Button disabled={!dirty} loading={validate.isPending && !activating} onClick={() => validate.mutate({ document: next })}>{t('config.validate')}</Button>
        <Button variant="primary" disabled={!dirty} onClick={() => { validate.mutate({ document: next }); setActivating(true) }}>{t('config.activate')}</Button>
      </SpaceBetween>
    }>{t('accounts.title')}</Header>}>
      <SpaceBetween size="l">
        <DeliveryBanner d={cfg.delivery} kind="config" />
        <Container header={<Header variant="h2" description={t('accounts.boundary.description')}>{t('accounts.boundary.title')}</Header>} data-testid="accounts-boundary">
          <KeyValuePairs columns={4} items={[
            { label: t('accounts.boundary.accounts'), value: view.boundary.accountIds.length ? <SpaceBetween size="xxs">{view.boundary.accountIds.map((x) => <Mono key={x}>{x}</Mono>)}</SpaceBetween> : '—' },
            { label: t('accounts.boundary.orgs'), value: view.boundary.orgIds.length ? <SpaceBetween size="xxs">{view.boundary.orgIds.map((x) => <Mono key={x}>{x}</Mono>)}</SpaceBetween> : '—' },
            { label: t('accounts.boundary.prefix'), value: view.boundary.rolePrefix ? <Mono>{view.boundary.rolePrefix}</Mono> : '—' },
            { label: t('accounts.boundary.regions'), value: regions.join(', ') },
          ]} />
        </Container>
        {dirty && <Alert type="info" data-testid="accounts-unsaved">{t('accounts.unsaved')}</Alert>}
        {sectionIssues.length > 0 && <Alert type="error">{sectionIssues.map((x, k) => <div key={k}><Mono>{t('config.error.path', { path: x.path, message: x.message })}</Mono></div>)}</Alert>}
        <Container header={<Header variant="h2" description={t('accounts.home.description')}>{t('accounts.home.title')}</Header>} data-testid="accounts-home">
          <ColumnLayout columns={3}>
            <FormField label={t('accounts.col.account')}><Mono>{view.home.accountId || '—'}</Mono></FormField>
            <FormField label={t('accounts.col.region')}><Mono>{view.home.region}</Mono></FormField>
            <FormField label={t('accounts.col.weight')} description={t('accounts.home.weight')}>
              <Input type="number" value={String(homeWeight)} ariaLabel={t('accounts.home.weightLabel')} onChange={(e) => { const n = Number(e.detail.value); if (Number.isInteger(n) && n >= 0 && n <= 1000) setHomeWeight(n) }} />
            </FormField>
          </ColumnLayout>
        </Container>
        <Table data-testid="accounts-table" items={list} trackBy="code" header={<Header variant="h2" counter={`(${list.length})`}>{t('accounts.list')}</Header>}
          empty={<Box textAlign="center" color="inherit">{t('accounts.none')}</Box>}
          columnDefinitions={[
            { id: 'code', header: t('accounts.col.code'), isRowHeader: true, cell: (a) => <Mono>{a.code}</Mono> },
            { id: 'account', header: t('accounts.col.account'), cell: (a) => <Mono>{a.accountId}</Mono> },
            { id: 'region', header: t('accounts.col.region'), cell: (a) => a.region },
            { id: 'role', header: t('accounts.col.role'), cell: (a) => (a.roleArn ? <Mono>{roleName(a.roleArn)}</Mono> : t('accounts.role.taskRole')) },
            { id: 'enabled', header: t('accounts.col.enabled'), cell: (a) => (a.enabled ? t('common.yes') : t('common.no')) },
            { id: 'weight', header: t('accounts.col.weight'), cell: (a) => a.weight },
            { id: 'models', header: t('accounts.col.models'), cell: (a) => a.models.length },
            { id: 'issues', header: '', cell: (a) => { const n = underAccount(issues, list.indexOf(a)).length; return n ? <Box color="text-status-error">{t('accounts.issues', { count: n })}</Box> : null } },
            { id: 'actions', header: t('models.col.actions'), cell: (a) => (
              <SpaceBetween direction="horizontal" size="xs">
                <Button variant="inline-link" onClick={() => setEditing({ index: list.indexOf(a), draft: structuredClone(a) })}>{t('common.edit')}</Button>
                <Button variant="inline-link" onClick={() => setList((cur) => cur.filter((x) => x !== a))}>{t('accounts.remove')}</Button>
              </SpaceBetween>
            ) },
          ]} />
      </SpaceBetween>
      {editing && (
        <AccountModal initial={editing.draft} isNew={editing.index === undefined} homeAccountId={view.home.accountId} regions={regions} models={models}
          taken={list.filter((_, k) => k !== editing.index).map((x) => x.code)} issues={editing.index === undefined ? [] : underAccount(issues, editing.index)}
          onClose={() => setEditing(undefined)}
          onSave={(a) => { setList((cur) => (editing.index === undefined ? [...cur, a] : cur.map((x, k) => (k === editing.index ? a : x)))); setEditing(undefined) }} />
      )}
      {activating && (
        <ActivateModal prev={cfg.active.document} next={next} result={validate.data} validating={validate.isPending} validateError={validate.error} baseVersion={cfg.active.version}
          onClose={() => setActivating(false)} onConflict={() => setActivating(false)} />
      )}
    </ContentLayout>
  )
}

function AccountModal({ initial, isNew, homeAccountId, regions, models, taken, issues, onSave, onClose }: {
  initial: BedrockAccountDoc; isNew: boolean; homeAccountId: string; regions: string[]; models: string[]; taken: string[]; issues: ValidationIssue[]
  onSave: (a: BedrockAccountDoc) => void; onClose: () => void
}) {
  const { t } = useI18n()
  const [a, setA] = useState<BedrockAccountDoc>(initial)
  const set = (fn: (d: BedrockAccountDoc) => void) => setA((cur) => { const d = structuredClone(cur); fn(d); return d })
  const home = a.accountId === homeAccountId
  const fieldError = (f: string) => { const hits = issues.filter((x) => x.path.split('/')[4] === f); return hits.length ? hits.map((x) => x.message).join('; ') : undefined }
  const codeError = !CODE_RE.test(a.code) || a.code === 'home' ? t('accounts.form.code.invalid') : taken.includes(a.code) ? t('accounts.form.code.taken') : undefined
  const ok = !codeError && ACCOUNT_RE.test(a.accountId) && (home || (!!a.roleArn && !!a.externalId))
  // An Account in the Home AWS account is signed by the task role: no role, no ExternalId.
  const tidy = (x: BedrockAccountDoc): BedrockAccountDoc => { const out = structuredClone(x); if (out.accountId === homeAccountId) { delete out.roleArn; delete out.externalId } return out }
  return (
    <Modal visible size="large" onDismiss={onClose} header={isNew ? t('accounts.form.title.new') : t('accounts.form.title.edit', { code: initial.code })}
      footer={<Box float="right"><SpaceBetween direction="horizontal" size="xs">
        <Button variant="link" onClick={onClose}>{t('common.cancel')}</Button>
        <Button variant="primary" disabled={!ok} onClick={() => onSave(tidy(a))}>{t('accounts.form.save')}</Button>
      </SpaceBetween></Box>}>
      <ColumnLayout columns={2}>
        <FormField label={t('accounts.col.code')} description={t('accounts.form.code.help')} errorText={(isNew ? codeError : undefined) ?? fieldError('code')}>
          <Input value={a.code} disabled={!isNew} onChange={(e) => set((d) => { d.code = e.detail.value.trim() })} />
        </FormField>
        <FormField label={t('accounts.col.account')} errorText={fieldError('accountId')}>
          <Input value={a.accountId} inputMode="numeric" onChange={(e) => set((d) => { d.accountId = e.detail.value.trim() })} />
        </FormField>
        <FormField label={t('accounts.col.region')} errorText={fieldError('region')}>
          <Select selectedOption={opt(a.region)} options={regions.map((r) => opt(r))} onChange={(e) => set((d) => { d.region = e.detail.selectedOption.value as string })} />
        </FormField>
        <FormField label={t('accounts.col.weight')} errorText={fieldError('weight')}>
          <Input type="number" value={String(a.weight)} onChange={(e) => { const n = Number(e.detail.value); if (Number.isInteger(n) && n >= 0 && n <= 1000) set((d) => { d.weight = n }) }} />
        </FormField>
        {!home && (
          <FormField label={t('accounts.form.roleArn')} description={t('accounts.form.roleArn.help')} errorText={fieldError('roleArn')}>
            <Input value={a.roleArn ?? ''} onChange={(e) => set((d) => { d.roleArn = e.detail.value.trim() })} />
          </FormField>
        )}
        {!home && (
          <FormField label={t('accounts.form.externalId')} description={t('accounts.form.externalId.help')} errorText={fieldError('externalId')}>
            <Input value={a.externalId ?? ''} autoComplete={false} spellcheck={false} onChange={(e) => set((d) => { d.externalId = e.detail.value.trim() })} />
          </FormField>
        )}
        {home && <Box color="text-body-secondary">{t('accounts.form.home')}</Box>}
        <FormField label={t('accounts.col.enabled')}>
          <Toggle checked={a.enabled} onChange={(e) => set((d) => { d.enabled = e.detail.checked })}>{a.enabled ? t('common.yes') : t('common.no')}</Toggle>
        </FormField>
      </ColumnLayout>
      <FormField label={t('accounts.col.models')} description={t('accounts.form.models.help')} errorText={fieldError('models')}>
        <Multiselect selectedOptions={a.models.map((m) => opt(m))} options={models.map((m) => opt(m))} filteringType="auto"
          onChange={(e) => set((d) => { d.models = e.detail.selectedOptions.map((o) => o.value as string) })} />
      </FormField>
    </Modal>
  )
}
