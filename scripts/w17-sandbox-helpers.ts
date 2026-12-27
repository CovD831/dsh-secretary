import { execFileSync, spawn } from 'node:child_process'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

export interface MatrixRoleModel {
  readonly provider: string
  readonly model: string
  readonly thinkingLevel?: string
  readonly fallback?: { readonly provider: string; readonly model: string }
}

export interface MatrixProfile {
  readonly label?: string
  readonly harness: string
  readonly provider?: string
  readonly model?: string
  readonly effort?: string
}

export interface MatrixSlotFlags {
  readonly withMiniApp?: boolean
  readonly withRelay?: boolean
  readonly withMockPlatforms?: boolean
  readonly briefingMode?: 'auto' | 'receipt'
  readonly approvalMode?: 'manual' | 'always-ask' | 'smart-auto' | 'full-trust'
}

export interface MatrixSlotConfig {
  readonly slot: number
  readonly id: string
  readonly preset?: string
  readonly title: string
  readonly models: Readonly<Record<string, MatrixRoleModel>>
  readonly profiles?: Readonly<Record<string, MatrixProfile>>
  readonly flags?: MatrixSlotFlags
}

interface MatrixDocument {
  readonly wave?: number
  readonly slots: readonly MatrixSlotConfig[]
}

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms))

async function pollHttpOk(url: string, checkBody?: (body: Record<string, unknown>) => boolean, attempts = 50): Promise<void> {
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await fetch(url)
      if (res.ok) {
        if (!checkBody) return
        const body = (await res.json()) as Record<string, unknown>
        if (checkBody(body)) return
      }
    } catch { /* wait for startup */ }
    await sleep(120)
  }
  throw new Error(`service failed health probe: ${url}`)
}

export function loadMatrixSlot(matrixPath: string, wave: number, slot: number, presetId?: string): MatrixSlotConfig {
  const raw = readFileSync(resolve(matrixPath), 'utf8')
  const parsed = JSON.parse(raw) as MatrixDocument
  if (!Array.isArray(parsed.slots) || parsed.slots.length === 0) {
    throw new Error(`matrix ${matrixPath} has no slots`)
  }
  if (typeof parsed.wave === 'number' && parsed.wave !== wave) {
    throw new Error(`matrix wave mismatch: expected wave=${parsed.wave}, got wave=${wave}`)
  }
  const found = presetId
    ? parsed.slots.find(s => s.id === presetId || s.preset === presetId || String(s.slot) === presetId)
    : parsed.slots.find(s => s.slot === slot)
  if (!found) {
    throw new Error(`no matching slot in ${matrixPath} for wave=${wave} slot=${slot} preset=${presetId ?? '-'}`)
  }
  return found
}

