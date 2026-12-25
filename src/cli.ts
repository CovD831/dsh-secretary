#!/usr/bin/env node
/** v3 极薄后端调试与验收 CLI：直接对接本地 HTTP+SSE 后台，验证对话、双轨任务、审批、模块与评估器。 */
import { realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runCleanCli } from './cli-clean.ts'
import { getDaemonStatus, openBrowserUrl, readDaemonLogs, startDaemon, stopDaemon } from './cli-daemon.ts'
import { runDoctorChecks } from './runtime/doctor.ts'
import { createBackendApp } from './server/app.ts'
import { createRelayHubServer } from './server/relay-hub.ts'
import { runWorkspacesGc } from './server/workspace-extras.ts'

const DEFAULT_PORT = Number(process.env['SECRETARY_PORT'] ?? 4330)
const DEFAULT_URL = process.env['SECRETARY_URL'] ?? `http://127.0.0.1:${DEFAULT_PORT}`
const DEFAULT_STATE_DIR = process.env['SECRETARY_STATE_DIR'] ?? join(homedir(), '.dsh-secretary-v3')

async function api(method: string, path: string, body?: unknown): Promise<unknown> {
  const res = await fetch(`${DEFAULT_URL.replace(/\/+$/, '')}${path}`, {
    method,
    headers: body !== undefined ? { 'content-type': 'application/json' } : {},
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })
  const text = await res.text()
  const parsed = text ? JSON.parse(text) : {}
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${JSON.stringify(parsed)}`)
  return parsed
}

export interface ParsedCliFlags {
  readonly port?: number
  readonly stateDir?: string
  readonly modDirs: string[]
  readonly lines?: number
  readonly open: boolean
  readonly mobile: boolean
  readonly noBuiltinDeposits: boolean
  readonly host?: string
  readonly relay?: string
  readonly relayKey?: string
  readonly webDir?: string
  readonly tlsCert?: string
  readonly tlsKey?: string
  readonly nodeName?: string
  readonly tunnel?: string
  readonly tier?: string
  readonly days?: number
  readonly apply?: boolean
  readonly includeExternal?: boolean
  readonly confirmExternal?: boolean
  readonly vacuum?: boolean
  readonly positionals: string[]
}

export function parseCliFlags(rest: readonly string[]): ParsedCliFlags {
  const modDirs: string[] = []
  const positionals: string[] = []
  let port: number | undefined, stateDir: string | undefined, lines: number | undefined, days: number | undefined
  let host: string | undefined, relay: string | undefined, relayKey: string | undefined, webDir: string | undefined, tlsCert: string | undefined, tlsKey: string | undefined, nodeName: string | undefined, tunnel: string | undefined, tier: string | undefined
  let open = false, mobile = false, noBuiltinDeposits = false, apply = false, includeExternal = false, confirmExternal = false, vacuum = false
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!
    const takeVal = (flag: string): string | undefined => {
      if (arg.startsWith(`${flag}=`)) return arg.slice(flag.length + 1)
      if (arg === flag && i + 1 < rest.length) return rest[++i]
      return undefined
    }
    const vPort = takeVal('--port'); if (vPort !== undefined) { port = Number(vPort); continue }
    const vDir = takeVal('--state-dir'); if (vDir !== undefined) { stateDir = vDir; continue }
    const vMod = takeVal('--modules-dir'); if (vMod !== undefined) { if (vMod) modDirs.push(vMod); continue }
    const vLines = takeVal('--lines'); if (vLines !== undefined) { lines = Number(vLines); continue }
    const vHost = takeVal('--host'); if (vHost !== undefined) { host = vHost; continue }
    const vRelay = takeVal('--relay'); if (vRelay !== undefined) { relay = vRelay; continue }
    const vRelayKey = takeVal('--relay-key'); if (vRelayKey !== undefined) { relayKey = vRelayKey; continue }
    const vWebDir = takeVal('--web-dir'); if (vWebDir !== undefined) { webDir = vWebDir; continue }
    const vTlsCert = takeVal('--tls-cert'); if (vTlsCert !== undefined) { tlsCert = vTlsCert; continue }
    const vTlsKey = takeVal('--tls-key'); if (vTlsKey !== undefined) { tlsKey = vTlsKey; continue }
    const vNode = takeVal('--node-name'); if (vNode !== undefined) { nodeName = vNode; continue }
    const vTunnel = takeVal('--tunnel'); if (vTunnel !== undefined) { tunnel = vTunnel; continue }
    const vTier = takeVal('--tier'); if (vTier !== undefined) { tier = vTier; continue }
    const vDays = takeVal('--days'); if (vDays !== undefined) { days = Number(vDays); continue }
    if (arg === '--open') { open = true; continue }
    if (arg === '--mobile') { mobile = true; continue }
    if (arg === '--no-builtin-deposits') { noBuiltinDeposits = true; continue }
    if (arg === '--apply') { apply = true; continue }
    if (arg === '--include-external') { includeExternal = true; continue }
    if (arg === '--confirm-external') { confirmExternal = true; continue }
    if (arg === '--vacuum') { vacuum = true; continue }
    positionals.push(arg)
  }
  return {
    port, stateDir, modDirs, lines, open, mobile, noBuiltinDeposits, positionals,
    ...(days !== undefined ? { days } : {}),
    ...(apply ? { apply } : {}),
    ...(includeExternal ? { includeExternal } : {}),
    ...(confirmExternal ? { confirmExternal } : {}),
    ...(vacuum ? { vacuum } : {}),
    ...(host !== undefined ? { host } : {}),
    ...(relay !== undefined ? { relay } : {}),
    ...(relayKey !== undefined ? { relayKey } : {}),
    ...(webDir !== undefined ? { webDir } : {}),
    ...(tlsCert !== undefined ? { tlsCert } : {}),
    ...(tlsKey !== undefined ? { tlsKey } : {}),
    ...(nodeName !== undefined ? { nodeName } : {}),
    ...(tunnel !== undefined ? { tunnel } : {}),
    ...(tier !== undefined ? { tier } : {}),
  }
}

async function runCli(argv: readonly string[]): Promise<void> {
  const [cmd = 'help', ...rest] = argv
  const flags = parseCliFlags(rest)
  const modDirs = flags.modDirs
  const shouldOpen = flags.open
  const port = flags.port !== undefined && Number.isFinite(flags.port) ? flags.port : DEFAULT_PORT
  const stateDir = flags.stateDir ?? DEFAULT_STATE_DIR

  if (cmd === 'start') {
    const cliScript = fileURLToPath(import.meta.url)
    console.log(JSON.stringify(await startDaemon({
      cliScript, stateDir, port, modDirs, open: shouldOpen, mobile: flags.mobile,
      ...(flags.relay ? { relay: flags.relay } : {}),
      ...(flags.relayKey ? { relayKey: flags.relayKey } : {}),
      ...(flags.nodeName ? { nodeName: flags.nodeName } : {}),
      ...(flags.tunnel ? { tunnel: flags.tunnel } : {}),
    }), null, 2))
    return
  }
  if (cmd === 'stop') { console.log(JSON.stringify(await stopDaemon(stateDir), null, 2)); return }
  if (cmd === 'status') { console.log(JSON.stringify(await getDaemonStatus(stateDir), null, 2)); return }
  if (cmd === 'doctor') {
    const rawTier = (flags.tier ?? flags.positionals[0] ?? 'static').trim()
    if (rawTier !== 'static' && rawTier !== 'connect') throw new Error('用法: secretary doctor [--tier=static|connect]')
    const depositsDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'deposits')
    const daemonUrl = flags.port !== undefined && Number.isFinite(flags.port) ? `http://127.0.0.1:${port}` : DEFAULT_URL
    const rep = await runDoctorChecks({ tier: rawTier, stateDir, daemonUrl, depositsDir })
    console.log(JSON.stringify(rep, null, 2))
    if (!rep.ok) process.exit(1)
    return
  }
  if (cmd === 'clean') {
    const out = await runCleanCli({
      stateDir, apply: Boolean(flags.apply), includeExternal: Boolean(flags.includeExternal),
      confirmExternal: Boolean(flags.confirmExternal), vacuum: Boolean(flags.vacuum),
      ...(flags.days !== undefined && Number.isFinite(flags.days) ? { days: flags.days } : {}),
    })
    if (out.exitCode !== 0) process.exit(out.exitCode)
    return
  }
  if (cmd === 'logs') {
    const n = flags.lines ?? 40
    console.log(readDaemonLogs(stateDir, Number.isFinite(n) ? n : 40))
    return
  }
  if (cmd === 'relay') {
    const relayPort = flags.port !== undefined && Number.isFinite(flags.port) ? flags.port : 8780
    const relayHost = flags.host?.trim() || '0.0.0.0'
    const tls = Boolean(flags.tlsCert?.trim() && flags.tlsKey?.trim())
    const hub = createRelayHubServer({
      ...(flags.relayKey ? { enrollKey: flags.relayKey } : {}),
      ...(flags.webDir ? { webDir: flags.webDir } : {}),
      ...(flags.tlsCert ? { tlsCertPath: flags.tlsCert } : {}),
      ...(flags.tlsKey ? { tlsKeyPath: flags.tlsKey } : {}),
    })
    const bound = await hub.start(relayPort, relayHost)
    const url = `${tls ? 'https' : 'http'}://${relayHost === '0.0.0.0' ? '127.0.0.1' : relayHost}:${bound}`
    console.log(JSON.stringify({ ok: true, isRelayHub: true, tls, host: relayHost, port: bound, url }))
    console.error(`dsh-secretary relay hub 已启动: ${relayHost}:${bound}`)
    const stop = async () => { await hub.close(); process.exit(0) }
    process.once('SIGINT', () => { void stop() })
    process.once('SIGTERM', () => { void stop() })
    return
  }
  if (cmd === 'serve') {
    const app = await createBackendApp({ stateDir, ...(modDirs.length ? { moduleDirs: modDirs } : {}), includeBuiltinDeposits: !flags.noBuiltinDeposits })
    if (flags.mobile) app.mobileAuth.setEnabled(true)
    if (flags.nodeName?.trim()) app.mobileAuth.setNodeName(flags.nodeName)
    const bound = await app.start(port)
    if (flags.relay?.trim()) {
      await app.mobileWan.configureRelay(bound, {
        enabled: true, relayUrl: flags.relay,
        ...(flags.relayKey ? { relayKey: flags.relayKey } : {}),
      })
    }
    if (flags.tunnel === 'quick') {
      await app.mobileWan.configureTunnel(bound, { mode: 'quick' })
    }
    void runWorkspacesGc(app.host, {
      activeWorkDirs: () => app.threads.list({ includeArchived: false }).map(t => t.workDir),
    }).catch(() => undefined)
    const url = `http://127.0.0.1:${bound}`
    console.log(JSON.stringify({ ok: true, url, stateDir, modules: app.modules.list().length, node: app.mobileAuth.getNodeIdentity() }))
    console.error(`dsh-secretary v3 已启动: ${url}`)
    if (shouldOpen) openBrowserUrl(url)
    const stop = async () => { await app.close(); process.exit(0) }
    process.once('SIGINT', () => { void stop() })
    process.once('SIGTERM', () => { void stop() })
    return
  }

  if (cmd === 'chat') {
    const text = rest.join(' ').trim()
    if (!text) throw new Error('用法: secretary chat "<消息>"')
    console.log(JSON.stringify(await api('POST', '/api/chat', { text }), null, 2))
    return
  }
  if (cmd === 'feed') { console.log(JSON.stringify(await api('GET', '/api/feed'), null, 2)); return }
  if (cmd === 'tasks') { console.log(JSON.stringify(await api('GET', '/api/tasks'), null, 2)); return }
  if (cmd === 'trace') {
    const id = rest[0]
    if (!id) throw new Error('用法: secretary trace <taskId>')
    console.log(JSON.stringify(await api('GET', `/api/tasks/${encodeURIComponent(id)}/trace`), null, 2))
    return
  }
  if (cmd === 'rulings') { console.log(JSON.stringify(await api('GET', '/api/rulings?status=pending'), null, 2)); return }
  if (cmd === 'approve' || cmd === 'reject') {
    const [id, ...noteParts] = rest
    if (!id) throw new Error(`用法: secretary ${cmd} <rulingId> [附言]`)
    console.log(JSON.stringify(await api('POST', `/api/rulings/${encodeURIComponent(id)}`, { decision: cmd, ...(noteParts.length ? { note: noteParts.join(' ') } : {}) }), null, 2))
    return
  }
  if (cmd === 'modules') {
    if (rest[0] === 'reload') { console.log(JSON.stringify(await api('POST', '/api/modules/reload'), null, 2)); return }
    if (rest[0] === 'stage' && rest[1] && rest[2]) {
      console.log(JSON.stringify(await api('POST', `/api/modules/${encodeURIComponent(rest[1])}/stage`, { stage: rest[2] }), null, 2))
      return
    }
    console.log(JSON.stringify(await api('GET', '/api/modules'), null, 2))
    return
  }
  if (cmd === 'eval') {
    if (rest[0] === 'cases') { console.log(JSON.stringify(await api('GET', '/api/eval/cases'), null, 2)); return }
    if (rest[0] === 'replay' && rest[1]) {
      console.log(JSON.stringify(await api('POST', '/api/eval/replay', { moduleId: rest[1] }), null, 2))
      return
    }
    if (rest[0] === 'capture' && rest[1]) {
      const expected = rest[2] === 'defect' ? 'defect' : 'clean'
      console.log(JSON.stringify(await api('POST', '/api/eval/capture', { taskId: rest[1], expected }), null, 2))
      return
    }
    console.log(JSON.stringify(await api('GET', '/api/eval/ledger'), null, 2))
    return
  }

  console.log([
    'secretary CLI (v3 backend)',
    '  start | stop | status | logs [--port=4330] [--state-dir=<dir>] [--open] [--mobile] [--relay=<url>] [--tunnel=quick]  后台常驻启停与日志',
    '  doctor [--tier=static|connect] [--state-dir=<dir>]             只读两档健康自检（零副作用/零计费）',
    '  clean [--state-dir=<dir>] [--days=<N>] [--apply] [--vacuum] [--include-external --confirm-external]  存储卫生扫描与受控清理',
    '  serve [--port=4330] [--state-dir=<dir>] [--open] [--mobile] [--relay=<url>] [--relay-key=<k>] [--node-name=<n>] [--tunnel=quick]  前台启动',
    '  relay [--port=8780] [--host=0.0.0.0] [--relay-key=<secret>] [--web-dir=<dir>] [--tls-cert=<pem>] [--tls-key=<pem>]  启动多设备公网中继中心 (Relay Hub)',
    '  chat "<text>"                                                  向秘书发消息',
    '  feed | tasks | trace <taskId>                                  查看对话流、任务与无损轨迹',
    '  rulings | approve <id> | reject <id>                           处理挂起审批与决策卡',
    '  modules [reload | stage <id> <stage>]                          管理三档热插拔模块',
    '  eval [cases | capture <taskId> [clean|defect] | replay <id>]   查看在线账本、采集与配对回放',
  ].join('\n'))
}

const isDirectRun = (() => {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]!) === realpathSync(fileURLToPath(import.meta.url))
  } catch { return false }
})()

if (isDirectRun) {
  runCli(process.argv.slice(2)).catch(err => {
    console.error(err instanceof Error ? err.message : String(err))
    process.exit(1)
  })
}
