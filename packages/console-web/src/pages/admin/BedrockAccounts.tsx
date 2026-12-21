// Bedrock accounts (ADR 0006, 0007): the configuration document's accounts section, edited here and applied like
// routing (validate, review, activate as a new configuration version). The Home account (the deploy account in the
// deploy Region) is always there and serves every catalog model of its Region; only its weight can change (down to 0).
// The deployment's Account boundary is shown read-only: it is a deploy decision the IAM policies and VPC endpoints
// enforce, and the router's validator refuses an Account outside it.
// API key Accounts (ADR 0008; the deployment's -c mantleApiKeys=on): Account auth `apiKey` instead of a role. Their key
// is not part of the configuration: the Key action writes it to Secrets Manager (write-only; the page shows only set,
// its last 4 characters, the save time, its kind and expiry), checked against the account id and Region in the table.
// ADR 0009: the account id of an API key Account comes from its key. The Account form takes the key too (before or after
// the other fields): POST key-info reads its account (STS for a short-term key, the alias suffix of a long-term key)
// and the form shows it read-only; it can be typed only when the key names none. Saving the form stores the key first
// and adds the Account to the draft once it is stored. With the boundary's apiKeyAccounts `any`, any account but Home.
// Edits are saved to the console's server-side draft (PUT /api/admin/config, as the routing page saves it) as they are
// made, so a reload keeps them until Activate or Discard draft; a stored key of an Account not in force says so.
import Alert from '@cloudscape-design/components/alert'
import DatePicker from '@cloudscape-design/components/date-picker'
import StatusIndicator from '@cloudscape-design/components/status-indicator'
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
import type { AccountBoundaryView, AccountKeyInfo, AccountsSectionDoc, AccountsView, BedrockAccountDoc, ConfigDocument, ConfigState, ValidationIssue } from '@auto-router/console-contract'
import { EXTERNAL_ID_MASK, maskExternalIds } from '@auto-router/console-contract'
import { useEffect, useRef, useState } from 'react'
import { ApiError } from '../../api/client.ts'
import { useAccountKey, useAccountKeyInfo, useAccounts, useConfig, useDeleteAccountKey, useDiscardDraft, usePutAccountKey, useSaveDraft, useValidateConfig } from '../../api/hooks.ts'
import { useFlash } from '../../app/flash.tsx'
import { DeliveryBanner } from '../../components/delivery.tsx'
import { QueryView, useMutationErrorText } from '../../components/states.tsx'
import { Mono, useTime } from '../../components/values.tsx'
import { useI18n } from '../../i18n/I18n.tsx'
import { ActivateModal } from './Policy.tsx'

const CODE_RE = /^[a-z][a-z0-9-]{0,31}$/
const ACCOUNT_RE = /^\d{12}$/
/** A Bedrock API key's shape before it is looked up: long-term `ABSK…` or short-term `bedrock-api-key-…`. */
const KEY_PREFIX_RE = /^(ABSK|bedrock-api-key-)[A-Za-z0-9+/=_-]{16,}$/
const opt = (v: string, label?: string) => ({ value: v, label: label ?? v })
export const newAccount = (region: string): BedrockAccountDoc => ({ code: '', accountId: '', region, enabled: true, weight: 100, models: [] })
const roleName = (arn: string | undefined): string => (arn ? arn.slice(arn.lastIndexOf('/') + 1) : '')
/** The models an API key Account may list (ADR 0008): Mantle models whose every dialect is an OpenAI one. */
const API_KEY_DIALECTS = new Set(['openai-chat', 'openai-responses'])
export const apiKeyModel = (m: { provider?: string; service?: string; dialects: readonly string[] }): boolean =>
  !m.provider && m.service === 'mantle' && m.dialects.length > 0 && m.dialects.every((d) => API_KEY_DIALECTS.has(d))
/**
 * An API key Account that only `-c mantleApiKeyAccounts=any` allows (ADR 0009): its account is in neither the
 * boundary's accounts nor an Organization. Narrowing the deployment to `boundary` would make the router refuse the
 * whole document that holds it (review S3), so the table marks it.
 */
export const anyOnly = (b: AccountBoundaryView, a: BedrockAccountDoc): boolean =>
  b.apiKeyAccounts === 'any' && a.auth === 'apiKey' && b.orgIds.length === 0 && !b.accountIds.includes(a.accountId)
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

