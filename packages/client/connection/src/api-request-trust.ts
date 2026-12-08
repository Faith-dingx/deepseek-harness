/**
 * Browser-trust fence for every /api request. Defends the two confused-deputy
 * paths a browser opens against a local HTTP API — DNS rebinding (Host names
 * the attacker's domain while the socket reaches this server) and cross-site
 * requests fired from a malicious page. The Host fence binds every request,
 * browser-looking or not: over plain HTTP a browser attaches neither Origin
 * nor Fetch-Metadata to reads (images and navigations — those headers go only
 * to trustworthy destinations), so an unmarked request may still be a rebound
 * browser read and Host is the one header rebinding cannot forge. Non-browser
 * and remote clients pass the same fence via loopback, the listener's bind IP
 * literal, or a declared `trustedHosts` authority. Binding policy belongs to
 * the webserver config; this fence never establishes identity.
 */

import { isLoopbackHostname } from './loopback-hostname.ts'
import type { ConnectionTrustRequest } from './rpc.ts'

/**
 * Global registry key under which the webserver publishes the source address
 * of the socket a request arrived on. `Symbol.for` keeps the key global, so the
 * Host half (which owns the socket) and this package (which owns the trust
 * decision) agree on one symbol without a package dependency edge.
 */
export const REMOTE_ADDRESS = Symbol.for('@deepseek-ai/dsh-host-webserver/remote-address')

function header(headers: ConnectionTrustRequest['headers'], name: string): string | undefined {
  if (headers instanceof Headers) return headers.get(name) ?? undefined
  const value = headers[name]
  return typeof value === 'string' ? value : undefined
}

/**
 * Normalized URL of a bare authority (hostname lowercased, default port
 * stripped, IPv6 bracketed), or undefined when unparsable.
 * @param authority - `host` or `host:port` text.
 * @param scheme - special scheme to parse under; its default port is the one stripped.
 */
function parseAuthority(authority: string, scheme: 'http:' | 'https:' = 'http:'): URL | undefined {
  try {
    // http: and https: are WHATWG "special schemes": parsing yields a non-empty hostname or throws.
    return new URL(`${scheme}//${authority}`)
  } catch {
    return undefined
  }
}

/**
 * Assert one configured `trustedHosts` entry is a bare authority (`host` or
 * `host:port`) in canonical form: it must survive WHATWG parsing unchanged
 * (case aside). Anything parsing would silently rewrite is refused as a typo
 * that must fail the load loudly instead of being ignored until requests 403
 * or quietly changing the grant: URL parts beyond the authority
 * (`harness.internal/path`, `user@harness.internal` — which would authorize
 * the embedded hostname), stripped whitespace, a dangling colon or
 * zero-padded port (which would broaden an intended exact-port grant to every
 * port), and non-canonical host spellings (`0x7f.0.0.1`, percent-encoding,
 * unbracketed IPv6; IDN hosts are declared in punycode, the form the wire
 * carries).
 * @param entry - the configured value, verbatim.
 */
export function assertTrustedAuthority(entry: string): void {
  const entryUrl = parseAuthority(entry)
  if (entryUrl !== undefined && canonicalAuthority(entry, entryUrl) === entry.toLowerCase()) return
  throw new Error(`client-connection: trustedHosts entry ${JSON.stringify(entry)} is not a bare host[:port] authority`)
}

/**
 * Canonical form of a parsed authority: `hostname` when no port was written,
 * else `hostname:port`. The port is judged from URL parses under both special
 * schemes (their default ports differ, so `:80` and `:443` still count as
 * explicit), never from the raw string, where WHATWG trimming would misread
 * shapes like `host:port ` as port-less.
 */
function canonicalAuthority(entry: string, entryUrl: URL): string {
  const port = entryUrl.port !== '' ? entryUrl.port : new URL(`${entryUrl.protocol === 'http:' ? 'https:' : 'http:'}//${entry}`).port
  return port === '' ? entryUrl.hostname : `${entryUrl.hostname}:${port}`
}

/**
 * Whether the request authority matches a `trustedHosts` entry. An entry with
 * an explicit port matches that exact authority; a port-less entry matches the
 * hostname on any port. Both sides compare through WHATWG normalization,
 * so case and a redundant scheme-default port never decide trust.
 */
function isTrustedAuthority(hostUrl: URL, trustedHosts: readonly string[], protocol: 'http:' | 'https:'): boolean {
  return trustedHosts.some((entry) => {
    const entryUrl = parseAuthority(entry, protocol)
    if (entryUrl === undefined) return false
    return canonicalAuthority(entry, entryUrl) === entryUrl.hostname
      ? entryUrl.hostname === hostUrl.hostname
      : entryUrl.host === hostUrl.host
  })
}

