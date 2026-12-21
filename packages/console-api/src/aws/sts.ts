// sts:GetAccessKeyInfo for short-term Bedrock API keys (ADR 0008): which account an access key id belongs to. One
// SigV4-signed Query API POST to the Region's public STS endpoint (the console Lambda runs outside the VPC), like the
// router's AssumeRole call; no STS SDK client. Errors carry the STS error code only, never the response text.
import type { Signer } from '@auto-router/router'
import type { AccessKeyAccount } from '../ports.ts'

const TIMEOUT_MS = 5000
const field = (xml: string, tag: string): string | undefined => new RegExp(`<${tag}>([^<]*)</${tag}>`).exec(xml)?.[1]

/** An STS failure named by its code (`InvalidClientTokenId`, `http-403`, `sts-network`, …). */
export class StsError extends Error {
  constructor(code: string) { super(`sts: ${code}`); this.name = code }
}

export function stsAccessKeyAccount(o: { region: string; signer: Signer; fetchImpl?: typeof fetch }): AccessKeyAccount {
  const url = new URL(`https://sts.${o.region}.amazonaws.com/`)
  const f = o.fetchImpl ?? fetch
  return async (accessKeyId) => {
    const body = Buffer.from(new URLSearchParams({ Action: 'GetAccessKeyInfo', Version: '2011-06-15', AccessKeyId: accessKeyId }).toString(), 'utf8')
    const signed = await o.signer.sign({ method: 'POST', url, headers: { 'content-type': 'application/x-www-form-urlencoded; charset=utf-8', accept: 'text/xml' }, body })
    const headers: Record<string, string> = {}
    for (const [k, v] of Object.entries(signed)) if (k.toLowerCase() !== 'host') headers[k] = v
    let res: Response
    try { res = await f(url, { method: 'POST', headers, body, signal: AbortSignal.timeout(TIMEOUT_MS), redirect: 'manual' }) } catch { throw new StsError('sts-network') }
    const text = await res.text().catch(() => '')
    if (res.status !== 200) throw new StsError((field(text, 'Code') ?? '').replace(/[^A-Za-z0-9-]/g, '').slice(0, 60) || `http-${res.status}`)
    const account = field(text, 'Account')
    if (!account || !/^\d{12}$/.test(account)) throw new StsError('sts-malformed')
    return account
  }
}