/** A section as the page compares it: homeWeight only when it is not 100. */
const sectionOf = (homeWeight: number | undefined, accounts: BedrockAccountDoc[]): AccountsSectionDoc =>
  ({ ...(homeWeight !== undefined && homeWeight !== 100 ? { homeWeight } : {}), accounts })
const same = (a: AccountsSectionDoc, b: AccountsSectionDoc): boolean => JSON.stringify(sectionOf(a.homeWeight, a.accounts)) === JSON.stringify(sectionOf(b.homeWeight, b.accounts))
/**
 * Changes from `live` to `next`, by Account code (added, removed or changed), plus a changed Home weight. `extIds`:
 * codes whose ExternalId the saved draft changes; an Account still showing the mask has that change (masks read alike).
 */
export const changeCount = (live: AccountsSectionDoc, next: AccountsSectionDoc, extIds: readonly string[] = []): number => {
  const byCode = new Map(live.accounts.map((a) => [a.code, JSON.stringify(a)]))
  const codes = new Set(next.accounts.map((a) => a.code))
  return next.accounts.filter((a) => byCode.get(a.code) !== JSON.stringify(a) || (extIds.includes(a.code) && a.externalId === EXTERNAL_ID_MASK)).length
    + live.accounts.filter((a) => !codes.has(a.code)).length + ((live.homeWeight ?? 100) !== (next.homeWeight ?? 100) ? 1 : 0)
}
const otherSections = (a: ConfigDocument, b: ConfigDocument): string[] =>
  [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => k !== 'accounts' && k !== 'version'
    && JSON.stringify((a as unknown as Record<string, unknown>)[k]) !== JSON.stringify((b as unknown as Record<string, unknown>)[k])).sort()