/**
 * Classify an authority already accepted by {@link assertTrustedAuthority}.
 * @param entry - the configured authority, verbatim.
 * @returns true unless the entry parses as a loopback hostname.
 */
export function isRemoteAuthority(entry: string): boolean {
  const url = parseAuthority(entry)
  return url === undefined || !isLoopbackHostname(url.hostname)
}

/**
 * Whether a parsed authority names the deployment's own bind address. A browser
 * dialing that literal sends it as Host, and accepting it grants nothing
 * further: the literal is no rebinding target, the Origin and cross-site checks
 * still apply, and it stays outside `trustedHosts`. Matching ignores the port,
 * like a port-less entry, and any `%zone` id (an interface selector, not
 * address text).
 */
function isBindAddressAuthority(hostUrl: URL, bindHost: string | undefined): boolean {
  if (bindHost === undefined) return false
  const zoneAt = bindHost.indexOf('%')
  const address = zoneAt === -1 ? bindHost : bindHost.slice(0, zoneAt)
  const bindUrl = parseAuthority(address.includes(':') ? `[${address}]` : address)
  return bindUrl !== undefined && bindUrl.hostname === hostUrl.hostname
}

/**
 * Decide whether one /api request may reach the RPC bridge.
 * @param request - Node HTTP or Fetch request facts (headers).
 * @param trustedHosts - non-loopback authorities this deployment serves: exact `host:port`, or port-less `host` matching any port.
 * @param bindHost - the listener's own bind IP literal, accepted on any port independently of `trustedHosts`.
 * @param protocol - listener protocol for default Host ports; HTTP when no Web carrier is mounted.
 * @returns true when the Host is ours (loopback, the bind address, or trusted) and any attached browser markers are same-origin.
 */
export function isTrustedApiRequest(
  request: ConnectionTrustRequest,
  trustedHosts: readonly string[],
  bindHost?: string,
  protocol: 'http:' | 'https:' = 'http:',
): boolean {
  // Host fence (DNS-rebinding defense), applied to every request: the browser
  // fills Host from the URL it believes it is talking to, so a rebound page
  // carries the attacker's domain here even though the socket lands on this
  // server. There is no marker shortcut — a browser read over plain HTTP
  // (images and navigations) arrives with neither Origin nor
  // Fetch-Metadata, indistinguishable from curl, and its response is readable
  // by the rebound page.
  const host = header(request.headers, 'host')
  if (host === undefined) return false
  const hostUrl = parseAuthority(host, protocol)
  if (hostUrl === undefined) return false
  if (!isLoopbackHostname(hostUrl.hostname)
    && !isTrustedAuthority(hostUrl, trustedHosts, protocol)
    && !isBindAddressAuthority(hostUrl, bindHost)) return false
  // Cross-site fence: modern browsers label the initiator relationship on
  // every fetch; an explicit cross-site marker is refused regardless of Origin.
  if (header(request.headers, 'sec-fetch-site') === 'cross-site') return false
  // Origin fence: when a browser attaches an Origin it must be exactly this
  // authority (compared through the same normalization as the Host). Absent
  // Origin is fine — the Host fence above already bound the request. The
  // literal "null" (sandboxed iframes, file: pages) is an opaque origin, refused.
  const origin = header(request.headers, 'origin')
  if (origin === undefined) return true
  return isSameAuthorityOrigin(origin, host)
}

/**
 * Compare Host under the Origin's HTTP(S) scheme so default ports normalize
 * consistently. The transport may remain HTTP behind an HTTPS proxy.
 * @param origin - verbatim Origin header value.
 * @param host - verbatim Host header value already accepted by the Host fence.
 * @returns true only when the Origin is this listener's own `http(s)` authority.
 */
// ── Source binding ────────────────────────────────────────────────────────
//
// The Host/Origin fence above answers "which authority does this request
// claim to be for?". It cannot answer "who is on the other end of the
// socket": any client may write `Host: 127.0.0.1:3080`, and a wildcard bind
// (0.0.0.0) hands the port to every LAN neighbour. The functions below bind
// the second question to the first: the anonymous browser-session mint — the
// only path that hands a 30-day, fully privileged cookie to a request that
// carried no credential — requires the source socket to be one this
// deployment admits, and an in-process request with no source fact at all is
// refused (fail closed).

