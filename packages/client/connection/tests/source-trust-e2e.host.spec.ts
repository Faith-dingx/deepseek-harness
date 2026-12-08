/**
 * The source fence over real sockets: a client on this machine's LAN address
 * that forges a loopback Host must not receive the免登录 browser session,
 * while the local browser over loopback keeps it.
 *
 * The composition is the real one — the webserver's fallback seat, the SPA
 * dist server, and Connection's browser authentication — so the socket's
 * source address reaches the trust decision the way it does in production.
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { networkInterfaces, tmpdir } from 'node:os'
import { join } from 'node:path'
import { request as httpRequest } from 'node:http'
import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import HttpServer from '@deepseek-ai/dsh-host-webserver'
import * as FrontendStatic from '@deepseek-ai/dsh-host-frontend-static'
import { apply, inject, type ConnectionConfig } from '../src/index.ts'
import { provideBrowserCredentials } from './browser-credentials.ts'

/** One answer of the index request. */
interface Answer {
  status: number
  setCookie: string | undefined
}

/** The first non-loopback IPv4 address of this machine, if it has one. */
function lanAddress(): string | undefined {
  for (const addresses of Object.values(networkInterfaces())) {
    for (const address of addresses ?? []) {
      if (address.family === 'IPv4' && !address.internal) return address.address
    }
  }
  return undefined
}

/** GET one path against a running server, with the Host header written by hand. */
function get(
  connectHost: string,
  port: number,
  path: string,
  host: string,
): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const request = httpRequest({ host: connectHost, port, path, headers: { host } }, (response) => {
      const setCookie = response.headers['set-cookie']
      response.resume()
      response.on('end', () => resolve({
        status: response.statusCode ?? 0,
        setCookie: Array.isArray(setCookie) ? setCookie[0] : setCookie,
      }))
    })
    request.on('error', reject)
    request.end()
  })
}

/** Boot the webserver, Connection, and the SPA dist server on one address. */
async function boot(host: string, config?: ConnectionConfig): Promise<{
  port: number
  connection: { authenticatedUrl: (base: string) => string }
  dispose: () => Promise<void>
}> {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-source-trust-e2e-'))
  const distIndex = join(dir, 'index.html')
  writeFileSync(distIndex, '<head></head><body>shell</body>')
  const ctx = new Context()
  provideBrowserCredentials(ctx)
  await ctx.plugin(HttpServer, { host, port: 0 })
  await ctx.plugin({ inject: [...inject], apply }, config)
  await ctx.plugin({
    name: FrontendStatic.name,
    inject: ['webServer', 'connection'],
    apply: FrontendStatic.apply,
  }, { distIndex })
  const port = ctx.get('webServer').port
  if (port === undefined) throw new Error('source-trust e2e: the listener has not bound a port')
  return {
    port,
    connection: ctx.get('connection'),
    dispose: async () => {
      await ctx.fiber.dispose()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

describe('the source fence over real sockets', () => {
  it('keeps the loopback browser session and refuses a LAN client that forges a loopback Host', { timeout: 60_000 }, async () => {
    const local = await boot('127.0.0.1')
    try {
      const answer = await get('127.0.0.1', local.port, '/', '127.0.0.1:3080')
      expect(answer.status).toBe(303)
      expect(answer.setCookie).toBeDefined()
    } finally {
      await local.dispose()
    }

    const lan = lanAddress()
    if (lan === undefined) return
    const remote = await boot(lan)
    try {
      // The proof of concept, closed: the Host header claims loopback, but the
      // socket comes from this machine's LAN address.
      const forged = await get(lan, remote.port, '/', '127.0.0.1:3080')
      expect(forged.status).toBe(401)
      expect(forged.setCookie).toBeUndefined()

      // The process's own token still authorizes the exchange wherever it
      // travels: the source fence governs anonymous sessions, not credentials.
      const token = new URL(remote.connection.authenticatedUrl('http://127.0.0.1:3080')).search
      const exchanged = await get(lan, remote.port, `/${token}`, '127.0.0.1:3080')
      expect(exchanged.status).toBe(303)
      expect(exchanged.setCookie).toBeDefined()

      // A wrong token authorizes nothing.
      const wrong = await get(lan, remote.port, '/?token=not-the-token', '127.0.0.1:3080')
      expect(wrong.status).toBe(401)
      expect(wrong.setCookie).toBeUndefined()
    } finally {
      await remote.dispose()
    }
  })

  it('opens the anonymous session for a declared source block', { timeout: 60_000 }, async () => {
    const lan = lanAddress()
    if (lan === undefined) return
    const remote = await boot(lan, { trustedSourceCidrs: ['10.0.0.0/8'] })
    try {
      const granted = await get(lan, remote.port, '/', '127.0.0.1:3080')
      expect(granted.status).toBe(303)
      expect(granted.setCookie).toBeDefined()
    } finally {
      await remote.dispose()
    }
  })
})