function Editor({ cfg, view }: { cfg: ConfigState; view: AccountsView }) {
  const { t } = useI18n()
  const flash = useFlash()
  const errorText = useMutationErrorText()
  // The page's edits live in the console's one server-side draft (PUT /api/admin/config), like the routing page's, so
  // they survive a reload until they are activated or the draft is discarded. Activation is unchanged: it applies the
  // in-force document with this page's accounts section.
  const from = cfg.effective?.document ?? cfg.active.document
  const base = cfg.draft?.document ?? from
  const start: AccountsSectionDoc = from.accounts ?? { accounts: [] }
  // An absent homeWeight is the default weight, 100 (homeWeightOf).
  const liveSection = sectionOf(start.homeWeight, start.accounts)
  const savedFrom = (s: ConfigState): AccountsSectionDoc => {
    const sec = (s.draft?.document ?? s.effective?.document ?? s.active.document).accounts ?? { accounts: [] }
    return sectionOf(sec.homeWeight, sec.accounts)
  }
  const saved = savedFrom(cfg)
  const [homeWeight, setHomeWeight] = useState<number>(saved.homeWeight ?? 100)
  const [list, setList] = useState<BedrockAccountDoc[]>(() => structuredClone(saved.accounts))
  const [editing, setEditing] = useState<{ index: number | undefined; draft: BedrockAccountDoc } | undefined>()
  const [keyFor, setKeyFor] = useState<BedrockAccountDoc | undefined>()
  const [activating, setActivating] = useState(false)
  const validate = useValidateConfig()
  const saveDraft = useSaveDraft()
  const discard = useDiscardDraft()
  const reset = (s: AccountsSectionDoc) => { setList(structuredClone(s.accounts)); setHomeWeight(s.homeWeight ?? 100) }
  useEffect(() => { reset(savedFrom(cfg)) }, [cfg.active.version])
  useEffect(() => { validate.reset() }, [list, homeWeight])
  const section = sectionOf(homeWeight, list)
  const pending = changeCount(liveSection, section, cfg.draft?.externalIdChanges)
  const dirty = pending > 0
  const next: ConfigDocument = dirty ? { ...from, accounts: section } : from
  // Not in the saved draft yet (a draft save failed or is under way; ExternalIds compared masked, as the server answers).
  const unsaved = !same(maskExternalIds({ accounts: section }).accounts, maskExternalIds({ accounts: saved }).accounts)
  const others = cfg.draft ? otherSections(cfg.draft.document, from) : []
  useEffect(() => {
    if (!unsaved) return
    const warn = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = '' }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [unsaved])
  // Saves run one after another, so a later edit is never overwritten by an earlier save that answers last.
  const queue = useRef<Promise<unknown>>(Promise.resolve())
  const persist = (sec: AccountsSectionDoc, done?: () => void) => {
    // Back to the accounts in force: the draft keeps the section exactly as the in-force document has it (absent stays absent).
    const { accounts: _drop, ...rest } = base
    const back = same(sec, liveSection)
    const document: ConfigDocument = back ? (from.accounts ? { ...rest, accounts: from.accounts } : rest) : { ...base, accounts: sec }
    const baseVersion = cfg.draft?.baseVersion ?? cfg.active.version
    // Nothing left to keep (every edit undone, no other section or ExternalId in the draft): no draft rather than one equal to what is in force.
    const empty = back && others.length === 0 && !cfg.draft?.externalIdChanges?.length
    const write = () => (empty ? (cfg.draft ? discard.mutateAsync() : Promise.resolve(undefined)) : saveDraft.mutateAsync({ document, baseVersion }))
    queue.current = queue.current.then(() => write()
      .then(() => done?.(), (e: unknown) => flash.push({ type: 'error', content: t('accounts.draft.failed', { message: errorText(e) }) })))
  }
  const live = (code: string) => view.accounts.some((x) => x.code === code && x.auth === 'apiKey')
  const issues = validate.data && !validate.data.ok ? validate.data.issues : []
  const sectionIssues = issues.filter((x) => x.path.startsWith('/accounts') && !/^\/accounts\/accounts\/\d+(\/|$)/.test(x.path))
  const regions = [view.home.region, ...view.boundary.regions]
  const models = cfg.catalog.models.filter((m) => !m.provider).map((m) => m.modelId)
  const keyModels = cfg.catalog.models.filter(apiKeyModel).map((m) => m.modelId)
  return (
    <ContentLayout header={<Header variant="h1" description={t('accounts.description')} actions={
      <SpaceBetween direction="horizontal" size="xs">
        <Button iconName="add-plus" onClick={() => setEditing({ index: undefined, draft: newAccount(view.home.region) })}>{t('accounts.add')}</Button>
        {cfg.draft && <Button loading={discard.isPending} onClick={() => discard.mutate(undefined, { onSuccess: (st) => reset(savedFrom(st)),
          onError: (e) => flash.push({ type: 'error', content: errorText(e) }) })}>{t('config.discardDraft')}</Button>}
        {unsaved && <Button loading={saveDraft.isPending} onClick={() => persist(section)}>{t('config.saveDraft')}</Button>}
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
            ...(view.apiKeys ? [{ label: t('accounts.boundary.keyAccounts'), value: <span data-testid="accounts-key-accounts">{t(view.boundary.apiKeyAccounts === 'any' ? 'accounts.boundary.keyAccounts.any' : 'accounts.boundary.keyAccounts.boundary')}</span> }] : []),
          ]} />
        </Container>
        {(pending > 0 || others.length > 0) && (
          <Alert type="info" data-testid="accounts-unsaved">
            {pending > 0 && <div>{t('accounts.pending', { count: pending })}</div>}
            {others.length > 0 && <div data-testid="accounts-draft-others">{t('accounts.draft.others', { sections: others.join(', ') })}</div>}
          </Alert>
        )}
        {sectionIssues.length > 0 && <Alert type="error">{sectionIssues.map((x, k) => <div key={k}><Mono>{t('config.error.path', { path: x.path, message: x.message })}</Mono></div>)}</Alert>}
        <Container header={<Header variant="h2" description={t('accounts.home.description')}>{t('accounts.home.title')}</Header>} data-testid="accounts-home">
          <ColumnLayout columns={3}>
            <FormField label={t('accounts.col.account')}><Mono>{view.home.accountId || '—'}</Mono></FormField>
            <FormField label={t('accounts.col.region')}><Mono>{view.home.region}</Mono></FormField>
            <FormField label={t('accounts.col.weight')} description={t('accounts.home.weight')}>
              <Input type="number" value={String(homeWeight)} ariaLabel={t('accounts.home.weightLabel')} onChange={(e) => { const n = Number(e.detail.value); if (Number.isInteger(n) && n >= 0 && n <= 1000) setHomeWeight(n) }}
                onBlur={() => { if (unsaved) persist(section) }} />
            </FormField>
          </ColumnLayout>
        </Container>
        <Table data-testid="accounts-table" items={list} trackBy="code" header={<Header variant="h2" counter={`(${list.length})`}>{t('accounts.list')}</Header>}
          empty={<Box textAlign="center" color="inherit">{t('accounts.none')}</Box>}
          columnDefinitions={[
            { id: 'code', header: t('accounts.col.code'), isRowHeader: true, cell: (a) => <Mono>{a.code}</Mono> },
            { id: 'account', header: t('accounts.col.account'), cell: (a) => (anyOnly(view.boundary, a)
              ? <SpaceBetween size="xxs"><Mono>{a.accountId}</Mono><Box variant="small" color="text-status-info" data-testid="account-any-only">{t('accounts.anyOnly')}</Box></SpaceBetween>
              : <Mono>{a.accountId}</Mono>) },
            { id: 'region', header: t('accounts.col.region'), cell: (a) => a.region },
            { id: 'auth', header: t('accounts.col.auth'), cell: (a) => (a.auth === 'apiKey' ? <KeyCell code={a.code} live={live(a.code)} apiKeys={view.apiKeys} /> : t('accounts.auth.role')) },
            { id: 'role', header: t('accounts.col.role'), cell: (a) => (a.auth === 'apiKey' ? '—' : a.roleArn ? <Mono>{roleName(a.roleArn)}</Mono> : t('accounts.role.taskRole')) },
            { id: 'enabled', header: t('accounts.col.enabled'), cell: (a) => (a.enabled ? t('common.yes') : t('common.no')) },
            { id: 'weight', header: t('accounts.col.weight'), cell: (a) => a.weight },
            { id: 'models', header: t('accounts.col.models'), cell: (a) => a.models.length },
            { id: 'issues', header: '', cell: (a) => { const n = underAccount(issues, list.indexOf(a)).length; return n ? <Box color="text-status-error">{t('accounts.issues', { count: n })}</Box> : null } },
            { id: 'actions', header: t('models.col.actions'), cell: (a) => (
              <SpaceBetween direction="horizontal" size="xs">
                <Button variant="inline-link" onClick={() => setEditing({ index: list.indexOf(a), draft: structuredClone(a) })}>{t('common.edit')}</Button>
                {a.auth === 'apiKey' && <Button variant="inline-link" onClick={() => setKeyFor(a)}>{t('accounts.key')}</Button>}
                <Button variant="inline-link" onClick={() => { const rest = list.filter((x) => x !== a); setList(rest); persist(sectionOf(homeWeight, rest)) }}>{t('accounts.remove')}</Button>
              </SpaceBetween>
            ) },
          ]} />
      </SpaceBetween>
      {editing && (
        <AccountModal initial={editing.draft} isNew={editing.index === undefined} homeAccountId={view.home.accountId} boundary={view.boundary} regions={regions} models={models} keyModels={keyModels} apiKeys={view.apiKeys}
          taken={list.filter((_, k) => k !== editing.index).map((x) => x.code)} liveKeyCodes={view.accounts.filter((x) => x.auth === 'apiKey').map((x) => x.code)} issues={editing.index === undefined ? [] : underAccount(issues, editing.index)}
          onClose={() => setEditing(undefined)}
          onSave={(a, keyStored) => {
            const nextList = editing.index === undefined ? [...list, a] : list.map((x, k) => (k === editing.index ? a : x))
            setList(nextList); setEditing(undefined)
            // A stored key of an Account not in force: the key is kept, but nothing serves through it before Activate.
            persist(sectionOf(homeWeight, nextList), () => flash.push({ type: 'success', content: keyStored && !live(a.code)
              ? t('accounts.key.storedPending', { code: a.code }) : t('accounts.draft.saved', { code: a.code }) }))
          }} />
      )}
      {keyFor && <KeyModal account={keyFor} live={live(keyFor.code)} apiKeys={view.apiKeys} onClose={() => setKeyFor(undefined)} />}
      {activating && (
        <ActivateModal prev={cfg.active.document} next={next} result={validate.data} validating={validate.isPending} validateError={validate.error} baseVersion={cfg.active.version}
          onClose={() => setActivating(false)} onConflict={() => setActivating(false)} />
      )}
    </ContentLayout>
  )
}

