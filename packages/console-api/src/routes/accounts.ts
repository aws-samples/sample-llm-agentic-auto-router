// Bedrock Accounts (ADR 0006, 0007). GET /api/admin/accounts: the Accounts in force (the active document's accounts
// section; none = the Home account only), the Home account, and the deployment's Account boundary (read-only, a deploy
// decision). Accounts are edited as the config document's accounts section (draft → validate → activate), checked
// against the boundary by the router's own validator.
import { maskExternalIds, type AccountsView } from '@auto-router/console-contract'
import { HOME_ACCOUNT_CODE, homeWeightOf, NO_ACCOUNT_BOUNDARY } from '@auto-router/pricing'
import type { Ctx, Handler } from '../app.ts'
import { activeDocument } from './config.ts'

export const accountHandlers = {
  'admin.accounts.get': async ({ deps }: Ctx) => {
    const doc = await activeDocument(deps)
    const section = doc?.accounts
    const body: AccountsView = {
      boundary: deps.env.accounts?.boundary ?? NO_ACCOUNT_BOUNDARY,
      home: { code: HOME_ACCOUNT_CODE, accountId: deps.env.accounts?.homeAccountId ?? '', region: deps.env.region, weight: homeWeightOf(section) },
      accounts: maskExternalIds({ accounts: section ?? { accounts: [] } }).accounts.accounts, // ExternalIds are write-only
      source: section ? 'document' : 'none',
    }
    return { body }
  },
} satisfies Record<string, Handler>
