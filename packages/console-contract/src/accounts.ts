// Bedrock Accounts' ExternalIds are write-only in the console (PR #11 review N3): every answer carries EXTERNAL_ID_MASK
// in place of a stored ExternalId, and a document sent back with the mask keeps the stored value of the same Account
// (same code, account id and role). A mask that matches no stored Account stays: the validator refuses it (the
// ExternalId character set has no '*'), so nothing is ever saved with a mask in it.

/** What the console shows for a set ExternalId. Not a valid ExternalId (no '*' in its character set). */
export const EXTERNAL_ID_MASK = '********'

interface MaskableAccount { code?: unknown; accountId?: unknown; roleArn?: unknown; externalId?: unknown }
const accountsOf = (doc: unknown): MaskableAccount[] | undefined => {
  const a = (doc as { accounts?: { accounts?: unknown } } | null | undefined)?.accounts?.accounts
  return Array.isArray(a) ? (a as MaskableAccount[]) : undefined
}

/** A copy of `doc` with every Account's ExternalId masked (the same value when it has none). */
export function maskExternalIds<T>(doc: T): T {
  if (!accountsOf(doc)?.some((a) => typeof a?.externalId === 'string')) return doc
  const out = structuredClone(doc)
  for (const a of accountsOf(out) ?? []) if (a && typeof a.externalId === 'string') a.externalId = EXTERNAL_ID_MASK
  return out
}

/** A copy of `doc` whose masked ExternalIds take the stored value of the same Account in the first of `stored` that has it. */
export function unmaskExternalIds<T>(doc: T, stored: readonly unknown[]): T {
  if (!accountsOf(doc)?.some((a) => a?.externalId === EXTERNAL_ID_MASK)) return doc
  const out = structuredClone(doc)
  for (const a of accountsOf(out) ?? []) {
    if (!a || a.externalId !== EXTERNAL_ID_MASK) continue
    for (const s of stored) {
      const m = accountsOf(s)?.find((x) => x?.code === a.code && x?.accountId === a.accountId && x?.roleArn === a.roleArn && typeof x?.externalId === 'string' && x.externalId !== EXTERNAL_ID_MASK)
      if (m) { a.externalId = m.externalId; break }
    }
  }
  return out
}

/**
 * Codes of the Accounts in `draft` whose ExternalId differs from the stored one of the same Account (code, account,
 * role) in `live`. Masked, both read the same, so the config state names them: an editor reloaded on such a draft
 * still sees the change.
 */
export function externalIdChanges(draft: unknown, live: unknown): string[] {
  const before = accountsOf(live) ?? []
  return (accountsOf(draft) ?? []).filter((a) => typeof a?.externalId === 'string' && before.some((x) => x?.code === a.code && x?.accountId === a.accountId
    && x?.roleArn === a.roleArn && typeof x?.externalId === 'string' && x.externalId !== a.externalId)).map((a) => String(a.code))
}
