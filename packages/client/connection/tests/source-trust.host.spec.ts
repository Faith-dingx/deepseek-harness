/**
 * Behavior of the source-binding fence: the anonymous browser-session mint is
 * granted to the loopback interface and to declared source blocks only, never
 * to a request that merely forges a loopback Host.
 */

import { describe, expect, it } from 'vitest'
import {
  addressInCidr,
  assertTrustedSourceCidr,
  isAnonymousSourceTrusted,
  isLoopbackAddress,
  normalizeSourceAddress,
  type AnonymousSourceFacts,
} from '../src/api-request-trust.ts'

/** The authority a request claims, parsed as the Host fence parses it. */
function host(authority: string): URL {
  return new URL(`http://${authority}`)
}

/** One decision, with the deployment policy spelled out. */
function decide(
  remoteAddress: string | null | undefined,
  hostUrl: URL | undefined,
  trustedHosts: readonly string[] = [],
  ranges: readonly string[] = [],
): boolean {
  const facts: AnonymousSourceFacts = { remoteAddress, hostUrl, trustedHosts, ranges }
  return isAnonymousSourceTrusted(facts)
}

describe('normalizeSourceAddress', () => {
  it('folds the spellings one socket address arrives in onto one text', () => {
    expect(normalizeSourceAddress('127.0.0.1')).toBe('127.0.0.1')
    expect(normalizeSourceAddress('::1')).toBe('::1')
    expect(normalizeSourceAddress('FE80::1%eth0')).toBe('fe80::1')
    // An IPv4 peer on a dual-stack listener arrives mapped; the mapping names
    // the IPv4 address, not a distinct IPv6 host.
    expect(normalizeSourceAddress('::ffff:127.0.0.1')).toBe('127.0.0.1')
    expect(normalizeSourceAddress('::FFFF:10.10.10.50')).toBe('10.10.10.50')
    expect(normalizeSourceAddress('[::1]')).toBe('::1')
  })

  it('refuses anything that is not an address', () => {
    for (const raw of ['', '   ', 'not-an-address', '10.10.10', '10.10.10.999', '010.1.1.1', 'example.com']) {
      expect(normalizeSourceAddress(raw), raw).toBeNull()
    }
    expect(normalizeSourceAddress(undefined)).toBeNull()
    expect(normalizeSourceAddress(null)).toBeNull()
  })
})

describe('isLoopbackAddress', () => {
  it('names the loopback interface in every spelling', () => {
    for (const raw of ['127.0.0.1', '127.8.9.10', '::1', '::ffff:127.0.0.1', '[::1]']) {
      expect(isLoopbackAddress(raw), raw).toBe(true)
    }
  })

  it('names nothing else', () => {
    for (const raw of ['10.10.10.50', '128.0.0.1', '8.8.8.8', '::2', '::ffff:8.8.8.8', 'not-an-address']) {
      expect(isLoopbackAddress(raw), raw).toBe(false)
    }
  })
})

describe('addressInCidr', () => {
  it('places an address by prefix, exactly', () => {
    expect(addressInCidr('10.10.10.50', '10.10.10.0/24')).toBe(true)
    expect(addressInCidr('10.10.11.1', '10.10.10.0/24')).toBe(false)
    expect(addressInCidr('10.10.10.50', '10.10.10.0/26')).toBe(true)
    expect(addressInCidr('10.10.10.70', '10.10.10.0/26')).toBe(false)
    expect(addressInCidr('100.67.219.105', '100.64.0.0/10')).toBe(true)
    expect(addressInCidr('100.128.0.1', '100.64.0.0/10')).toBe(false)
    expect(addressInCidr('10.10.10.50', '10.10.10.50/32')).toBe(true)
    expect(addressInCidr('10.10.10.51', '10.10.10.50/32')).toBe(false)
    expect(addressInCidr('10.10.10.50', '0.0.0.0/0')).toBe(true)
  })

  it('matches an IPv6 or malformed address against nothing', () => {
    expect(addressInCidr('::1', '10.10.10.0/24')).toBe(false)
    expect(addressInCidr('::ffff:10.10.10.50', '10.10.10.0/24')).toBe(true)
    expect(addressInCidr('10.10.10.50', '10.10.10.0/33')).toBe(false)
    expect(addressInCidr('10.10.10.50', '10.10.10/24')).toBe(false)
    expect(addressInCidr('10.10.10.50', '10.10.10.0')).toBe(false)
  })
})