function AccountModal({ initial, isNew, homeAccountId, boundary, regions, models, keyModels, apiKeys, taken, liveKeyCodes, issues, onSave, onClose }: {
  initial: BedrockAccountDoc; isNew: boolean; homeAccountId: string; boundary: AccountBoundaryView; regions: string[]; models: string[]; keyModels: string[]; apiKeys: boolean; taken: string[]
  /** Codes of API key Accounts in force: a new Account must not reuse one, since saving it overwrites that key at once. */
  liveKeyCodes: string[]
  /** `keyStored`: the form stored the Account's key before handing it over. */
  issues: ValidationIssue[]; onSave: (a: BedrockAccountDoc, keyStored: boolean) => void; onClose: () => void
}) {
  const { t } = useI18n()
  const time = useTime()
  const [a, setA] = useState<BedrockAccountDoc>(initial)
  const set = (fn: (d: BedrockAccountDoc) => void) => setA((cur) => { const d = structuredClone(cur); fn(d); return d })
  const home = a.accountId === homeAccountId
  const keyAuth = a.auth === 'apiKey'
  const [dropped, setDropped] = useState(0)
  // ADR 0009: the key, read (never stored) to fill in the account id; stored when the form is saved.
  const [key, setKey] = useState('')
  const [expires, setExpires] = useState('')
  const [info, setInfo] = useState<AccountKeyInfo | undefined>()
  const [infoError, setInfoError] = useState<string | undefined>()
  const [saveError, setSaveError] = useState<string | undefined>()
  const readKey = useAccountKeyInfo()
  const putKey = usePutAccountKey()
  // The account id as it was before any key: an existing API key Account keeps it, and a key of another one is refused.
  const before = isNew ? '' : initial.accountId
  useEffect(() => {
    setInfo(undefined); setInfoError(undefined); setSaveError(undefined)
    if (!keyAuth || !KEY_PREFIX_RE.test(key)) return
    let live = true
    const timer = setTimeout(() => readKey.mutate({ key }, {
      onSuccess: (r) => {
        if (!live) return
        setInfo(r)
        set((d) => {
          if (r.accountId !== undefined && !(before && before !== r.accountId)) d.accountId = r.accountId
          else if (r.accountId === undefined && !before) d.accountId = ''
          // A new Account takes a short-term key's Region; an existing one keeps its own (review S1: a key for another
          // Region would rebind its secret there, and the live Account would stop serving).
          if (r.region && regions.includes(r.region) && !before) d.region = r.region
        })
      },
      onError: (e) => { if (live) setInfoError(e instanceof ApiError ? e.message : '') },
    }), 400)
    return () => { live = false; clearTimeout(timer) }
  }, [key, keyAuth])
  const fieldError = (f: string) => { const hits = issues.filter((x) => x.path.split('/')[4] === f); return hits.length ? hits.map((x) => x.message).join('; ') : undefined }
  const codeError = !CODE_RE.test(a.code) || a.code === 'home' ? t('accounts.form.code.invalid') : taken.includes(a.code) ? t('accounts.form.code.taken')
    : isNew && keyAuth && liveKeyCodes.includes(a.code) ? t('accounts.form.code.live') : undefined
  // An API key Account's account id: from the key (read-only); typed only when the key names none, and only for a new
  // Account (an existing one keeps its account: a key that names none is stored for it).
  const unnamed = keyAuth && info?.accountSource === 'none'
  const manual = unnamed && !before
  const keyAccount = info?.accountId
  const otherAccount = keyAuth && keyAccount !== undefined && before !== '' && keyAccount !== before
  const outside = keyAuth && ACCOUNT_RE.test(a.accountId) && a.accountId !== homeAccountId && boundary.apiKeyAccounts !== 'any'
    && boundary.orgIds.length === 0 && !boundary.accountIds.includes(a.accountId)
  const regionOutside = keyAuth && info?.region !== undefined && !regions.includes(info.region)
  const otherRegion = keyAuth && before !== '' && info?.region !== undefined && info.region !== initial.region
  const expired = keyAuth && info?.expiresAt !== undefined && Date.parse(info.expiresAt) <= Date.now()
  const keyProblem = otherAccount ? t('accounts.form.apiKey.otherAccount', { accountId: keyAccount ?? '', current: before })
    : home ? t('accounts.form.apiKey.home') : outside ? t('accounts.form.apiKey.outside', { accountId: a.accountId })
    : regionOutside ? t('accounts.form.apiKey.regionOutside', { region: info?.region ?? '' })
    : otherRegion ? t('accounts.form.apiKey.otherRegion', { region: info?.region ?? '', current: initial.region }) : expired ? t('accounts.form.apiKey.expired', { at: time(info?.expiresAt ?? '') }) : undefined
  // A new API key Account needs its key (it names the account), and so does a role Account switched to a key (review
  // N1); an existing API key Account may keep the stored key.
  const keyReady = key === '' ? !isNew && initial.auth === 'apiKey' : info !== undefined && !readKey.isPending
  const ok = !codeError && ACCOUNT_RE.test(a.accountId) && (keyAuth ? keyReady && !keyProblem : home || (!!a.roleArn && !!a.externalId))
  // An Account in the Home AWS account is signed by the task role, an API key Account by its key: no role, no ExternalId.
  const tidy = (x: BedrockAccountDoc): BedrockAccountDoc => {
    const out = structuredClone(x)
    if (out.accountId === homeAccountId || out.auth === 'apiKey') { delete out.roleArn; delete out.externalId }
    if (out.auth !== 'apiKey') delete out.auth // absent = role: documents stay as they were
    return out
  }
  const save = () => {
    if (!keyAuth || key === '') { onSave(tidy(a), false); return }
    setSaveError(undefined)
    putKey.mutate({ code: a.code, key, region: a.region, ...(unnamed ? { accountId: a.accountId } : {}),
      ...(info?.kind === 'long-term' && expires ? { expiresAt: `${expires}T00:00:00.000Z` } : {}) }, {
      // The account the key was stored for is the Account's (it equals the one shown).
      onSuccess: (r) => onSave(tidy({ ...a, accountId: r.accountId ?? a.accountId }), true),
      onError: (e) => setSaveError(t('accounts.key.failed', { message: e instanceof ApiError ? e.message : '' })),
    })
  }
  const choices = keyAuth ? keyModels : models
  const accountHelp = !keyAuth || (unnamed && before) ? undefined : manual ? t('accounts.form.account.typeIt') : a.accountId ? t('accounts.form.account.fromKey') : t('accounts.form.account.waiting')
  return (
    // While the key is being stored the form stays open (review N2): closing it would drop the draft change.
    <Modal visible size="large" onDismiss={() => { if (!putKey.isPending) onClose() }} header={isNew ? t('accounts.form.title.new') : t('accounts.form.title.edit', { code: initial.code })}
      footer={<Box float="right"><SpaceBetween direction="horizontal" size="xs">
        <Button variant="link" disabled={putKey.isPending} onClick={onClose}>{t('common.cancel')}</Button>
        <Button variant="primary" disabled={!ok} loading={putKey.isPending} onClick={save}>{t('accounts.form.save')}</Button>
      </SpaceBetween></Box>}>
      <ColumnLayout columns={2}>
        <FormField label={t('accounts.col.code')} description={t('accounts.form.code.help')} errorText={(isNew ? codeError : undefined) ?? fieldError('code')}>
          <Input value={a.code} disabled={!isNew} onChange={(e) => set((d) => { d.code = e.detail.value.trim() })} />
        </FormField>
        <FormField label={t('accounts.col.account')} description={accountHelp} errorText={fieldError('accountId')}>
          <Input value={a.accountId} inputMode="numeric" readOnly={keyAuth && !manual} data-testid="account-id"
            onChange={(e) => set((d) => { d.accountId = e.detail.value.trim() })} />
        </FormField>
        <FormField label={t('accounts.col.region')} errorText={fieldError('region')} data-testid="account-region">
          <Select selectedOption={opt(a.region)} options={regions.map((r) => opt(r))} disabled={keyAuth && (info?.region !== undefined || (before !== '' && initial.auth === 'apiKey'))}
            onChange={(e) => set((d) => { d.region = e.detail.selectedOption.value as string })} />
        </FormField>
        <FormField label={t('accounts.col.weight')} errorText={fieldError('weight')}>
          <Input type="number" value={String(a.weight)} onChange={(e) => { const n = Number(e.detail.value); if (Number.isInteger(n) && n >= 0 && n <= 1000) set((d) => { d.weight = n }) }} />
        </FormField>
        {(apiKeys || keyAuth) && (
          <FormField data-testid="account-auth" label={t('accounts.form.auth')} description={t('accounts.form.auth.help')} errorText={fieldError('auth')}>
            <Select selectedOption={opt(keyAuth ? 'apiKey' : 'role', t(keyAuth ? 'accounts.auth.apiKey' : 'accounts.auth.role'))}
              options={[opt('role', t('accounts.auth.role')), opt('apiKey', t('accounts.auth.apiKey'))]}
              onChange={(e) => {
                const toKey = e.detail.selectedOption.value === 'apiKey'
                setDropped(toKey ? a.models.filter((m) => !keyModels.includes(m)).length : 0)
                set((d) => { if (toKey) { d.auth = 'apiKey'; d.models = d.models.filter((m) => keyModels.includes(m)) } else delete d.auth })
              }} />
          </FormField>
        )}
        {keyAuth && (
          <FormField data-testid="account-form-key" label={t('accounts.form.apiKey.key')} description={isNew ? t('accounts.form.apiKey.key.help') : t('accounts.form.apiKey.key.keep')}
            errorText={infoError !== undefined ? t('accounts.form.apiKey.readFailed', { message: infoError }) : key !== '' && !KEY_PREFIX_RE.test(key) ? t('accounts.form.apiKey.format')
              : keyProblem ?? ((isNew || initial.auth !== 'apiKey') && key === '' && ACCOUNT_RE.test(a.accountId) ? t('accounts.form.apiKey.needKey') : undefined)}
            constraintText={readKey.isPending ? t('accounts.form.apiKey.reading') : undefined}>
            <Input type="password" value={key} autoComplete={false} spellcheck={false} ariaLabel={t('accounts.form.apiKey.key')} onChange={(e) => setKey(e.detail.value.trim())} />
          </FormField>
        )}
        {keyAuth && info?.kind === 'long-term' && (
          <FormField label={t('accounts.key.expires')} description={t('accounts.key.expires.help')}>
            <DatePicker value={expires} placeholder="YYYY/MM/DD" onChange={(e) => setExpires(e.detail.value)} />
          </FormField>
        )}
        {keyAuth && <Box color="text-body-secondary">{t('accounts.form.apiKey.note')}</Box>}
        {keyAuth && dropped > 0 && <Alert type="warning" data-testid="account-models-dropped">{t('accounts.form.apiKey.dropped', { count: dropped })}</Alert>}
        {saveError && <Alert type="error" data-testid="account-key-save-error">{saveError}</Alert>}
        {!home && !keyAuth && (
          <FormField label={t('accounts.form.roleArn')} description={t('accounts.form.roleArn.help')} errorText={fieldError('roleArn')}>
            <Input value={a.roleArn ?? ''} onChange={(e) => set((d) => { d.roleArn = e.detail.value.trim() })} />
          </FormField>
        )}
        {!home && !keyAuth && (
          <FormField label={t('accounts.form.externalId')} description={t('accounts.form.externalId.help')} errorText={fieldError('externalId')}>
            <Input value={a.externalId ?? ''} autoComplete={false} spellcheck={false} onChange={(e) => set((d) => { d.externalId = e.detail.value.trim() })} />
          </FormField>
        )}
        {home && !keyAuth && <Box color="text-body-secondary">{t('accounts.form.home')}</Box>}
        <FormField label={t('accounts.col.enabled')}>
          <Toggle checked={a.enabled} onChange={(e) => set((d) => { d.enabled = e.detail.checked })}>{a.enabled ? t('common.yes') : t('common.no')}</Toggle>
        </FormField>
      </ColumnLayout>
      <FormField label={t('accounts.col.models')} description={t('accounts.form.models.help')} errorText={fieldError('models')}>
        <Multiselect selectedOptions={a.models.map((m) => opt(m))} options={choices.map((m) => opt(m))} filteringType="auto"
          onChange={(e) => set((d) => { d.models = e.detail.selectedOptions.map((o) => o.value as string) })} />
      </FormField>
    </Modal>
  )
}

