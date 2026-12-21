// Bedrock accounts page (ADR 0006, 0007) in jsdom against the mock API: the read-only Account boundary, the Home
// account and its weight, adding an Account (the document gets an accounts section only after a change), and the
// router validator's issue for an Account outside the boundary.

import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { createTranslator, loadMessages, type Translate } from '../../i18n/messages.ts'
import { renderWithMock, startMock, type Mock, type SentRequest } from '../../test/mock-page.tsx'
import BedrockAccounts from './BedrockAccounts.tsx'

let mock: Mock
beforeAll(async () => { mock = await startMock() }, 60_000)
afterAll(() => { mock.child?.kill('SIGTERM') })
afterEach(() => cleanup())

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

  it('API key Accounts (ADR 0008): no role fields; the key is set write-only from the table and never shown again', async () => {
    const sent: SentRequest[] = []
    const t = await open(sent)
    fireEvent.click(screen.getByRole('button', { name: t('accounts.add') }))
    const dlg = await screen.findByRole('dialog', {}, { timeout: T })
    const field = (label: string) => within(dlg).getByLabelText(label) as HTMLInputElement
    fireEvent.change(field(t('accounts.col.code')), { target: { value: 'bkey' } })
    fireEvent.change(field(t('accounts.col.account')), { target: { value: '222222222222' } })
    // Account auth: API key.
    const { default: wrapper } = await import('@cloudscape-design/components/test-utils/dom')
    const select = wrapper(within(dlg).getByTestId('account-auth')).findSelect()!
    select.openDropdown()
    select.selectOptionByValue('apiKey')
    await waitFor(() => expect(within(dlg).queryByLabelText(t('accounts.form.roleArn'))).toBeNull(), { timeout: T })
    expect(within(dlg).queryByLabelText(t('accounts.form.externalId'))).toBeNull()
    fireEvent.click(within(dlg).getByRole('button', { name: t('accounts.form.save') }))
    await screen.findByTestId('accounts-unsaved', {}, { timeout: T })
    fireEvent.click(screen.getByRole('button', { name: t('config.validate') }))
    await waitFor(() => expect(sent.some((r) => r.path === '/api/admin/config/validate')).toBe(true), { timeout: T })
    const body = sent.filter((r) => r.path === '/api/admin/config/validate').at(-1)?.body as { document: { accounts?: { accounts: unknown[] } } }
    expect(body.document.accounts?.accounts).toEqual([{ code: 'bkey', accountId: '222222222222', region: 'ap-southeast-1', auth: 'apiKey', enabled: true, weight: 100, models: [] }])
    // The key, from the table's Key action.
    fireEvent.click(screen.getByRole('button', { name: t('accounts.key') }))
    const kd = await screen.findByTestId('account-key-modal', {}, { timeout: T })
    await within(kd).findByText(t('accounts.key.notSet'), {}, { timeout: T })
    const key = `ABSK${btoa('fake-key-user-at-000000000000:FAKE-UI-SECRET')}`
    fireEvent.change(within(kd).getByLabelText(t('accounts.key.input')), { target: { value: key } })
    fireEvent.click(within(kd).getByRole('button', { name: t('accounts.key.save') }))
    await waitFor(() => expect(kd.textContent).toContain(`${t('accounts.key.kind.long-term')} · ${t('accounts.key.noExpiry')}`), { timeout: T })
    const put = sent.find((r) => r.path === '/api/admin/accounts/bkey/key' && r.method === 'PUT')
    expect(put?.body).toEqual({ key, accountId: '222222222222', region: 'ap-southeast-1' })
    expect(kd.textContent).toContain(key.slice(-4))
    expect(kd.textContent).not.toContain('FAKE-UI')
    expect((within(kd).getByLabelText(t('accounts.key.input')) as HTMLInputElement).value).toBe('')
  })
})
