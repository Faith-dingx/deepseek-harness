/**
 * The web app's command-line provider: it parses the `dsh --profile web` flag
 * family (`--host`, `--port`, `--public-url`, `--trusted-host`, `--no-open`, TLS)
 * and its `--help` text, then provides the immutable values as
 * {@link WEB_STARTUP_SERVICE}. Ordinary rows inject that service before
 * reading it from lazy config.
 * @module @deepseek-ai/dsh-web-app/startup
 */

import { Command } from 'commander'
import type { Context } from '@deepseek-ai/cordis'
import { parseCmdline } from '@deepseek-ai/dsh-cmdline'
import { isWildcardHost, type TlsConfig } from '@deepseek-ai/dsh-host-webserver'
import { parsePublicUrl } from './public-url.ts'

/** Stable Cordis plugin name. */
export const name = 'web-startup'

/** Services required before the flags can be resolved. */
export const inject = ['cmdlineArgs']

/** Service provided by this ordinary plugin and injected by flag-configured rows. */
export const WEB_STARTUP_SERVICE = 'webStartup'

/** What the web rows read from {@link WEB_STARTUP_SERVICE}. */
export interface WebStartupValues {
  /** Whether this invocation opens the default browser after startup. */
  openBrowser: boolean
  /** `--host`, absent when the invocation did not name one. */
  host?: string
  /**
   * Whether a wildcard bind address is accepted. The listener refuses the
   * unspecified address by default; a deployment that knowingly exposes the
   * port on every interface turns this on.
   */
  allowWildcardHost: boolean
  /** `--port`, absent when the invocation did not name one. */
  port?: number
  /**
   * `--public-url`, absent when not specified: the advertised HTTP(S) root.
   * See [public deployments](../README.md#public-deployments).
   */
  publicUrl?: string
  /** Explicit `--trusted-host` authorities, in argument order. */
  trustedHosts: string[]
  /**
   * Explicit `--trusted-source` network blocks, in argument order. A source
   * inside one of them may receive an anonymous browser session; every other
   * remote source is refused the session even when it forges a loopback Host.
   */
  trustedSourceCidrs: string[]
  /** Server certificate chain and unencrypted private key supplied together. */
  tls?: TlsConfig
}

/** The web flag family, as commander parsed it. */
interface WebOptions {
  host?: string
  allowWildcardHost: boolean
  open: boolean
  port?: string
  publicUrl?: string
  trustedHost?: string[]
  trustedSource?: string[]
  tlsCert?: string
  tlsKey?: string
}

/**
 * Collect a repeatable source-block flag: every occurrence appends its
 * values, so the flag may be written once per block or once with several.
 * @param value - the block(s) this occurrence named.
 * @param previous - the blocks named by earlier occurrences.
 * @returns every block named so far, in argument order.
 */
function collectCidrs(value: string | string[], previous: string[]): string[] {
  return [...previous, ...(Array.isArray(value) ? value : [value])]
}

/**
 * Whether a text is an IPv4 CIDR block (`a.b.c.d/prefix`). The block decides
 * which sources may receive an anonymous browser session, so a malformed one
 * must fail the invocation loudly instead of silently admitting nothing (or
 * everything).
 * @param text - the configured value, verbatim.
 * @returns true only for a canonical IPv4 block.
 */
function isIpv4Cidr(text: string): boolean {
  const slash = text.indexOf('/')
  if (slash === -1) return false
  const address = text.slice(0, slash).split('.')
  const prefix = text.slice(slash + 1)
  if (address.length !== 4) return false
  if (!address.every(part => /^\d{1,3}$/.test(part) && Number(part) <= 255 && (part === '0' || !part.startsWith('0')))) return false
  return /^\d{1,2}$/.test(prefix) && Number(prefix) <= 32
}

/**
 * This app's command: its flags, its description, and its help text.
 * @returns a fresh program, so one process can parse more than once (tests).
 */
