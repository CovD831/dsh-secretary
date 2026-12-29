#!/usr/bin/env node
/** 零依赖独立多设备中继中心入口（仅依赖 Node 内置模块，可直接单文件部署至香港等公网 VPS）。 */
import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createRelayHubServer } from './server/relay-hub.ts'

export interface StandaloneRelayArgs {
  readonly port: number
  readonly host: string
  readonly relayKey?: string
  readonly webDir?: string
  readonly tlsCertPath?: string
  readonly tlsKeyPath?: string
  readonly dataDir?: string
  readonly help: boolean
}

export function parseStandaloneRelayArgs(argv: readonly string[], env: NodeJS.ProcessEnv = process.env): StandaloneRelayArgs {
  let portRaw = env['DSH_RELAY_PORT'] ?? '8780'
  let host = env['DSH_RELAY_HOST']?.trim() || '0.0.0.0'
  let relayKey = env['DSH_RELAY_KEY']?.trim() || undefined
  let webDir = env['DSH_RELAY_WEB_DIR']?.trim() || undefined
  let tlsCertPath = env['DSH_RELAY_TLS_CERT']?.trim() || undefined
  let tlsKeyPath = env['DSH_RELAY_TLS_KEY']?.trim() || undefined
  let dataDir = env['DSH_RELAY_DATA_DIR']?.trim() || undefined
  let help = false

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '-h' || arg === '--help') { help = true; continue }
    const takeVal = (flag: string): string | undefined => {
      if (arg.startsWith(`${flag}=`)) return arg.slice(flag.length + 1)
      if (arg === flag && i + 1 < argv.length) return argv[++i]
      return undefined
    }
    const vPort = takeVal('--port'); if (vPort !== undefined) { portRaw = vPort; continue }
    const vHost = takeVal('--host'); if (vHost !== undefined) { host = vHost.trim() || host; continue }
    const vKey = takeVal('--relay-key'); if (vKey !== undefined) { relayKey = vKey.trim() || undefined; continue }
    const vWeb = takeVal('--web-dir'); if (vWeb !== undefined) { webDir = vWeb.trim() || undefined; continue }
    const vCert = takeVal('--tls-cert'); if (vCert !== undefined) { tlsCertPath = vCert.trim() || undefined; continue }
    const vTlsKey = takeVal('--tls-key'); if (vTlsKey !== undefined) { tlsKeyPath = vTlsKey.trim() || undefined; continue }
    const vData = takeVal('--data-dir'); if (vData !== undefined) { dataDir = vData.trim() || undefined; continue }
  }

  const parsedPort = Number(portRaw)
  const port = Number.isInteger(parsedPort) && parsedPort >= 0 && parsedPort <= 65535 ? parsedPort : 8780
  return {
    port,
    host,
    help,
    ...(relayKey ? { relayKey } : {}),
    ...(webDir ? { webDir } : {}),
    ...(tlsCertPath ? { tlsCertPath } : {}),
    ...(tlsKeyPath ? { tlsKeyPath } : {}),
    ...(dataDir ? { dataDir } : {}),
  }
}

async function main(argv: readonly string[]): Promise<void> {
  const opts = parseStandaloneRelayArgs(argv)
  if (opts.help) {
    console.log('用法: node relay.js [--port=8780] [--host=0.0.0.0] [--relay-key=<secret>] [--web-dir=<dir>] [--data-dir=<dir>] [--tls-cert=<pem>] [--tls-key=<pem>]')
    return
  }
  const tls = Boolean(opts.tlsCertPath && opts.tlsKeyPath)
  const hub = createRelayHubServer({
    ...(opts.relayKey ? { enrollKey: opts.relayKey } : {}),
    ...(opts.webDir ? { webDir: opts.webDir } : {}),
    ...(opts.tlsCertPath ? { tlsCertPath: opts.tlsCertPath } : {}),
    ...(opts.tlsKeyPath ? { tlsKeyPath: opts.tlsKeyPath } : {}),
    ...(opts.dataDir ? { dataDir: opts.dataDir } : {}),
  })
  const bound = await hub.start(opts.port, opts.host)
  const displayHost = opts.host === '0.0.0.0' || opts.host === '::' ? '127.0.0.1' : opts.host
  const url = `${tls ? 'https' : 'http'}://${displayHost}:${bound}`
  console.log(JSON.stringify({ ok: true, isRelayHub: true, tls, host: opts.host, port: bound, url }))
  console.error(`dsh-relay 已启动 (${tls ? 'TLS' : 'HTTP'}): ${opts.host}:${bound}`)
  const stop = async () => { await hub.close(); process.exit(0) }
  process.once('SIGINT', () => { void stop() })
  process.once('SIGTERM', () => { void stop() })
}

const isDirectRun = (() => {
  try { return Boolean(process.argv[1]) && realpathSync(process.argv[1]!) === realpathSync(fileURLToPath(import.meta.url)) }
  catch { return false }
})()

if (isDirectRun) {
  main(process.argv.slice(2)).catch(err => {
    console.error(err instanceof Error ? err.message : String(err))
    process.exit(1)
  })
}