/** Whether a text is a canonical dotted-quad IPv4 address. */
function isIpv4(text: string): boolean {
  const parts = text.split('.')
  if (parts.length !== 4) return false
  return parts.every(part =>
    /^\d{1,3}$/.test(part)
    && Number(part) <= 255
    && (part === '0' || !part.startsWith('0')))
}

/** Whether a text is an IPv6 address (the embedded-IPv4 tail is folded away by the caller). */
function isIpv6(text: string): boolean {
  if (!text.includes(':')) return false
  const marker = text.indexOf('::')
  if (marker !== -1 && marker !== text.lastIndexOf('::')) return false
  const head = marker === -1 ? text : text.slice(0, marker)
  const tail = marker === -1 ? '' : text.slice(marker + 2)
  const groups = [...(head === '' ? [] : head.split(':')), ...(tail === '' ? [] : tail.split(':'))]
  if (groups.some(group => !/^[0-9a-f]{1,4}$/.test(group))) return false
  // `::` must stand for at least one omitted group; a full form has exactly eight.
  return marker === -1 ? groups.length === 8 : groups.length <= 7
}

/**
 * Normalize one socket source address into comparable address text.
 *
 * The wire spelling of a socket's remote address is not canonical: Node
 * reports IPv4 peers as `::ffff:a.b.c.d` on a dual-stack listener, an IPv6
 * address may carry a `%zone` interface selector, and letters may be
 * upper-case. This folds those spellings onto one text and refuses anything
 * that is not an address at all.
 * @param raw - the socket's remote address, verbatim.
 * @returns the normalized address text, or null when it is not an address.
 */
export function normalizeSourceAddress(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null
  let text = raw.trim().toLowerCase()
  if (text === '') return null
  const zone = text.indexOf('%')
  if (zone !== -1) text = text.slice(0, zone)
  if (text.startsWith('[') && text.endsWith(']')) text = text.slice(1, -1)
  // An IPv4-mapped IPv6 address names the IPv4 peer; the mapping is spelled
  // in hex too (`::ffff:a01:203`), which only the dotted form is recognized.
  const mapped = text.startsWith('::ffff:') ? text.slice('::ffff:'.length) : undefined
  if (mapped !== undefined && isIpv4(mapped)) return mapped
  if (isIpv4(text)) return text
  if (isIpv6(text)) return text
  return null
}

/**
 * Whether an address names this machine's loopback interface.
 * @param addr - the address text, in any spelling {@link normalizeSourceAddress} accepts.
 * @returns true for `::1` and for any IPv4 address in 127.0.0.0/8.
 */
export function isLoopbackAddress(addr: string): boolean {
  const normalized = normalizeSourceAddress(addr)
  if (normalized === null) return false
  if (normalized === '::1') return true
  if (!isIpv4(normalized)) return false
  return normalized.split('.')[0] === '127'
}

/** The 32-bit value of a canonical IPv4 address. */
function ipv4ToInt(text: string): number {
  return text.split('.').reduce((value, part) => ((value << 8) | Number(part)) >>> 0, 0)
}

/** Whether a text is an IPv4 CIDR block (`a.b.c.d/prefix`). */
function isIpv4Cidr(cidr: string): boolean {
  const slash = cidr.indexOf('/')
  if (slash === -1) return false
  const base = cidr.slice(0, slash)
  const bits = cidr.slice(slash + 1)
  if (!isIpv4(base)) return false
  if (!/^\d{1,2}$/.test(bits)) return false
  const prefix = Number(bits)
  return prefix >= 0 && prefix <= 32
}

/**
 * Assert one configured `trustedSourceCidrs` entry is an IPv4 CIDR block.
 * A malformed block would silently widen or void a source grant, so the
 * config boundary fails the load loudly instead of granting less (or more)
 * than the deployment wrote.
 * @param cidr - the configured value, verbatim.
 */
export function assertTrustedSourceCidr(cidr: string): void {
  if (isIpv4Cidr(cidr)) return
  throw new Error(`client-connection: trustedSourceCidrs entry ${JSON.stringify(cidr)} is not an IPv4 CIDR block`)
}

/**
 * Whether an address falls inside an IPv4 CIDR block.
 * @param addr - the address text, in any spelling {@link normalizeSourceAddress} accepts.
 * @param cidr - the block, `a.b.c.d/prefix`.
 * @returns true only for an IPv4 address inside the block; a non-IPv4 address
 * or a malformed block never matches.
 */