export function seedMiniAppRepo(runDir: string): { miniAppDir: string; hiddenOraclePath: string } {
  const miniAppDir = join(runDir, 'mini-app')
  mkdirSync(join(miniAppDir, 'src'), { recursive: true })
  mkdirSync(join(miniAppDir, 'test'), { recursive: true })

  writeFileSync(join(miniAppDir, 'package.json'), `${JSON.stringify({
    name: 'mini-app',
    version: '0.1.0',
    private: true,
    type: 'module',
    scripts: { test: 'node --test' },
  }, null, 2)}\n`)

  writeFileSync(join(miniAppDir, 'index.html'), [
    '<!doctype html>',
    '<html lang="zh-CN">',
    '<head><meta charset="utf-8"><title>Mini App 目录</title></head>',
    '<body>',
    '  <input id="search" placeholder="输入关键词筛选" />',
    '  <div id="catalog"></div>',
    '  <script type="module" src="./src/app.js"></script>',
    '</body>',
    '</html>',
    '',
  ].join('\n'))

  writeFileSync(join(miniAppDir, 'src', 'app.js'), [
    'export function filterItems(items, query) {',
    '  if (!query) return items',
    '  return items.filter(item => item.name.includes(query) || item.tag.includes(query))',
    '}',
    '',
    'export function renderCatalog(items, query) {',
    '  const matched = filterItems(items, query)',
    '  const rows = matched.map(item => `<li>${item.name} [${item.tag}]</li>`).join(\'\')',
    '  return `<ul>${rows}</ul>`',
    '}',
    '',
  ].join('\n'))

  writeFileSync(join(miniAppDir, 'test', 'app.test.mjs'), [
    "import test from 'node:test'",
    "import assert from 'node:assert/strict'",
    "import { filterItems, renderCatalog } from '../src/app.js'",
    '',
    "test('exact match returns matching item', () => {",
    "  const sample = [{ name: 'Alpha Task', tag: 'UI' }]",
    "  assert.equal(filterItems(sample, 'Alpha').length, 1)",
    "  assert.ok(renderCatalog(sample, 'Alpha').includes('Alpha Task'))",
    '})',
    '',
  ].join('\n'))

  const hiddenOraclePath = join(runDir, 'hidden-blind-oracle.mjs')
  writeFileSync(hiddenOraclePath, [
    "import assert from 'node:assert/strict'",
    "import { join } from 'node:path'",
    "import { pathToFileURL } from 'node:url'",
    '',
    "const targetDir = process.argv[2] ?? join(import.meta.dirname, 'mini-app')",
    "const { filterItems, renderCatalog } = await import(pathToFileURL(join(targetDir, 'src/app.js')).href)",
    'const sample = [',
    "  { name: 'Alpha Task', tag: 'Work' },",
    "  { name: 'Beta Note', tag: 'Ops' },",
    ']',
    "assert.equal(filterItems(sample, '  alpha ').length, 1, 'case-insensitive trimmed filter failed')",
    "assert.equal(filterItems(sample, '   ').length, 2, 'whitespace-only query should return all items')",
    "const emptyHtml = renderCatalog(sample, 'nonexistent-xyz')",
    "assert.ok(emptyHtml.includes('id=\"empty-state\"') || emptyHtml.includes(\"id='empty-state'\"), 'missing #empty-state on empty result')",
    "console.log('BLIND_ORACLE_PASS')",
    '',
  ].join('\n'))

  execFileSync('git', ['init', '-b', 'main'], { cwd: miniAppDir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.email', 'dogfood@dsh.local'], { cwd: miniAppDir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.name', 'Dogfood'], { cwd: miniAppDir, stdio: 'ignore' })
  execFileSync('git', ['add', '-A'], { cwd: miniAppDir, stdio: 'ignore' })
  execFileSync('git', ['commit', '-m', 'chore: seed mini-app baseline'], { cwd: miniAppDir, stdio: 'ignore' })

  return { miniAppDir, hiddenOraclePath }
}

export async function spawnIsolatedRelay(repoRoot: string, port: number, logPath: string): Promise<{ relayPid: number; relayUrl: string }> {
  const relayEntry = join(repoRoot, 'lib', 'relay.js')
  if (!existsSync(relayEntry)) throw new Error(`missing built relay entry: ${relayEntry}`)
  mkdirSync(dirname(logPath), { recursive: true })
  const outFd = openSync(logPath, 'a', 0o600)
  const child = spawn(process.execPath, [relayEntry, `--port=${port}`, '--host=127.0.0.1'], {
    cwd: repoRoot,
    detached: true,
    stdio: ['ignore', outFd, outFd],
    env: { ...process.env },
  })
  child.unref()
  closeSync(outFd)

  const relayUrl = `http://127.0.0.1:${port}`
  try {
    await pollHttpOk(`${relayUrl}/api/relay/info`, b => b['ok'] === true && b['isRelayHub'] === true)
  } catch (err) {
    if (child.pid) { try { process.kill(child.pid, 'SIGTERM') } catch { /* ignore */ } }
    throw err
  }
  return { relayPid: child.pid ?? 0, relayUrl }
}