describe('assertTrustedSourceCidr', () => {
  it('accepts IPv4 blocks and refuses everything else at the config boundary', () => {
    for (const cidr of ['10.10.10.0/24', '100.64.0.0/10', '10.0.0.1/32', '0.0.0.0/0']) {
      expect(() => { assertTrustedSourceCidr(cidr) }).not.toThrow()
    }
    for (const cidr of ['10.10.10.0/33', '10.10.10/24', '10.10.10.0', '10.10.10.0/24/8', 'not-a-cidr', '']) {
      expect(() => { assertTrustedSourceCidr(cidr) }).toThrow(/is not an IPv4 CIDR block/)
    }
  })
})

describe('isAnonymousSourceTrusted', () => {
  it('grants the loopback interface its own authorities', () => {
    expect(decide('127.0.0.1', host('127.0.0.1:3080'))).toBe(true)
    expect(decide('::1', host('[::1]:3080'))).toBe(true)
    expect(decide('::ffff:127.0.0.1', host('127.0.0.1:3080'))).toBe(true)
    // A declared local authority is still local.
    expect(decide('127.0.0.1', host('127.0.0.1:3081'), ['127.0.0.1:3081'])).toBe(true)
  })

  it('refuses a remote source that forges a loopback Host — the defect this fence closes', () => {
    // The proof of concept: a LAN client writes `Host: 127.0.0.1:3080` and
    // asks for the index. The Host fence accepts the claim (it is a loopback
    // authority); the source fence refuses the grant.
    expect(decide('10.10.10.50', host('127.0.0.1:3080'))).toBe(false)
    // Naming its own address does not help it either.
    expect(decide('10.10.10.50', host('10.10.10.9:3080'))).toBe(false)
  })

  it('refuses every source outside the loopback interface when no block is declared', () => {
    expect(decide('10.10.10.50', host('10.10.10.9:3080'), ['10.10.10.9'])).toBe(false)
    expect(decide('8.8.8.8', host('127.0.0.1:3080'))).toBe(false)
    expect(decide('8.8.8.8', host('8.8.8.8:3080'), ['8.8.8.8'])).toBe(false)
    expect(decide('::ffff:8.8.8.8', host('127.0.0.1:3080'))).toBe(false)
  })

  it('refuses a request with no source fact at all', () => {
    // An in-process request has no socket; the mint is for browsers.
    expect(decide(undefined, host('127.0.0.1:3080'))).toBe(false)
    expect(decide(null, host('127.0.0.1:3080'))).toBe(false)
    expect(decide('not-an-address', host('127.0.0.1:3080'))).toBe(false)
    // No authority to bind the grant to, either.
    expect(decide('127.0.0.1', undefined)).toBe(false)
  })

  it('grants a declared source block, and only against an authority the fence accepts', () => {
    expect(decide('10.10.10.50', host('10.10.10.9:3080'), ['10.10.10.9'], ['10.10.10.0/24'])).toBe(true)
    expect(decide('100.67.219.105', host('127.0.0.1:3080'), [], ['100.64.0.0/10'])).toBe(true)
    // A source inside the block still cannot claim an authority of its own.
    expect(decide('10.10.10.50', host('evil.example'), ['10.10.10.9'], ['10.10.10.0/24'])).toBe(false)
    // A source outside every block stays refused.
    expect(decide('10.10.11.50', host('10.10.10.9:3080'), ['10.10.10.9'], ['10.10.10.0/24'])).toBe(false)
  })

  it('accepts the listener\'s own bind address as the claimed authority', () => {
    const facts: AnonymousSourceFacts = {
      remoteAddress: '10.10.10.50',
      hostUrl: host('10.10.10.9:3080'),
      trustedHosts: [],
      ranges: ['10.10.10.0/24'],
      bindHost: '10.10.10.9',
    }
    expect(isAnonymousSourceTrusted(facts)).toBe(true)
  })
})
