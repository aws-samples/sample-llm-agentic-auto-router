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
})
