// Bedrock accounts page (ADR 0006, 0007) in jsdom against the mock API: the read-only Account boundary, the Home
// account and its weight, adding an Account (the document gets an accounts section only after a change), and the
// router validator's issue for an Account outside the boundary.

import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { createTranslator, loadMessages, type Translate } from '../../i18n/messages.ts'
import { adminRequest, renderWithMock, startMock, type Mock, type SentRequest } from '../../test/mock-page.tsx'
import BedrockAccounts from './BedrockAccounts.tsx'

let mock: Mock
let anyMock: Mock | undefined
let slow: Mock | undefined
let draftMock: Mock | undefined
beforeAll(async () => { mock = await startMock() }, 60_000)
afterAll(() => { mock.child?.kill('SIGTERM') })
// Edits go to the mock's one server-side draft: each test starts without one.
afterEach(async () => { cleanup(); for (const m of [mock, anyMock, slow, draftMock]) if (m) expect((await adminRequest(m, 'DELETE', '/api/admin/config')).ok).toBe(true) })

const T = 8000
async function open(sent?: SentRequest[]): Promise<Translate> {
  const t = createTranslator('en', await loadMessages('en'))
  await renderWithMock(BedrockAccounts, { mock, ...(sent ? { sent } : {}) })
  await screen.findByTestId('accounts-boundary', {}, { timeout: T })
  return t
}

