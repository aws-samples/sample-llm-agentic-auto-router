// The private path to another Region's bedrock-mantle, checked fail-closed (ADR 0007; PR #11 review B1).
// bedrock-mantle.<region>.api.aws reaches the endpoint in <prefix>-mantle-<region> only while that stack's private hosted
// zone is associated with the router VPC. Without it (between deploys, a rollback, a teardown, an association removed
// out of band) the name resolves publicly, and with an egress mode the call would leave through the NAT. So before a call
// to another Region's bedrock-mantle the router resolves the name and calls only when every address is inside that
// Region's VPC CIDR (ROUTER_ACCOUNT_REGION_CIDRS). A result holds CHECK_TTL_MS, so the check repeats while the Region is
// in use; a refusal writes an alert line (codes only) on each change of state. The infra side keeps the name out of the
// DNS Firewall allow list unless the zone exists (the link stack owns that allow entry).
import { lookup as dnsLookup } from 'node:dns/promises'
import { mantleUrl } from './config.ts'

export const CHECK_TTL_MS = 30_000

export type Lookup = (host: string) => Promise<string[]>
const defaultLookup: Lookup = async (host) => (await dnsLookup(host, { all: true })).map((a) => a.address)

const ipv4 = (s: string): number | undefined => {
  const p = s.split('.')
  if (p.length !== 4 || !p.every((x) => /^\d{1,3}$/.test(x) && Number(x) <= 255)) return undefined
  return p.reduce((n, x) => n * 256 + Number(x), 0)
}
/** Whether an IPv4 address is inside a CIDR (`10.91.0.0/24`). Anything unparsable is outside. */
export function inCidr(address: string, cidr: string): boolean {
  const [base, bitsRaw] = cidr.split('/')
  const a = ipv4(address)
  const b = ipv4(base ?? '')
  const bits = Number(bitsRaw)
  if (a === undefined || b === undefined || !Number.isInteger(bits) || bits < 0 || bits > 32) return false
  const size = 2 ** (32 - bits)
  return Math.floor(a / size) === Math.floor(b / size)
}

export interface PrivatePath {
  /** True when every address of the Region's bedrock-mantle name is inside the Region's VPC CIDR (cached CHECK_TTL_MS). */
  ok(region: string): Promise<boolean>
}

export function createPrivatePath(o: { cidrs: Readonly<Record<string, string>>; lookup?: Lookup; now?: () => number; alert?: (line: Record<string, unknown>) => void }): PrivatePath {
  const lookup = o.lookup ?? defaultLookup
  const now = o.now ?? Date.now
  const state = new Map<string, { ok: boolean; atMs: number }>()
  const inflight = new Map<string, Promise<boolean>>()
  const check = async (region: string): Promise<boolean> => {
    const cidr = o.cidrs[region]
    let ok = false
    let reason = 'no-cidr'
    if (cidr !== undefined) {
      try {
        const addrs = await lookup(mantleUrl(region).hostname)
        ok = addrs.length > 0 && addrs.every((a) => inCidr(a, cidr))
        reason = addrs.length === 0 ? 'no-address' : 'outside-cidr'
      } catch { reason = 'lookup-failed' }
    }
    const before = state.get(region)
    state.set(region, { ok, atMs: now() })
    if (!ok && before?.ok !== false) o.alert?.({ kind: 'account-private-path', region, reason, cooldownMs: CHECK_TTL_MS })
    if (ok && before?.ok === false) o.alert?.({ kind: 'account-private-path', region, reason: 'restored' })
    return ok
  }
  return {
    async ok(region) {
      const s = state.get(region)
      if (s && now() - s.atMs < CHECK_TTL_MS) return s.ok
      let p = inflight.get(region)
      if (!p) { p = check(region).finally(() => inflight.delete(region)); inflight.set(region, p) }
      return p
    },
  }
}