/**
 * The auth cell of an API key Account: "API key", marked temporary for a short-term key, with its last 4 characters;
 * for an Account not in force yet, that its stored key is used only after Activate.
 */
function KeyCell({ code, live, apiKeys }: { code: string; live: boolean; apiKeys: boolean }) {
  const { t } = useI18n()
  const s = useAccountKey(code, apiKeys).data
  const label = s?.kind === 'short-term' ? t('accounts.auth.temporary') : t('accounts.auth.apiKey')
  if (!s) return <>{label}</>
  if (!s.set) return <StatusIndicator type="warning">{label}</StatusIndicator>
  const cell = <StatusIndicator type={s.kind === 'short-term' ? 'pending' : 'success'}>{label} <Mono>{`…${s.last4 ?? ''}`}</Mono></StatusIndicator>
  return live ? cell : <SpaceBetween size="xxs">{cell}<Box variant="small" color="text-status-info" data-testid="account-key-pending">{t('accounts.key.pendingNote')}</Box></SpaceBetween>
}

/**
 * An API key Account's key (ADR 0008), write-only: a password input never prefilled, an optional expiry date for a
 * long-term key, the stored status (set, last 4, save time, kind, expiry) and removal. The key is checked against the
 * account id and Region of `account` as the table shows them (they may not be activated yet).
 */