describe('Bedrock accounts page', () => {
  it('shows the boundary and the Home account; an Account outside the boundary gets the validator issue', async () => {
    const sent: SentRequest[] = []
    const t = await open(sent)
    expect(screen.getByTestId('accounts-boundary').textContent).toContain('llmar-bedrock-')
    expect(screen.getByTestId('accounts-boundary').textContent).toContain('us-east-1')
    expect(screen.getByTestId('accounts-home').textContent).toContain(t('accounts.home.title'))
    expect(screen.queryByTestId('accounts-unsaved')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: t('accounts.add') }))
    const dlg = await screen.findByRole('dialog', {}, { timeout: T })
    const field = (label: string) => within(dlg).getByLabelText(label) as HTMLInputElement
    fireEvent.change(field(t('accounts.col.code')), { target: { value: 'far' } })
    fireEvent.change(field(t('accounts.col.account')), { target: { value: '999999999999' } })
    fireEvent.change(field(t('accounts.form.roleArn')), { target: { value: 'arn:aws:iam::999999999999:role/llmar-bedrock-invoke' } })
    fireEvent.change(field(t('accounts.form.externalId')), { target: { value: 'ext-0001' } })
    fireEvent.click(within(dlg).getByRole('button', { name: t('accounts.form.save') }))
    expect(await screen.findByTestId('accounts-unsaved', {}, { timeout: T })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: t('config.validate') }))
    await waitFor(() => expect(screen.getByTestId('accounts-table').textContent).toContain(t('accounts.issues', { count: 1 })), { timeout: T })
    const body = sent.filter((r) => r.path === '/api/admin/config/validate').at(-1)?.body as { document: { accounts?: unknown } }
    expect(body.document.accounts).toEqual({ accounts: [{ code: 'far', accountId: '999999999999', region: 'ap-southeast-1', enabled: true, weight: 100, models: [],
      roleArn: 'arn:aws:iam::999999999999:role/llmar-bedrock-invoke', externalId: 'ext-0001' }] })
  })

  it('API key Accounts (ADR 0008, 0009): no role fields; the key, pasted in the form, fills the account id and is stored write-only', async () => {
    const sent: SentRequest[] = []
    const t = await open(sent)
    fireEvent.click(screen.getByRole('button', { name: t('accounts.add') }))
    const dlg = await screen.findByRole('dialog', {}, { timeout: T })
    const field = (label: string) => within(dlg).getByLabelText(label) as HTMLInputElement
    fireEvent.change(field(t('accounts.col.code')), { target: { value: 'bkey' } })
    await chooseKeyAuth(dlg)
    await waitFor(() => expect(within(dlg).queryByLabelText(t('accounts.form.roleArn'))).toBeNull(), { timeout: T })
    expect(within(dlg).queryByLabelText(t('accounts.form.externalId'))).toBeNull()
    // The account id is read-only and waits for the key; Save stays off without one. A new Account's Region is free.
    expect(accountInput(dlg).readOnly).toBe(true)
    const { default: wrapNew } = await import('@cloudscape-design/components/test-utils/dom')
    expect(wrapNew(within(dlg).getByTestId('account-region')).findSelect()!.isDisabled()).toBe(false)
    expect(saveButton(dlg).disabled).toBe(true)
    const key = longKey('222222222222', 'FAKE-UI-SECRET')
    fireEvent.change(keyInput(dlg), { target: { value: key } })
    await waitFor(() => expect(accountInput(dlg).value).toBe('222222222222'), { timeout: T })
    expect(accountInput(dlg).readOnly).toBe(true)
    expect(dlg.textContent).toContain(t('accounts.form.account.fromKey'))
    await waitFor(() => expect(saveButton(dlg).disabled).toBe(false), { timeout: T })
    fireEvent.click(saveButton(dlg))
    await screen.findByTestId('accounts-unsaved', {}, { timeout: T })
    expect(screen.queryByTestId('account-any-only')).toBeNull() // boundary mode: nothing depends on `any`
    const put = sent.find((r) => r.path === '/api/admin/accounts/bkey/key' && r.method === 'PUT')
    expect(put?.body).toEqual({ key, region: 'ap-southeast-1' })
    expect(sent.filter((r) => r.path === '/api/admin/accounts/key-info').map((r) => r.body)).toEqual([{ key }])
    fireEvent.click(screen.getByRole('button', { name: t('config.validate') }))
    await waitFor(() => expect(sent.some((r) => r.path === '/api/admin/config/validate')).toBe(true), { timeout: T })
    const body = sent.filter((r) => r.path === '/api/admin/config/validate').at(-1)?.body as { document: { accounts?: { accounts: unknown[] } } }
    expect(body.document.accounts?.accounts).toEqual([{ code: 'bkey', accountId: '222222222222', region: 'ap-southeast-1', auth: 'apiKey', enabled: true, weight: 100, models: [] }])
    // Rotation from the table's Key action: checked against the row's account; never shown again.
    fireEvent.click(screen.getByRole('button', { name: t('accounts.key') }))
    const kd = await screen.findByTestId('account-key-modal', {}, { timeout: T })
    await waitFor(() => expect(kd.textContent).toContain(`${t('accounts.key.kind.long-term')} · ${t('accounts.key.noExpiry')}`), { timeout: T })
    expect(kd.textContent).toContain(key.slice(-4))
    expect(kd.textContent).not.toContain('FAKE-UI')
    const other = longKey('333333333333', 'FAKE-UI-OTHER')
    fireEvent.change(within(kd).getByLabelText(t('accounts.key.input')), { target: { value: other } })
    fireEvent.click(within(kd).getByRole('button', { name: t('accounts.key.save') }))
    await waitFor(() => expect(sent.some((r) => r.method === 'PUT' && (r.body as { key?: string })?.key === other)).toBe(true), { timeout: T })
    const rotate = sent.filter((r) => r.path === '/api/admin/accounts/bkey/key' && r.method === 'PUT').at(-1)
    expect(rotate?.body).toEqual({ key: other, accountId: '222222222222', region: 'ap-southeast-1' })
    await waitFor(() => expect(kd.textContent).toContain(key.slice(-4)), { timeout: T }) // the refused key changed nothing
    fireEvent.click(within(kd).getByRole('button', { name: t('common.close') }))
    // Editing it with a key that names no account: the account id stays read-only and the key is stored for it.
    fireEvent.click(within(screen.getByTestId('accounts-table')).getByRole('button', { name: t('common.edit') }))
    const ed = await screen.findByRole('dialog', {}, { timeout: T })
    const plain = `ABSK${btoa('an-alias-without-account:FAKE-UI-EDIT')}`
    fireEvent.change(keyInput(ed), { target: { value: plain } })
    await waitFor(() => expect(sent.filter((r) => r.path === '/api/admin/accounts/key-info').length).toBe(2), { timeout: T })
    await waitFor(() => expect(saveButton(ed).disabled).toBe(false), { timeout: T })
    expect(accountInput(ed).readOnly).toBe(true)
    expect(accountInput(ed).value).toBe('222222222222')
    fireEvent.click(saveButton(ed))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull(), { timeout: T })
    expect(sent.filter((r) => r.path === '/api/admin/accounts/bkey/key' && r.method === 'PUT').at(-1)?.body).toEqual({ key: plain, region: 'ap-southeast-1', accountId: '222222222222' })
    // Review S1: a short-term key made in another Region is a key problem for an existing Account; its Region stays.
    fireEvent.click(within(screen.getByTestId('accounts-table')).getByRole('button', { name: t('common.edit') }))
    const ed2 = await screen.findByRole('dialog', {}, { timeout: T })
    const puts = sent.filter((r) => r.method === 'PUT').length
    // Review R2: an existing API key Account's Region cannot be changed in the form, key or no key.
    const { default: wrap } = await import('@cloudscape-design/components/test-utils/dom')
    expect(wrap(within(ed2).getByTestId('account-region')).findSelect()!.isDisabled()).toBe(true)
    fireEvent.change(keyInput(ed2), { target: { value: shortKey('us-east-1', 'ASIAMOCK222222222222') } })
    await waitFor(() => expect(ed2.textContent).toContain(t('accounts.form.apiKey.otherRegion', { region: 'us-east-1', current: 'ap-southeast-1' })), { timeout: T })
    expect(saveButton(ed2).disabled).toBe(true)
    expect(ed2.textContent).toContain('ap-southeast-1')
    fireEvent.click(within(ed2).getByRole('button', { name: t('common.cancel') }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull(), { timeout: T })
    expect(sent.filter((r) => r.method === 'PUT')).toHaveLength(puts)
  })

  it('the rest first, then a short-term key: its account and Region fill in; a key without an account opens the id for typing', async () => {
    const sent: SentRequest[] = []
    const t = await open(sent)
    fireEvent.click(screen.getByRole('button', { name: t('accounts.add') }))
    const dlg = await screen.findByRole('dialog', {}, { timeout: T })
    const field = (label: string) => within(dlg).getByLabelText(label) as HTMLInputElement
    fireEvent.change(field(t('accounts.col.code')), { target: { value: 'skey' } })
    await chooseKeyAuth(dlg)
    fireEvent.change(keyInput(dlg), { target: { value: shortKey('us-east-1', 'ASIAMOCK222222222222') } })
    await waitFor(() => expect(accountInput(dlg).value).toBe('222222222222'), { timeout: T })
    await waitFor(() => expect(dlg.textContent).toContain('us-east-1'), { timeout: T })
    await waitFor(() => expect(saveButton(dlg).disabled).toBe(false), { timeout: T })
    // A long-term key whose name shows no account: the id opens for typing, and the PUT carries it.
    const plain = `ABSK${btoa('an-alias-without-account:FAKE-UI-PLAIN')}`
    fireEvent.change(keyInput(dlg), { target: { value: plain } })
    await waitFor(() => expect(accountInput(dlg).readOnly).toBe(false), { timeout: T })
    expect(dlg.textContent).toContain(t('accounts.form.account.typeIt'))
    expect(accountInput(dlg).value).toBe('')
    fireEvent.change(accountInput(dlg), { target: { value: '222222222222' } })
    await waitFor(() => expect(saveButton(dlg).disabled).toBe(false), { timeout: T })
    fireEvent.click(saveButton(dlg))
    await screen.findByTestId('accounts-unsaved', {}, { timeout: T })
    const put = sent.filter((r) => r.path === '/api/admin/accounts/skey/key' && r.method === 'PUT').at(-1)
    expect(put?.body).toEqual({ key: plain, region: 'us-east-1', accountId: '222222222222' })
  })

  it('a role Account switched to API key auth needs a key before it can be saved (review N1)', async () => {
    const t = await open()
    fireEvent.click(screen.getByRole('button', { name: t('accounts.add') }))
    let dlg = await screen.findByRole('dialog', {}, { timeout: T })
    const field = (label: string) => within(dlg).getByLabelText(label) as HTMLInputElement
    fireEvent.change(field(t('accounts.col.code')), { target: { value: 'rk' } })
    fireEvent.change(accountInput(dlg), { target: { value: '222222222222' } })
    fireEvent.change(field(t('accounts.form.roleArn')), { target: { value: 'arn:aws:iam::222222222222:role/llmar-bedrock-invoke' } })
    fireEvent.change(field(t('accounts.form.externalId')), { target: { value: 'ext-0001' } })
    fireEvent.click(saveButton(dlg))
    await screen.findByTestId('accounts-unsaved', {}, { timeout: T })
    fireEvent.click(within(screen.getByTestId('accounts-table')).getByRole('button', { name: t('common.edit') }))
    dlg = await screen.findByRole('dialog', {}, { timeout: T })
    expect(saveButton(dlg).disabled).toBe(false)
    await chooseKeyAuth(dlg)
    await waitFor(() => expect(dlg.textContent).toContain(t('accounts.form.apiKey.needKey')), { timeout: T })
    expect(saveButton(dlg).disabled).toBe(true)
    fireEvent.change(keyInput(dlg), { target: { value: longKey('222222222222', 'FAKE-UI-SWITCH') } })
    await waitFor(() => expect(saveButton(dlg).disabled).toBe(false), { timeout: T })
  })

  it('boundary mode: a key of the Home account or of an account outside the boundary is refused in the form', async () => {
    const t = await open()
    fireEvent.click(screen.getByRole('button', { name: t('accounts.add') }))
    const dlg = await screen.findByRole('dialog', {}, { timeout: T })
    const field = (label: string) => within(dlg).getByLabelText(label) as HTMLInputElement
    fireEvent.change(field(t('accounts.col.code')), { target: { value: 'kx' } })
    await chooseKeyAuth(dlg)
    expect(screen.getByTestId('accounts-key-accounts').textContent).toBe(t('accounts.boundary.keyAccounts.boundary'))
    fireEvent.change(keyInput(dlg), { target: { value: longKey('000000000000', 'FAKE-UI-HOME') } })
    await waitFor(() => expect(dlg.textContent).toContain(t('accounts.form.apiKey.home')), { timeout: T })
    expect(saveButton(dlg).disabled).toBe(true)
    fireEvent.change(keyInput(dlg), { target: { value: longKey('999999999999', 'FAKE-UI-OUT') } })
    await waitFor(() => expect(dlg.textContent).toContain(t('accounts.form.apiKey.outside', { accountId: '999999999999' })), { timeout: T })
    expect(saveButton(dlg).disabled).toBe(true)
  })
})