const MOCK_PLATFORM_SCRIPT = `
import { appendFileSync } from 'node:fs'
import { createServer } from 'node:http'

const port = Number(process.env.MOCK_PORT)
const auditPath = process.env.MOCK_AUDIT_PATH
const pulls = []

const writeAudit = (method, path, status, reqHeaders) => {
  const entry = {
    ts: new Date().toISOString(),
    method,
    path,
    status,
    authPresent: Boolean(reqHeaders.authorization || reqHeaders.token),
    headerNames: Object.keys(reqHeaders),
  }
  appendFileSync(auditPath, JSON.stringify(entry) + '\\n')
}

const send = (res, req, status, body) => {
  writeAudit(req.method || 'GET', req.url || '/', status, req.headers)
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
}

const srv = createServer(async (req, res) => {
  const url = new URL(req.url || '/', 'http://127.0.0.1')
  const p = url.pathname
  const method = (req.method || 'GET').toUpperCase()
  const chunks = []
  for await (const c of req) chunks.push(c)
  const rawBody = Buffer.concat(chunks).toString('utf8')

  if (method === 'GET' && p === '/health') return send(res, req, 200, { ok: true })

  if (p.startsWith('/gitee/api/v5/')) {
    const auth = typeof req.headers.authorization === 'string' ? req.headers.authorization.trim() : ''
    if (!/^Bearer\\s+\\S+/.test(auth)) return send(res, req, 401, { message: '401 Unauthorized' })
    if (method === 'GET' && p === '/gitee/api/v5/user') return send(res, req, 200, { id: 1001, login: 'mock-dsh-bot', name: 'Mock Gitee Bot' })
    if (method === 'GET' && p === '/gitee/api/v5/repos/demo/app/issues') {
      return send(res, req, 200, [{ number: 'I101', title: '筛选框大小写与空状态异常', state: 'open' }])
    }
    if (p === '/gitee/api/v5/repos/demo/app/pulls') {
      if (method === 'GET') return send(res, req, 200, pulls)
      if (method === 'POST') {
        let payload = {}
        try { payload = rawBody ? JSON.parse(rawBody) : {} } catch { payload = {} }
        const created = { number: pulls.length + 1, title: payload.title || 'Draft PR', draft: true, state: 'open' }
        pulls.push(created)
        return send(res, req, 201, created)
      }
    }
    if (p.endsWith('/merge')) return send(res, req, 403, { message: 'Blocked by SOP: auto-merge disabled' })
    return send(res, req, 404, { message: 'Not Found' })
  }

  if (p.startsWith('/zentao/api.php/v1/')) {
    const tok = typeof req.headers.token === 'string' ? req.headers.token.trim() : ''
    if (!tok) return send(res, req, 401, { error: '401 Unauthorized' })
    if (method === 'GET' && p === '/zentao/api.php/v1/user') return send(res, req, 200, { profile: { id: 42, account: 'mock-zentao-ai', realname: 'AI Runner' } })
    if (method === 'GET' && p === '/zentao/api.php/v1/tasks') {
      return send(res, req, 200, { tasks: [{ id: 2461, name: '筛选框大小写与空状态修复', status: 'wait', stage: '待开发' }] })
    }
    if (p.startsWith('/zentao/api.php/v1/tasks/')) {
      let payload = {}
      try { payload = rawBody ? JSON.parse(rawBody) : {} } catch { payload = {} }
      if (payload.status === 'closed') return send(res, req, 403, { error: 'Blocked by SOP: close forbidden' })
      return send(res, req, 200, { ok: true, id: 2461, stage: payload.stage || 'release人工待测' })
    }
    return send(res, req, 404, { error: 'Not Found' })
  }

  return send(res, req, 404, { error: 'Not Found' })
})

srv.listen(port, '127.0.0.1', () => {
  console.log(JSON.stringify({ ok: true, mockPlatforms: true, port }))
})
const stop = () => srv.close(() => process.exit(0))
process.once('SIGTERM', stop)
process.once('SIGINT', stop)
`

export async function spawnMockPlatforms(port: number, auditPath: string): Promise<{ mockPid: number; giteeUrl: string; zentaoUrl: string }> {
  mkdirSync(dirname(auditPath), { recursive: true })
  writeFileSync(auditPath, '')
  const outFd = openSync(`${auditPath}.log`, 'a', 0o600)
  const child = spawn(process.execPath, ['--input-type=module', '-e', MOCK_PLATFORM_SCRIPT], {
    detached: true,
    stdio: ['ignore', outFd, outFd],
    env: { ...process.env, MOCK_PORT: String(port), MOCK_AUDIT_PATH: auditPath },
  })
  child.unref()
  closeSync(outFd)

  const baseUrl = `http://127.0.0.1:${port}`
  try {
    await pollHttpOk(`${baseUrl}/health`, b => b['ok'] === true)
  } catch (err) {
    if (child.pid) { try { process.kill(child.pid, 'SIGTERM') } catch { /* ignore */ } }
    throw err
  }
  return {
    mockPid: child.pid ?? 0,
    giteeUrl: `${baseUrl}/gitee/api/v5`,
    zentaoUrl: `${baseUrl}/zentao/api.php/v1`,
  }
}

export async function seedProviderVaultFromV3(v3Dir: string, targetStateDir: string): Promise<number> {
  if (!existsSync(join(v3Dir, 'connectors', 'vault.enc')) || !existsSync(join(v3Dir, 'connectors', 'vault.key'))) return 0
  const { ConnectorVault } = await import('../src/runtime/connectors/vault.ts')
  const srcVault = new ConnectorVault(v3Dir)
  const dstVault = new ConnectorVault(targetStateDir)
  let copied = 0
  for (const id of srcVault.listIds()) {
    if (!id.startsWith('provider:')) continue
    const val = srcVault.get(id)
    if (val) { dstVault.set(id, val); copied += 1 }
  }
  return copied
}
