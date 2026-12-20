// Upstream TCP keep-alive (task 12-20 multi-account-mantle, PR 2): interface endpoints, NAT and NLBs drop a TCP flow
// after 350 s without packets, so an upstream stream that goes quiet (long reasoning before the next event) must
// keep its socket alive. Node's fetch (undici) enables SO_KEEPALIVE on every connection with a 60 s idle time; the
// kernel then probes every tcp_keepalive_intvl (75 s by default), well under 350 s. This pins that default: a Node
// upgrade that changed it would fail here. Needs `ss` (iproute2); skipped where it is missing.
import { execFileSync } from 'node:child_process'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { describe, expect, it } from 'vitest'
import { forward } from './forward.ts'

const hasSs = (() => { try { execFileSync('ss', ['-V'], { stdio: 'ignore' }); return true } catch { return false } })()
const KEEPALIVE_MAX_S = 350

describe.skipIf(!hasSs)('upstream TCP keep-alive', () => {
  it('an open upstream stream has a keepalive timer below 350 s', async () => {
    const server = createServer((_req, res) => { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write('data: {}\n\n') })
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok))
    const { port } = server.address() as AddressInfo
    const abort = new AbortController()
    try {
      const res = await forward({ url: new URL(`http://127.0.0.1:${port}/v1/chat/completions`), body: Buffer.from('{}'), headers: { 'content-type': 'application/json' }, signal: abort.signal })
      expect(res.status).toBe(200)
      const out = execFileSync('ss', ['-tno', 'state', 'established', `( dport = :${port} )`]).toString()
      const m = /timer:\(keepalive,(?:(\d+)min)?(\d+)(?:\.\d+)?sec/.exec(out)
      expect(m, out).not.toBeNull()
      const seconds = Number(m![1] ?? 0) * 60 + Number(m![2])
      expect(seconds).toBeGreaterThan(0)
      expect(seconds).toBeLessThan(KEEPALIVE_MAX_S)
    } finally {
      abort.abort()
      server.closeAllConnections()
      await new Promise<void>((ok) => server.close(() => ok()))
    }
  })
})