describe('Bedrock accounts page, an API key Account in force (review fixes)', () => {
  it('a new Account cannot reuse the code of an API key Account in force; editing one keeps its account for a key that names none', async () => {
    const sent: SentRequest[] = []
    const t = await open(sent)
    // Activate an API key Account first (through the form, then Activate).
    fireEvent.click(screen.getByRole('button', { name: t('accounts.add') }))
    let dlg = await screen.findByRole('dialog', {}, { timeout: T })
    fireEvent.change(within(dlg).getByLabelText(t('accounts.col.code')), { target: { value: 'live' } })
    await chooseKeyAuth(dlg)
    fireEvent.change(keyInput(dlg), { target: { value: longKey('222222222222', 'FAKE-UI-LIVE') } })
    await waitFor(() => expect(saveButton(dlg).disabled).toBe(false), { timeout: T })
    fireEvent.click(saveButton(dlg))
    await screen.findByTestId('accounts-unsaved', {}, { timeout: T })
    fireEvent.click(screen.getByRole('button', { name: t('config.activate') }))
    const comment = await screen.findByRole('textbox', { name: t('config.comment') }, { timeout: T })
    fireEvent.change(comment, { target: { value: 'add live' } })
    const modal = comment.closest('[role="dialog"]') as HTMLElement
    const go = within(modal).getAllByRole('button').find((b) => b.textContent === t('config.activate') || b.textContent === t('config.effects.confirm')) as HTMLButtonElement
    const confirm = within(modal).queryByRole('checkbox')
    if (confirm) fireEvent.click(confirm)
    await waitFor(() => expect(go.disabled).toBe(false), { timeout: T })
    fireEvent.click(go)
    await waitFor(() => expect(sent.some((r) => r.path === '/api/admin/config/activate')).toBe(true), { timeout: T })
    await waitFor(() => expect(screen.queryByTestId('accounts-unsaved')).toBeNull(), { timeout: T })
    // Remove it from the draft and add a new Account with the same code: refused before any key is written.
    fireEvent.click(within(screen.getByTestId('accounts-table')).getByRole('button', { name: t('accounts.remove') }))
    fireEvent.click(screen.getByRole('button', { name: t('accounts.add') }))
    dlg = await screen.findByRole('dialog', {}, { timeout: T })
    fireEvent.change(within(dlg).getByLabelText(t('accounts.col.code')), { target: { value: 'live' } })
    await chooseKeyAuth(dlg)
    await waitFor(() => expect(dlg.textContent).toContain(t('accounts.form.code.live')), { timeout: T })
    fireEvent.change(keyInput(dlg), { target: { value: longKey('222222222222', 'FAKE-UI-NEW') } })
    await waitFor(() => expect(accountInput(dlg).value).toBe('222222222222'), { timeout: T })
    expect(saveButton(dlg).disabled).toBe(true)
    fireEvent.click(within(dlg).getByRole('button', { name: t('common.cancel') }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull(), { timeout: T })
    expect(sent.filter((r) => r.path === '/api/admin/accounts/live/key' && r.method === 'PUT')).toHaveLength(1)
  })
})

describe('Bedrock accounts page, API key Accounts in any account (MOCK_API_KEY_ACCOUNTS=any, ADR 0009)', () => {
  beforeAll(async () => { anyMock = await startMock({ MOCK_API_KEY_ACCOUNTS: 'any' }) }, 60_000)
  afterAll(() => { anyMock?.child?.kill('SIGTERM'); anyMock = undefined })
  it('a key of an account outside the boundary is stored and validates; the Home account still is not', async () => {
    const sent: SentRequest[] = []
    const t = createTranslator('en', await loadMessages('en'))
    await renderWithMock(BedrockAccounts, { mock: anyMock!, sent })
    await screen.findByTestId('accounts-boundary', {}, { timeout: T })
    expect(screen.getByTestId('accounts-key-accounts').textContent).toBe(t('accounts.boundary.keyAccounts.any'))
    fireEvent.click(screen.getByRole('button', { name: t('accounts.add') }))
    const dlg = await screen.findByRole('dialog', {}, { timeout: T })
    const field = (label: string) => within(dlg).getByLabelText(label) as HTMLInputElement
    fireEvent.change(field(t('accounts.col.code')), { target: { value: 'kout' } })
    await chooseKeyAuth(dlg)
    fireEvent.change(keyInput(dlg), { target: { value: longKey('000000000000', 'FAKE-UI-HOME') } })
    await waitFor(() => expect(dlg.textContent).toContain(t('accounts.form.apiKey.home')), { timeout: T })
    expect(saveButton(dlg).disabled).toBe(true)
    const key = shortKey('us-east-1', 'ASIAMOCK999999999999')
    fireEvent.change(keyInput(dlg), { target: { value: key } })
    await waitFor(() => expect(accountInput(dlg).value).toBe('999999999999'), { timeout: T })
    await waitFor(() => expect(saveButton(dlg).disabled).toBe(false), { timeout: T })
    fireEvent.click(saveButton(dlg))
    await screen.findByTestId('accounts-unsaved', {}, { timeout: T })
    fireEvent.click(screen.getByRole('button', { name: t('config.validate') }))
    await waitFor(() => expect(sent.some((r) => r.path === '/api/admin/config/validate')).toBe(true), { timeout: T })
    await waitFor(() => expect(screen.getByTestId('accounts-table').textContent).toContain('999999999999'), { timeout: T })
    // Review S3: the table marks an API key Account that only mantleApiKeyAccounts=any allows.
    expect(screen.getByTestId('account-any-only').textContent).toBe(t('accounts.anyOnly'))
    expect(screen.getByTestId('accounts-table').textContent).not.toContain(t('accounts.issues', { count: 1 }))
  })
})

describe('Bedrock accounts page, a slow key save (MOCK_LATENCY_MS, review N2)', () => {
  beforeAll(async () => { slow = await startMock({ MOCK_LATENCY_MS: '1500' }) }, 60_000)
  afterAll(() => { slow?.child?.kill('SIGTERM'); slow = undefined })
  it('Cancel is disabled while the key is being stored, and the Account joins the draft when it is', async () => {
    const t = createTranslator('en', await loadMessages('en'))
    await renderWithMock(BedrockAccounts, { mock: slow! })
    await screen.findByTestId('accounts-boundary', {}, { timeout: T })
    fireEvent.click(screen.getByRole('button', { name: t('accounts.add') }))
    const dlg = await screen.findByRole('dialog', {}, { timeout: T })
    fireEvent.change(within(dlg).getByLabelText(t('accounts.col.code')), { target: { value: 'slow' } })
    await chooseKeyAuth(dlg)
    fireEvent.change(keyInput(dlg), { target: { value: longKey('222222222222', 'FAKE-UI-SLOW') } })
    await waitFor(() => expect(saveButton(dlg).disabled).toBe(false), { timeout: T })
    fireEvent.click(saveButton(dlg))
    const cancel = within(dlg).getByRole('button', { name: t('common.cancel') }) as HTMLButtonElement
    await waitFor(() => expect(cancel.disabled).toBe(true), { timeout: T })
    await screen.findByTestId('accounts-unsaved', {}, { timeout: T })
    expect(screen.getByTestId('accounts-table').textContent).toContain('slow')
  }, 30_000)
})

describe('Bedrock accounts page, the draft (a reload keeps unactivated Accounts)', () => {
  beforeAll(async () => { draftMock = await startMock() }, 60_000)
  afterAll(() => { draftMock?.child?.kill('SIGTERM'); draftMock = undefined })
  const show = async (sent?: SentRequest[]) => {
    await renderWithMock(BedrockAccounts, { mock: draftMock!, ...(sent ? { sent } : {}) })
    await screen.findByTestId('accounts-boundary', {}, { timeout: T })
  }
  const table = () => screen.getByTestId('accounts-table').textContent ?? ''
  async function addKeyAccount(t: Translate, code: string, secret: string) {
    fireEvent.click(screen.getByRole('button', { name: t('accounts.add') }))
    const dlg = await screen.findByRole('dialog', {}, { timeout: T })
    fireEvent.change(within(dlg).getByLabelText(t('accounts.col.code')), { target: { value: code } })
    await chooseKeyAuth(dlg)
    fireEvent.change(keyInput(dlg), { target: { value: longKey('222222222222', secret) } })
    await waitFor(() => expect(saveButton(dlg).disabled).toBe(false), { timeout: T })
    fireEvent.click(saveButton(dlg))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull(), { timeout: T })
  }

  it('an added Account is saved to the draft and survives a remount; Discard draft clears it and the banner', async () => {
    const t = createTranslator('en', await loadMessages('en'))
    const sent: SentRequest[] = []
    await show(sent)
    expect(screen.queryByTestId('accounts-unsaved')).toBeNull()
    expect(screen.getByRole('button', { name: t('accounts.add') })).toBeTruthy()
    await addKeyAccount(t, 'kept', 'FAKE-UI-KEPT')
    await waitFor(() => expect(sent.some((r) => r.method === 'PUT' && r.path === '/api/admin/config')).toBe(true), { timeout: T })
    const draft = sent.filter((r) => r.method === 'PUT' && r.path === '/api/admin/config').at(-1)?.body as { document: { accounts?: { accounts: Array<{ code: string }> } }; baseVersion: string }
    expect(draft.document.accounts?.accounts.map((a) => a.code)).toEqual(['kept'])
    expect(screen.getByTestId('accounts-unsaved').textContent).toContain(t('accounts.pending', { count: 1 }))
    // The key is stored but the Account is not in force: the table says it goes live after Activate.
    await waitFor(() => expect(screen.getByTestId('account-key-pending').textContent).toBe(t('accounts.key.pendingNote')), { timeout: T })
    // A reload: a fresh page (new query cache) reads the draft back.
    cleanup()
    await show()
    expect(table()).toContain('kept')
    expect(screen.getByTestId('accounts-unsaved').textContent).toContain(t('accounts.pending', { count: 1 }))
    fireEvent.click(screen.getByRole('button', { name: t('config.discardDraft') }))
    await waitFor(() => expect(screen.queryByTestId('accounts-unsaved')).toBeNull(), { timeout: T })
    expect(table()).not.toContain('kept')
    cleanup()
    await show()
    expect(table()).not.toContain('kept')
    expect(screen.queryByRole('button', { name: t('config.discardDraft') })).toBeNull()
  }, 30_000)

  it('a removed Account and a changed Home weight are kept too; the banner counts them and clears after Activate', async () => {
    const t = createTranslator('en', await loadMessages('en'))
    const sent: SentRequest[] = []
    await show(sent)
    await addKeyAccount(t, 'gone', 'FAKE-UI-GONE')
    await waitFor(() => expect(screen.getByTestId('accounts-unsaved').textContent).toContain(t('accounts.pending', { count: 1 })), { timeout: T })
    const weight = screen.getByLabelText(t('accounts.home.weightLabel')) as HTMLInputElement
    fireEvent.change(weight, { target: { value: '50' } })
    fireEvent.blur(weight)
    await waitFor(() => expect(screen.getByTestId('accounts-unsaved').textContent).toContain(t('accounts.pending', { count: 2 })), { timeout: T })
    await waitFor(() => expect((sent.filter((r) => r.method === 'PUT' && r.path === '/api/admin/config').at(-1)?.body as { document: { accounts?: { homeWeight?: number } } }).document.accounts?.homeWeight).toBe(50), { timeout: T })
    cleanup()
    await show(sent)
    expect((screen.getByLabelText(t('accounts.home.weightLabel')) as HTMLInputElement).value).toBe('50')
    expect(table()).toContain('gone')
    // Activate: the banner clears, the draft is gone and the Account is in force (no "after Activate" note).
    fireEvent.click(screen.getByRole('button', { name: t('config.activate') }))
    const comment = await screen.findByRole('textbox', { name: t('config.comment') }, { timeout: T })
    fireEvent.change(comment, { target: { value: 'add gone' } })
    const modal = comment.closest('[role="dialog"]') as HTMLElement
    const go = within(modal).getAllByRole('button').find((b) => b.textContent === t('config.activate') || b.textContent === t('config.effects.confirm')) as HTMLButtonElement
    const confirm = within(modal).queryByRole('checkbox')
    if (confirm) fireEvent.click(confirm)
    await waitFor(() => expect(go.disabled).toBe(false), { timeout: T })
    fireEvent.click(go)
    await waitFor(() => expect(screen.queryByTestId('accounts-unsaved')).toBeNull(), { timeout: T })
    await waitFor(() => expect(screen.queryByTestId('account-key-pending')).toBeNull(), { timeout: T })
    expect(screen.queryByRole('button', { name: t('config.discardDraft') })).toBeNull()
    // Removing it is a draft change that also survives a remount.
    fireEvent.click(within(screen.getByTestId('accounts-table')).getByRole('button', { name: t('accounts.remove') }))
    await waitFor(() => expect(screen.getByTestId('accounts-unsaved').textContent).toContain(t('accounts.pending', { count: 1 })), { timeout: T })
    await waitFor(() => expect(screen.getByRole('button', { name: t('config.discardDraft') })).toBeTruthy(), { timeout: T })
    cleanup()
    await show()
    expect(table()).not.toContain('gone')
    expect(screen.getByTestId('accounts-unsaved').textContent).toContain(t('accounts.pending', { count: 1 }))
  }, 40_000)

  it('after a reload the draft still shows a Home weight back to 100 and an ExternalId change (masked alike)', async () => {
    const t = createTranslator('en', await loadMessages('en'))
    await show()
    const activate = async (text: string) => {
      fireEvent.click(screen.getByRole('button', { name: t('config.activate') }))
      const comment = await screen.findByRole('textbox', { name: t('config.comment') }, { timeout: T })
      fireEvent.change(comment, { target: { value: text } })
      const modal = comment.closest('[role="dialog"]') as HTMLElement
      const go = within(modal).getAllByRole('button').find((b) => b.textContent === t('config.activate') || b.textContent === t('config.effects.confirm')) as HTMLButtonElement
      const confirm = within(modal).queryByRole('checkbox')
      if (confirm) fireEvent.click(confirm)
      await waitFor(() => expect(go.disabled).toBe(false), { timeout: T })
      fireEvent.click(go)
      await waitFor(() => expect(screen.queryByTestId('accounts-unsaved')).toBeNull(), { timeout: T })
    }
    // In force: Home weight 30 and a role Account with ExternalId ext-a.
    const weight = () => screen.getByLabelText(t('accounts.home.weightLabel')) as HTMLInputElement
    fireEvent.change(weight(), { target: { value: '30' } })
    fireEvent.blur(weight())
    fireEvent.click(screen.getByRole('button', { name: t('accounts.add') }))
    let dlg = await screen.findByRole('dialog', {}, { timeout: T })
    const field = (label: string) => within(dlg).getByLabelText(label) as HTMLInputElement
    fireEvent.change(field(t('accounts.col.code')), { target: { value: 'rot' } })
    fireEvent.change(field(t('accounts.col.account')), { target: { value: '222222222222' } })
    fireEvent.change(field(t('accounts.form.roleArn')), { target: { value: 'arn:aws:iam::222222222222:role/llmar-bedrock-invoke' } })
    fireEvent.change(field(t('accounts.form.externalId')), { target: { value: 'ext-a' } })
    // us-east-1: the earlier test's Account in force holds this account in the deploy Region.
    const { default: wrap } = await import('@cloudscape-design/components/test-utils/dom')
    const region = wrap(within(dlg).getByTestId('account-region')).findSelect()!
    region.openDropdown()
    region.selectOptionByValue('us-east-1')
    fireEvent.click(saveButton(dlg))
    await waitFor(() => expect(table()).toContain('rot'), { timeout: T })
    await activate('rot')
    // The draft: weight back to 100, ExternalId ext-b.
    fireEvent.change(weight(), { target: { value: '100' } })
    fireEvent.blur(weight())
    const rotRow = within(screen.getByTestId('accounts-table')).getAllByRole('row').find((r) => r.textContent?.includes('rot')) as HTMLElement
    fireEvent.click(within(rotRow).getByRole('button', { name: t('common.edit') }))
    dlg = await screen.findByRole('dialog', {}, { timeout: T })
    fireEvent.change(field(t('accounts.form.externalId')), { target: { value: 'ext-b' } })
    fireEvent.click(saveButton(dlg))
    await waitFor(() => expect(screen.getByTestId('accounts-unsaved').textContent).toContain(t('accounts.pending', { count: 2 })), { timeout: T })
    await waitFor(() => expect(screen.queryByRole('button', { name: t('config.saveDraft') })).toBeNull(), { timeout: T })
    cleanup()
    await show()
    expect(weight().value).toBe('100')
    expect(screen.getByTestId('accounts-unsaved').textContent).toContain(t('accounts.pending', { count: 2 }))
    expect(screen.queryByRole('button', { name: t('config.saveDraft') })).toBeNull() // nothing unsaved: no unload warning either
    expect((screen.getByRole('button', { name: t('config.activate') }) as HTMLButtonElement).disabled).toBe(false)
    await activate('rotate')
  }, 40_000)
})

