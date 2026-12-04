#!/usr/bin/env node
/** v3 极薄后端调试与验收 CLI：直接对接本地 HTTP+SSE 后台，验证对话、双轨任务、审批、模块与评估器。 */
import { homedir } from 'node:os'
import { join } from 'node:path'
import { SecretaryHost } from './runtime/secretary-host.ts'
import { SecretaryHttpServer } from './server/http-server.ts'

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

async function runCli(argv: readonly string[]): Promise<void> {
  const [cmd = 'help', ...rest] = argv
  if (cmd === 'serve') {
    const portArg = rest.find(a => a.startsWith('--port='))?.slice(7)
    const dirArg = rest.find(a => a.startsWith('--state-dir='))?.slice(12)
    const port = portArg ? Number(portArg) : DEFAULT_PORT
    const stateDir = dirArg ?? DEFAULT_STATE_DIR
    const host = await SecretaryHost.create({ stateDir })
    const server = new SecretaryHttpServer({ host })
    const bound = await server.start(port)
    console.log(JSON.stringify({ ok: true, url: `http://127.0.0.1:${bound}`, stateDir }))
    const stop = async () => { await server.close(); await host.close(); process.exit(0) }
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
  if (cmd === 'modules') { console.log(JSON.stringify(await api('GET', '/api/modules'), null, 2)); return }
  if (cmd === 'eval') { console.log(JSON.stringify(await api('GET', '/api/eval/ledger'), null, 2)); return }

  console.log([
    'secretary CLI (v3 backend)',
    '  serve [--port=4330] [--state-dir=<dir>]   启动本地回环 HTTP+SSE 后端',
    '  chat "<text>"                             向秘书发消息',
    '  feed | tasks | trace <taskId>             查看对话流、任务与无损轨迹',
    '  rulings | approve <id> | reject <id>      处理挂起审批与决策卡',
    '  modules | eval                            查看已挂模块与在线评估账单',
  ].join('\n'))
}

runCli(process.argv.slice(2)).catch(err => {
  console.error(err instanceof Error ? err.message : String(err))
  process.exit(1)
})
