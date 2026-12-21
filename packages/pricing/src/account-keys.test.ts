// Bedrock API keys (ADR 0008): parsing without the network, and the secret document. Keys here are obvious fakes.
import { describe, expect, it } from 'vitest'
import { accountKeySecretName, longTermKeyAccount, parseAccountKey, parseAccountKeySecret } from './account-keys.ts'

const LONG = `ABSK${btoa('fake-key-user-at-000000000000:not-a-real-secret')}`
const short = (o: { region?: string; date?: string; expires?: number; action?: string; akid?: string; service?: string } = {}) => {
  const cred = encodeURIComponent(`${o.akid ?? 'ASIAFAKEFAKEFAKEFAKE'}/20261221/${o.region ?? 'us-east-1'}/${o.service ?? 'bedrock'}/aws4_request`)
  const url = `bedrock.amazonaws.com/?Action=${o.action ?? 'CallWithBearerToken'}&X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=${cred}`
    + `&X-Amz-Date=${o.date ?? '20261221T060000Z'}&X-Amz-Expires=${o.expires ?? 43200}&X-Amz-SignedHeaders=host&X-Amz-Signature=fakesignature&Version=1`
  return `bedrock-api-key-${btoa(url)}`
}

describe('parseAccountKey', () => {
  it('knows a long-term key by its prefix only (its account is never decoded)', () => {
    expect(parseAccountKey(LONG)).toEqual({ ok: true, kind: 'long-term' })
    expect(parseAccountKey('ABSK!!!').ok).toBe(false)
  })
  it('decodes a short-term key: Region, access key id, signing time and expiry', () => {
    expect(parseAccountKey(short())).toEqual({ ok: true, kind: 'short-term', region: 'us-east-1', accessKeyId: 'ASIAFAKEFAKEFAKEFAKE',
      signedAt: '2026-12-21T06:00:00.000Z', expiresAt: '2026-12-21T18:00:00.000Z' })
    expect(parseAccountKey(short({ expires: 900 }))).toMatchObject({ expiresAt: '2026-12-21T06:15:00.000Z' })
  })
  it('refuses what is not a Bedrock key, and never echoes the key in its reason', () => {
    for (const [k, why] of [
      ['', 'empty'], ['sk-something', 'not a Bedrock API key'], ['bedrock-api-key-%%%', 'not base64'],
      [short({ action: 'GetCallerIdentity' }), 'CallWithBearerToken'], [short({ service: 'sts' }), 'credential scope'],
      [short({ expires: 43201 }), '12 hours'], [short({ date: 'yesterday' }), 'signing time'], [short({ akid: 'nope' }), 'access key id'],
      [short({ region: 'mars' }), 'Region'], [`ABSK${'A'.repeat(9000)}`, 'too long'],
    ] as const) {
      const r = parseAccountKey(k)
      expect(r.ok, k.slice(0, 30)).toBe(false)
      if (!r.ok) { expect(r.reason).toContain(why); expect(r.reason).not.toContain('FAKE') }
    }
  })
})

describe('account key secret', () => {
  const doc = { v: 1, key: LONG, kind: 'long-term', accountId: '222222222222', region: 'us-east-1', savedAt: '2026-12-21T00:00:00.000Z' }
  it('names the secret under <prefix>/accounts/', () => {
    expect(accountKeySecretName('llmar', 'b-use1')).toBe('llmar/accounts/b-use1')
    expect(() => accountKeySecretName('llmar/', 'b')).toThrow()
    expect(() => accountKeySecretName('llmar', 'B/../x')).toThrow()
  })
  it('parses version 1; a short-term key keeps its own expiry', () => {
    expect(parseAccountKeySecret(JSON.stringify(doc))).toEqual(doc)
    expect(parseAccountKeySecret(JSON.stringify({ ...doc, expiresAt: '2027-01-01T00:00:00.000Z' })).expiresAt).toBe('2027-01-01T00:00:00.000Z')
    expect(parseAccountKeySecret(JSON.stringify({ ...doc, key: short(), kind: 'short-term', expiresAt: '2030-01-01T00:00:00.000Z' })).expiresAt).toBe('2026-12-21T18:00:00.000Z')
  })
  it('refuses malformed documents with messages that never carry the key', () => {
    for (const bad of ['nope', JSON.stringify({ ...doc, v: 2 }), JSON.stringify({ ...doc, kind: 'short-term' }), JSON.stringify({ ...doc, accountId: '1' }),
      JSON.stringify({ ...doc, expiresAt: 'soon' }), JSON.stringify({ ...doc, savedAt: undefined })]) {
      expect(() => parseAccountKeySecret(bad)).toThrow(/account key secret/)
      try { parseAccountKeySecret(bad) } catch (e) { expect((e as Error).message).not.toContain('ABSK') }
    }
  })
})

describe('longTermKeyAccount', () => {
  it('reads the account from an alias ending in -at-<12 digits>; anything else is unknown', () => {
    expect(longTermKeyAccount(LONG)).toBe('000000000000')
    expect(longTermKeyAccount(`ABSK${btoa('some-user-at-222222222222:secret')}`)).toBe('222222222222')
    expect(longTermKeyAccount(`ABSK${btoa('no-account-here:secret')}`)).toBeUndefined()
    expect(longTermKeyAccount(`ABSK${btoa('user-at-2222:secret')}`)).toBeUndefined()
    expect(longTermKeyAccount('ABSKnot-base64!!')).toBeUndefined()
    expect(longTermKeyAccount(short())).toBeUndefined()
  })
})