export function addressInCidr(addr: string, cidr: string): boolean {
  const normalized = normalizeSourceAddress(addr)
  if (normalized === null || !isIpv4(normalized)) return false
  if (!isIpv4Cidr(cidr)) return false
  const slash = cidr.indexOf('/')
  const prefix = Number(cidr.slice(slash + 1))
  const address = ipv4ToInt(normalized)
  const base = ipv4ToInt(cidr.slice(0, slash))
  if (prefix === 0) return true
  const mask = (0xFFFFFFFF << (32 - prefix)) >>> 0
  return ((address & mask) >>> 0) === ((base & mask) >>> 0)
}

/** The facts one anonymous-mint decision reads. */
export interface AnonymousSourceFacts {
  /** The socket's remote address, verbatim; absent for an in-process request. */
  readonly remoteAddress: string | null | undefined
  /** The request's own authority, parsed from its Host header. */
  readonly hostUrl: URL | undefined
  /** The deployment's declared authorities. */
  readonly trustedHosts: readonly string[]
  /** The deployment's admitted source blocks. */
  readonly ranges: readonly string[]
  /** The listener's own bind address, accepted on any port. */
  readonly bindHost?: string | undefined
}

/**
 * Whether the request's source may receive an anonymous browser session.
 *
 * The rule is deliberately strict, and the strictness is the point: the
 * anonymous branch mints a cookie that can run shell commands and read every
 * file this process can, so it is granted only to a source this deployment
 * names — the loopback interface, or an explicitly declared source block.
 *
 * A loopback source is not enough on its own: a request that claims a remote
 * authority while arriving over loopback is a proxy hop, and the claimed
 * authority decides which cookie the browser will hold. So the claimed
 * authority must be loopback too, or a declared one.
 *
 * A source inside a declared block is granted the same treatment: its own
 * authority must be one the Host fence already accepted.
 * @param facts - the source, the claimed authority, and the deployment policy.
 * @returns true only when the anonymous mint may happen.
 */
export function isAnonymousSourceTrusted(facts: AnonymousSourceFacts): boolean {
  const { remoteAddress, hostUrl, trustedHosts, ranges } = facts
  // Fail closed: an in-process request (no socket fact) is not a browser.
  if (hostUrl === undefined) return false
  const address = normalizeSourceAddress(remoteAddress)
  if (address === null) return false
  const hostIsLoopback = isLoopbackHostname(hostUrl.hostname)
  const hostIsDeclared = isTrustedAuthority(hostUrl, trustedHosts, 'http:')
    || isBindAddressAuthority(hostUrl, facts.bindHost)
  if (isLoopbackAddress(address)) {
    if (hostIsLoopback) return true
    // A declared loopback authority (an extra local port, say) is still local.
    return trustedHosts.some((entry) => {
      const entryUrl = parseAuthority(entry)
      return entryUrl !== undefined
        && isLoopbackHostname(entryUrl.hostname)
        && isTrustedAuthority(hostUrl, [entry], 'http:')
    })
  }
  if (ranges.length === 0) return false
  if (!ranges.some(range => addressInCidr(address, range))) return false
  return hostIsLoopback || hostIsDeclared
}

/**
 * Parse a request's own authority from its Host header.
 * @param request - Node HTTP or Fetch request facts (headers).
 * @param protocol - listener protocol for default Host ports.
 * @returns the parsed authority, or undefined when the header is absent or unparsable.
 */
export function parseHostAuthority(
  request: ConnectionTrustRequest,
  protocol: 'http:' | 'https:' = 'http:',
): URL | undefined {
  const host = header(request.headers, 'host')
  if (host === undefined) return undefined
  return parseAuthority(host, protocol)
}

/**
 * Read the source address a request arrived on, when the carrier published one.
 * @param request - the request object carrying the carrier's source fact.
 * @returns the address text, or null when the carrier published none.
 */
export function readRemoteAddress(request: unknown): string | null {
  const value = (request as { [REMOTE_ADDRESS]?: unknown } | null | undefined)?.[REMOTE_ADDRESS]
  return typeof value === 'string' ? value : null
}

function isSameAuthorityOrigin(origin: string, host: string): boolean {
  let originUrl: URL
  try {
    originUrl = new URL(origin)
  } catch {
    return false
  }
  // Only http(s) can name this listener: the opaque `null` already threw above,
  // and every other scheme (file:, ftp:) fails here rather than matching by
  // hostname alone.
  const scheme = originUrl.protocol === 'https:' ? 'https:'
    : originUrl.protocol === 'http:' ? 'http:'
      : undefined
  if (scheme === undefined) return false
  const hostUrl = parseAuthority(host, scheme)
  return hostUrl !== undefined && originUrl.host === hostUrl.host
}