function webCommand(): Command {
  return new Command()
    .name('dsh --profile web')
    .description('Serve the DeepSeek Harness browser UI.')
    .helpOption('-h, --help', 'show this help')
    .option('--host <host>', 'bind address: one concrete IPv4 or IPv6 literal of a local interface; wildcard addresses are rejected')
    .option('--allow-wildcard-host', 'accept a wildcard bind address (0.0.0.0, ::), exposing the port on every interface', false)
    .option('--no-open', 'do not open the Web UI in the default browser')
    .option('--port <port>', 'listen port; pass 0 to let the OS pick a free one')
    .option('--public-url <url>', 'advertise this HTTP(S) root in the printed, opened, runtime-context, and DSH_WEB_URL forms; grants no trust')
    .option('--trusted-host <authority...>', 'extra authority the /api browser-trust fence accepts (host or host:port; repeatable)')
    .option('--trusted-source <cidr...>', 'source networks allowed to receive an anonymous browser session (IPv4 CIDR; repeatable)', collectCidrs, [])
    .option('--tls-cert <file>', 'PEM server certificate chain; requires --tls-key')
    .option('--tls-key <file>', 'unencrypted PEM private key; requires --tls-cert')
    .addHelpText('after', `
Examples:
  dsh --profile web                          serve on the composed host and port
  dsh --profile web --no-open                serve without opening a browser
  dsh --profile web --port 8080              serve on another port
  dsh --profile web --host 10.0.0.7          bind one local interface address
  dsh --profile web --public-url https://app.example/ui/ --trusted-host app.example
                                             advertise a prefix-stripping HTTPS proxy entry and admit its authority
  dsh --profile web --trusted-source 10.0.0.0/8 --trusted-source 100.64.0.0/10
                                             admit the anonymous browser session for these source networks
  dsh --profile web --tls-cert ./server-chain.pem --tls-key ./server-key.pem
                                             serve HTTPS with an existing certificate and key
`)
}

/**
 * Parse and provide the Web invocation as an ordinary Cordis service. The
 * command's action publishes the flags this invocation named. Invalid flags,
 * including an unpaired TLS certificate or key, are usage errors; rejection
 * and `--help` provide no service.
 * @param ctx - plugin context carrying the command line.
 */
export function apply(ctx: Context): void {
  const program = webCommand()
  program.action(() => {
    const options = program.opts<WebOptions>()
    if (options.host !== undefined && isWildcardHost(options.host) && options.allowWildcardHost !== true) {
      program.error(`error: --host ${options.host} is an unspecified (wildcard) address, which is not supported: binding every interface would expose remote code execution to the network; bind one concrete IPv4 or IPv6 address of a local interface instead, or pass --allow-wildcard-host to accept the exposure`)
    }
    if (options.port !== undefined && !/^\d+$/.test(options.port)) {
      program.error(`error: --port must be a number, got ${JSON.stringify(options.port)}`)
    }
    let tls: TlsConfig | undefined
    if (options.tlsCert !== undefined && options.tlsKey !== undefined) {
      tls = { certFile: options.tlsCert, keyFile: options.tlsKey }
    } else if (options.tlsCert !== undefined || options.tlsKey !== undefined) {
      program.error('error: --tls-cert and --tls-key must be supplied together')
    }
    if (options.publicUrl !== undefined) {
      try {
        parsePublicUrl(options.publicUrl, '--public-url')
      } catch (error) {
        program.error(`error: ${(error as Error).message}`)
      }
    }
    for (const cidr of options.trustedSource ?? []) {
      if (!isIpv4Cidr(cidr)) {
        program.error(`error: --trusted-source ${JSON.stringify(cidr)} is not an IPv4 CIDR block (a.b.c.d/prefix)`)
      }
    }
    ctx.provide(WEB_STARTUP_SERVICE, {
      openBrowser: options.open,
      allowWildcardHost: options.allowWildcardHost,
      ...options.host !== undefined && { host: options.host },
      ...options.port !== undefined && { port: Number(options.port) },
      ...options.publicUrl !== undefined && { publicUrl: options.publicUrl },
      ...tls !== undefined && { tls },
      trustedHosts: options.trustedHost ?? [],
      trustedSourceCidrs: options.trustedSource ?? [],
    } satisfies WebStartupValues)
  })
  parseCmdline(ctx, program)
}