/** Account auth: API key. */
async function chooseKeyAuth(dlg: HTMLElement) {
  const { default: wrapper } = await import('@cloudscape-design/components/test-utils/dom')
  const select = wrapper(within(dlg).getByTestId('account-auth')).findSelect()!
  select.openDropdown()
  select.selectOptionByValue('apiKey')
}
const keyInput = (dlg: HTMLElement) => within(dlg).getByTestId('account-form-key').querySelector('input') as HTMLInputElement
const accountInput = (dlg: HTMLElement) => within(dlg).getByTestId('account-id').querySelector('input') as HTMLInputElement
const saveButton = (dlg: HTMLElement) => within(dlg).getByRole('button', { name: 'Add to draft' }) as HTMLButtonElement
/** A fake long-term key whose alias names `account` (IAM's `…-at-<account id>`). */
const longKey = (account: string, secret: string) => `ABSK${btoa(`fake-key-user-at-${account}:${secret}`)}`
/** A fake short-term key for `region`, valid for an hour from now; the mock reads the account from the access key id. */
function shortKey(region: string, accessKeyId: string): string {
  const d = new Date(Date.now() - 60_000).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '')
  const cred = encodeURIComponent(`${accessKeyId}/${d.slice(0, 8)}/${region}/bedrock/aws4_request`)
  return `bedrock-api-key-${btoa(`bedrock.amazonaws.com/?Action=CallWithBearerToken&X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=${cred}&X-Amz-Date=${d}&X-Amz-Expires=3600&X-Amz-SignedHeaders=host&X-Amz-Signature=fake&Version=1`)}`
}