function KeyModal({ account, live, apiKeys, onClose }: { account: BedrockAccountDoc; live: boolean; apiKeys: boolean; onClose: () => void }) {
  const { t } = useI18n()
  const time = useTime()
  const flash = useFlash()
  const status = useAccountKey(account.code, apiKeys)
  const put = usePutAccountKey()
  const del = useDeleteAccountKey()
  const [value, setValue] = useState('')
  const [expires, setExpires] = useState('')
  const [confirm, setConfirm] = useState(false)
  const failed = (e: unknown) => flash.push({ type: 'error', content: e instanceof ApiError && e.code === 'account-keys-unavailable' ? t('accounts.key.unavailable')
    : t('accounts.key.failed', { message: e instanceof ApiError ? e.message : '' }) })
  const longTerm = value.startsWith('ABSK')
  const s = status.data
  const save = () => put.mutate({ code: account.code, key: value, accountId: account.accountId, region: account.region,
    ...(longTerm && expires ? { expiresAt: `${expires}T00:00:00.000Z` } : {}) }, {
    onSuccess: () => { setValue(''); setExpires(''); flash.push({ type: 'success', content: t(live ? 'accounts.key.saved' : 'accounts.key.storedPending', { code: account.code }) }) },
    onError: failed,
  })
  return (
    <Modal visible size="medium" onDismiss={onClose} header={t('accounts.key.title', { code: account.code })} data-testid="account-key-modal"
      footer={<Box float="right"><Button variant="link" onClick={onClose}>{t('common.close')}</Button></Box>}>
      {!apiKeys ? <Alert type="info">{t('accounts.key.unavailable')}</Alert> : (
        <SpaceBetween size="m">
          {s && (s.set
            ? <SpaceBetween size="xxs">
                <StatusIndicator type="success">{t('accounts.key.set', { last4: s.last4 ?? '????', at: s.updatedAt ? time(s.updatedAt) : '—' })}</StatusIndicator>
                {s.kind && <Box>{t(`accounts.key.kind.${s.kind}`)}{' · '}{s.expiresAt ? t('accounts.key.expiresAt', { at: time(s.expiresAt) }) : t('accounts.key.noExpiry')}</Box>}
                {(s.accountId !== undefined && s.accountId !== account.accountId) || (s.region !== undefined && s.region !== account.region)
                  ? <Alert type="warning">{t('accounts.key.mismatch', { accountId: s.accountId ?? '—', region: s.region ?? '—' })}</Alert> : null}
              </SpaceBetween>
            : <StatusIndicator type="warning">{t('accounts.key.notSet')}</StatusIndicator>)}
          <FormField label={t('accounts.key.input')} description={t('accounts.key.help')}>
            <Input type="password" value={value} autoComplete={false} spellcheck={false} ariaLabel={t('accounts.key.input')} onChange={(e) => setValue(e.detail.value.trim())} />
          </FormField>
          {longTerm && (
            <FormField label={t('accounts.key.expires')} description={t('accounts.key.expires.help')}>
              <DatePicker value={expires} placeholder="YYYY/MM/DD" onChange={(e) => setExpires(e.detail.value)} />
            </FormField>
          )}
          <SpaceBetween direction="horizontal" size="xs">
            <Button variant="primary" disabled={value.length === 0} loading={put.isPending} onClick={save}>{t('accounts.key.save')}</Button>
            {s?.set && <Button onClick={() => setConfirm(true)}>{t('accounts.key.remove')}</Button>}
          </SpaceBetween>
        </SpaceBetween>
      )}
      {confirm && (
        <Modal visible onDismiss={() => setConfirm(false)} header={t('accounts.key.confirm.title', { code: account.code })}
          footer={<Box float="right"><SpaceBetween direction="horizontal" size="xs">
            <Button variant="link" onClick={() => setConfirm(false)}>{t('common.cancel')}</Button>
            <Button variant="primary" loading={del.isPending} onClick={() => del.mutate({ code: account.code }, {
              onSuccess: () => { setConfirm(false); flash.push({ type: 'success', content: t('accounts.key.removed', { code: account.code }) }) },
              onError: (e) => { setConfirm(false); failed(e) },
            })}>{t('accounts.key.remove')}</Button>
          </SpaceBetween></Box>}>
          {t('accounts.key.confirm.body')}
        </Modal>
      )}
    </Modal>
  )
}
