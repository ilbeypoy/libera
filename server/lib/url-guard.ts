/**
 * SSRF guard for web_fetch.
 *
 * The AI (or a prompt-injection in fetched content) chooses URLs we then fetch —
 * on the server now, and later from a user's own browser. Either way an unguarded
 * fetch is a confused-deputy weapon that can reach the private network: localhost,
 * 192.168/10/172.16 LANs, link-local, and the 169.254.169.254 cloud-metadata
 * endpoint. This module is the mandatory gate: it normalizes the URL, enforces a
 * scheme/port allowlist, resolves DNS, and rejects if ANY resolved address is
 * private/reserved. It returns the pinned IP so the caller fetches THAT address
 * (defeating DNS-rebinding) and must re-run on every redirect hop.
 */
import { lookup } from 'node:dns/promises'
import { lookup as lookupCb, type LookupAddress, type LookupOptions } from 'node:dns'
import net from 'node:net'

export interface GuardResult {
  url: string
  host: string
  /** The resolved public IP to pin the connection to (rebinding-safe). */
  ip: string
  family: 4 | 6
}

const ALLOWED_SCHEMES = new Set(['http:', 'https:'])
const ALLOWED_PORTS = new Set(['', '80', '443', '8080', '8443'])

/** Is this a private / loopback / link-local / reserved IP that must never be fetched? */
export function isPrivateIp(ip: string): boolean {
  const v = net.isIP(ip)
  if (v === 4) return isPrivateV4(ip)
  if (v === 6) return isPrivateV6(ip)
  return true // not a literal IP → caller must resolve first; treat as unsafe here
}

function isPrivateV4(ip: string): boolean {
  const p = ip.split('.').map(Number)
  if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true
  const [a, b] = p
  return (
    a === 0 || // 0.0.0.0/8 "this host"
    a === 10 || // 10/8 private
    a === 127 || // loopback
    (a === 100 && b >= 64 && b <= 127) || // 100.64/10 CGNAT
    (a === 169 && b === 254) || // link-local incl. 169.254.169.254 metadata
    (a === 172 && b >= 16 && b <= 31) || // 172.16/12 private
    (a === 192 && b === 168) || // 192.168/16 private
    (a === 192 && b === 0) || // 192.0.0/24 + 192.0.2/24 doc
    (a === 198 && (b === 18 || b === 19)) || // benchmarking
    (a === 198 && b === 51) || // 198.51.100 doc
    (a === 203 && b === 0) || // 203.0.113 doc
    a >= 224 // multicast + reserved (224+/4, 240+/4)
  )
}

function isPrivateV6(ip: string): boolean {
  const a = ip.toLowerCase().split('%')[0] // strip zone id
  if (a === '::1' || a === '::') return true
  // IPv4-mapped (::ffff:a.b.c.d) → validate the embedded v4
  const mapped = a.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/)
  if (mapped) return isPrivateV4(mapped[1])
  return (
    a.startsWith('fe8') || a.startsWith('fe9') || a.startsWith('fea') || a.startsWith('feb') || // fe80::/10 link-local
    a.startsWith('fc') || a.startsWith('fd') || // fc00::/7 unique-local
    a.startsWith('ff') || // multicast
    a.startsWith('::ffff:') || a.startsWith('64:ff9b:') || // mapped / NAT64
    a.startsWith('2001:db8') // documentation
  )
}

/**
 * Validate a URL for outbound fetching. Throws (with a clear reason) if it's
 * malformed, uses a disallowed scheme/port, or resolves to a private address.
 * On success returns the normalized URL + the pinned public IP.
 */
export async function guardFetchUrl(raw: string): Promise<GuardResult> {
  let u: URL
  try {
    u = new URL(raw.trim())
  } catch {
    throw new Error('invalid URL')
  }
  if (!ALLOWED_SCHEMES.has(u.protocol)) throw new Error(`scheme not allowed: ${u.protocol}`)
  if (!ALLOWED_PORTS.has(u.port)) throw new Error(`port not allowed: ${u.port || '(default)'}`)
  if (u.username || u.password) throw new Error('credentials in URL not allowed')

  const host = u.hostname.replace(/^\[|\]$/g, '') // strip IPv6 brackets

  // If the host is already a literal IP, validate it directly (also blocks
  // decimal/octal/hex-encoded IPs by rejecting anything that isn't dotted-quad/v6).
  if (net.isIP(host)) {
    if (isPrivateIp(host)) throw new Error('refused: private/reserved address')
    return { url: u.toString(), host, ip: host, family: net.isIP(host) as 4 | 6 }
  }

  // Resolve the hostname and reject if ANY address is private (rebinding-safe:
  // we return the pinned IP so the caller connects to exactly this address).
  let addrs: { address: string; family: number }[]
  try {
    // A resolver that never answers must not hang a tool call (and the whole turn with it).
    addrs = await Promise.race([lookup(host, { all: true }), new Promise<never>((_, rej) => setTimeout(() => rej(new Error(`DNS lookup timed out for ${host}`)), 10_000))])
  } catch {
    throw new Error(`DNS resolution failed for ${host}`)
  }
  if (!addrs.length) throw new Error(`no addresses for ${host}`)
  for (const a of addrs) {
    if (isPrivateIp(a.address)) throw new Error(`refused: ${host} resolves to a private address`)
  }
  const pick = addrs.find((a) => a.family === 4) ?? addrs[0]
  return { url: u.toString(), host, ip: pick.address, family: pick.family as 4 | 6 }
}

/**
 * The DNS lookup for the connection itself (got's `dnsLookup`). guardFetchUrl checks the name once; the HTTP
 * client then looks it up again to connect — and a name with no cache life can answer a public address the
 * first time and 169.254.169.254, the Docker host or the LAN the second (DNS rebinding). With this lookup the
 * address actually connected to must be public too, on the first request, every retry and every redirect.
 */
export function guardedLookup(
  hostname: string,
  options: LookupOptions | number | ((err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void),
  callback?: (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void,
): void {
  const cb = (typeof options === 'function' ? options : callback)!
  const opts: LookupOptions = typeof options === 'object' && options ? options : typeof options === 'number' ? { family: options } : {}
  lookupCb(hostname, { ...opts, all: true }, (err, addrs) => {
    if (err) return cb(err, [])
    const list = addrs as LookupAddress[]
    if (!list.length) return cb(Object.assign(new Error(`no addresses for ${hostname}`), { code: 'ENOTFOUND' }), [])
    if (list.some((a) => isPrivateIp(a.address)))
      return cb(Object.assign(new Error(`refused: ${hostname} resolves to a private/reserved address`), { code: 'EPRIVATE' }), [])
    if (opts.all) return cb(null, list)
    cb(null, list[0].address, list[0].family)
  })
}
