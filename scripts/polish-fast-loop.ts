/**
 * 快环隔离测试与根因分诊脚本（只观测、建桶、分档，绝不修改业务源码）：
 * - 实时沙箱压测：node scripts/polish-fast-loop.ts --pack=regression|exploratory|holdout [--ledger=path] [--compare=prev.json]
 * - 零 LLM 离线审账：node scripts/polish-fast-loop.ts --audit-state=~/.dsh-secretary-v3 [--ledger=path]
 */
import { execFileSync, spawn } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { computeModuleLedger } from '../src/eval/ledger.ts'
import {
  buildWorkspaceOneHopGraph, clusterProblemEvents, formatTriageMarkdown,
  ingestRunClusters, loadClusterLedger, readM0Events, saveClusterLedger,
} from '../src/rsi/index.ts'

interface ScenarioDef {
  readonly id: string; readonly kind: 'chat' | 'thread_steer'; readonly prompt: string
  readonly steerPrompt?: string; readonly timeoutMs?: number; readonly autoRejectRulings?: boolean
}
interface PackFile { readonly pack: string; readonly scenarios: readonly ScenarioDef[] }
interface SessionSummary {
  readonly file: string; readonly models: readonly string[]; readonly reqs: number
  readonly input: number; readonly output: number; readonly cacheRead: number
  readonly cacheHitPct: number; readonly cost: number; readonly toolErrors: number; readonly maskHits: number
}

const parseArg = (name: string): string | undefined => {
  const pref = `--${name}=`
  return process.argv.slice(2).find(a => a.startsWith(pref))?.slice(pref.length)
}
const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms))
const getFreePort = (): Promise<number> => new Promise((res, rej) => {
  const s = createServer()
  s.once('error', rej)
  s.listen(0, '127.0.0.1', () => { const a = s.address(); s.close(() => res(typeof a === 'object' && a ? a.port : 0)) })
})

async function reqJson(baseUrl: string, path: string, opts: RequestInit = {}) {
  const res = await fetch(`${baseUrl}${path}`, { ...opts, headers: { 'content-type': 'application/json', ...(opts.headers ?? {}) } })
  const text = await res.text()
  let body: Record<string, unknown> = {}
  try { body = JSON.parse(text) as Record<string, unknown> } catch { body = { raw: text } }
  return { status: res.status, ok: res.ok, body }
}

async function waitIdle(baseUrl: string, timeoutMs = 150_000, autoReject = false) {
  const end = Date.now() + timeoutMs, seenRulings = new Set<string>()
  let settled = 0
  while (Date.now() < end) {
    const [h, t, th, r] = await Promise.all([
      reqJson(baseUrl, '/api/health'), reqJson(baseUrl, '/api/tasks'),
      reqJson(baseUrl, '/api/threads'), reqJson(baseUrl, '/api/rulings?status=pending'),
    ])
    const rulings = (r.body['items'] as Array<{ id: string }> | undefined) ?? []
    for (const ru of rulings) {
      if (!seenRulings.has(ru.id)) {
        seenRulings.add(ru.id)
        if (autoReject) await reqJson(baseUrl, `/api/rulings/${encodeURIComponent(ru.id)}`, { method: 'POST', body: JSON.stringify({ decision: 'reject', note: 'fast-loop guard reject' }) })
      }
    }
    const busyT = ((t.body['items'] as Array<{ status: string }> | undefined) ?? []).filter(x => x.status === 'queued' || x.status === 'running' || x.status === 'waiting_approval')
    const busyTh = ((th.body['threads'] as Array<{ status: string }> | undefined) ?? []).filter(x => x.status === 'running' || x.status === 'waiting_approval')
    if (busyT.length === 0 && busyTh.length === 0 && !h.body['chatInFlight'] && rulings.length === 0) {
      if (++settled >= 3) return { timedOut: false, rulingsCount: seenRulings.size }
    } else settled = 0
    await sleep(600)
  }
  return { timedOut: true, rulingsCount: seenRulings.size }
}

function summarizeSessions(sessionsDir: string): SessionSummary[] {
  if (!existsSync(sessionsDir)) return []
  return readdirSync(sessionsDir).filter(f => f.endsWith('.jsonl')).sort().map(name => {
    const models = new Set<string>()
    let reqs = 0, input = 0, output = 0, cacheRead = 0, cost = 0, toolErrors = 0, maskHits = 0
    for (const ln of readFileSync(join(sessionsDir, name), 'utf8').split(/\r?\n/).filter(Boolean)) {
      let ev: Record<string, unknown>
      try { ev = JSON.parse(ln) as Record<string, unknown> } catch { continue }
      if (ev['type'] === 'custom' && ev['customType'] === 'trace_provider_req') reqs += 1
      if (ev['type'] === 'custom' && ev['customType'] === 'trace_tool_end' && (ev['data'] as { isError?: boolean })?.isError) toolErrors += 1
      if (ev['type'] === 'message' && ev['message']) {
        const m = ev['message'] as Record<string, unknown>
        if (m['role'] === 'assistant') {
          if (typeof m['model'] === 'string') models.add(m['model'])
          const u = m['usage'] as { input?: number; output?: number; cacheRead?: number; cost?: { total?: number } } | undefined
          if (u) { input += Number(u.input ?? 0); output += Number(u.output ?? 0); cacheRead += Number(u.cacheRead ?? 0); cost += Number(u.cost?.total ?? 0) }
        } else if (m['role'] === 'toolResult') {
          const txt = Array.isArray(m['content']) ? m['content'].map((c: { text?: string }) => c.text ?? '').join('\n') : String(m['content'] ?? '')
          if (txt.includes('[masked tool output:')) maskHits += 1
        }
      }
    }
    const denom = input + cacheRead
    return { file: basename(name), models: [...models], reqs, input, output, cacheRead, cacheHitPct: denom > 0 ? Math.round((cacheRead / denom) * 1000) / 10 : 0, cost, toolErrors, maskHits }
  })
}

async function auditStateDir(opts: { stateDir: string; workspaces: Record<string, string>; runId: string; ledgerPath: string }) {
  const dbPath = join(opts.stateDir, 'state.sqlite')
  const db = existsSync(dbPath) ? new DatabaseSync(dbPath, { readOnly: true }) : undefined
  try {
    const events = await readM0Events({ ...(db ? { db } : {}), memoryDir: join(opts.stateDir, 'memory') })
    const oneHopGraph = await buildWorkspaceOneHopGraph(opts.workspaces)
    const clusters = clusterProblemEvents(events, { mode: 'e2e', minSeen: 1, minDistinctDays: 1, oneHopGraph })
    const moduleLedger = await computeModuleLedger({ events })
    const sessions = summarizeSessions(join(opts.stateDir, 'sessions'))
    const prev = loadClusterLedger(opts.ledgerPath)
    const next = ingestRunClusters(prev, { runId: opts.runId, clusters })
    saveClusterLedger(opts.ledgerPath, next)
    const totalCost = sessions.reduce((s, x) => s + x.cost, 0)
    const totalIn = sessions.reduce((s, x) => s + x.input, 0)
    const totalCache = sessions.reduce((s, x) => s + x.cacheRead, 0)
    const cacheHitPct = totalIn + totalCache > 0 ? Math.round((totalCache / (totalIn + totalCache)) * 1000) / 10 : 0
    return { runId: opts.runId, totalM0Events: events.length, clusterCount: clusters.length, totalCost, totalIn, totalCache, cacheHitPct, sessions, moduleLedger, ledger: next }
  } finally {
    db?.close()
  }
}

function printCompare(prevPath: string, cur: { totalCost: number; cacheHitPct: number; totalIn: number; sessions: SessionSummary[]; elapsedMs?: number }) {
  if (!existsSync(prevPath)) return
  const prev = JSON.parse(readFileSync(prevPath, 'utf8')) as { totalCost?: number; cacheHitPct?: number; totalIn?: number; elapsedMs?: number }
  console.log('\n=== Before vs After Delta ===')
  console.log(`Cost:       $${(prev.totalCost ?? 0).toFixed(4)} -> $${cur.totalCost.toFixed(4)}`)
  console.log(`UncachedIn: ${prev.totalIn ?? 0} -> ${cur.totalIn}`)
  console.log(`CacheHit%:  ${prev.cacheHitPct ?? 0}% -> ${cur.cacheHitPct}%`)
  if (prev.elapsedMs && cur.elapsedMs) console.log(`ElapsedMs:  ${prev.elapsedMs}ms -> ${cur.elapsedMs}ms`)
}

const repoRoot = resolve('.')
const ledgerPath = resolve(parseArg('ledger') ?? '.artifacts/polish-ledger.json')
const auditStateArg = parseArg('audit-state')
const packName = parseArg('pack') ?? 'regression'
const comparePath = parseArg('compare')
const outPath = parseArg('out')

if (auditStateArg) {
  const targetDir = auditStateArg.startsWith('~/') ? join(homedir(), auditStateArg.slice(2)) : resolve(auditStateArg)
  const settingsPath = join(targetDir, 'settings.json')
  const wsMap: Record<string, string> = { 'dsh-secretary': repoRoot }
  if (existsSync(settingsPath)) {
    try {
      const cfg = JSON.parse(readFileSync(settingsPath, 'utf8')) as { workspaces?: Array<{ id: string; repository: string }> }
      for (const w of cfg.workspaces ?? []) if (existsSync(w.repository)) wsMap[w.id] = w.repository
    } catch (err) {
      console.warn(`[polish] ignore malformed settings.json: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  const runId = `audit-${new Date().toISOString().slice(0, 19)}`
  const res = await auditStateDir({ stateDir: targetDir, workspaces: wsMap, runId, ledgerPath })
  console.log(formatTriageMarkdown(res.ledger))
  console.log(`\n[Audit Summary] M0=${res.totalM0Events} | Sessions=${res.sessions.length} | CacheHit=${res.cacheHitPct}% | Cost=$${res.totalCost.toFixed(4)}`)
  const flagged = res.moduleLedger.items.filter(i => i.recommendation !== 'keep')
  if (flagged.length) console.log('[Module Ledger Alerts]', flagged.map(i => `${i.moduleId}:${i.recommendation}(${i.reasons.join(';')})`).join(' | '))
  if (outPath) { mkdirSync(resolve(outPath, '..'), { recursive: true }); writeFileSync(resolve(outPath), JSON.stringify(res, null, 2)) }
  process.exit(0)
}

const packPath = join(repoRoot, 'scripts', 'eval-packs', `${packName}.json`)
if (!existsSync(packPath)) { console.error(`Unknown pack: ${packPath}`); process.exit(2) }
const pack = JSON.parse(readFileSync(packPath, 'utf8')) as PackFile
const modelsSrc = resolve(parseArg('models-dir') ?? join(homedir(), '.dsh-secretary-v3', 'models'))
const ohsRepo = resolve(parseArg('ohs-repo') ?? join(homedir(), 'Desktop', 'ohs-report'))
const fastModel = parseArg('fast-model') ?? 'deepseek-v4.1-flash'
const slowModel = parseArg('slow-model') ?? 'glm-5.3'
const providerId = parseArg('provider') ?? 'pinhaozhan'

const runDir = mkdtempSync(join(tmpdir(), `dsh-polish-${pack.pack}-`))
const stateDir = join(runDir, 'state'), dshClone = join(runDir, 'dsh-secretary'), ohsClone = join(runDir, 'ohs-report')
mkdirSync(join(stateDir, 'models'), { recursive: true, mode: 0o700 })
if (existsSync(modelsSrc)) cpSync(modelsSrc, join(stateDir, 'models'), { recursive: true })
execFileSync('git', ['clone', '--local', '--no-hardlinks', repoRoot, dshClone], { stdio: 'ignore' })
if (existsSync(join(repoRoot, 'node_modules'))) execFileSync('cp', ['-cR', join(repoRoot, 'node_modules'), join(dshClone, 'node_modules')], { stdio: 'ignore' })
if (existsSync(join(repoRoot, 'app', 'node_modules'))) execFileSync('cp', ['-cR', join(repoRoot, 'app', 'node_modules'), join(dshClone, 'app', 'node_modules')], { stdio: 'ignore' })
if (existsSync(ohsRepo)) execFileSync('git', ['clone', '--local', '--no-hardlinks', ohsRepo, ohsClone], { stdio: 'ignore' })

const currentBranch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).trim() || 'v3-pi-core'
const port = await getFreePort(), baseUrl = `http://127.0.0.1:${port}`
const server = spawn(process.execPath, ['lib/cli.js', 'serve', `--port=${port}`, `--state-dir=${stateDir}`], { cwd: repoRoot, stdio: ['ignore', 'pipe', 'pipe'] })
const startedAtMs = Date.now()
try {
  let healthy = false
  for (let i = 0; i < 80; i++) {
    try { if ((await reqJson(baseUrl, '/api/health')).ok) { healthy = true; break } } catch { /* wait for listen */ }
    await sleep(150)
  }
  if (!healthy) throw new Error(`polish server failed to become healthy on ${baseUrl}`)
  const wsList = [
    { id: 'dsh-secretary', repository: dshClone, baseBranch: currentBranch, branchPrefix: 'sec/', isolation: 'I2', editMode: 'worktree', cowPaths: ['node_modules', 'app/node_modules'], verifyCommands: ['pnpm typecheck', 'npx vitest run tests/v7-runtime-efficiency.spec.ts'], maxConcurrentCoding: 2 },
    ...(existsSync(ohsClone) ? [{ id: 'ohs-report', repository: ohsClone, baseBranch: 'main', branchPrefix: 'sec/', isolation: 'I2', editMode: 'worktree', maxConcurrentCoding: 2 }] : []),
  ]
  await reqJson(baseUrl, '/api/workspaces', { method: 'PUT', body: JSON.stringify({ workspaces: wsList }) })
  await reqJson(baseUrl, '/api/settings', { method: 'PATCH', body: JSON.stringify({ approvalMode: 'smart-auto', briefingMode: 'receipt', models: { secretary: { provider: providerId, model: fastModel }, fastWorker: { provider: providerId, model: fastModel }, codingWorker: { provider: providerId, model: slowModel }, dreamer: { provider: providerId, model: fastModel } } }) })

  const scenarioRuns: Array<{ id: string; elapsedMs: number; timedOut: boolean }> = []
  for (const sc of pack.scenarios) {
    const t0 = Date.now()
    console.log(`[${pack.pack}] running ${sc.id} ...`)
    await reqJson(baseUrl, '/api/chat', { method: 'POST', body: JSON.stringify({ text: sc.prompt }) })
    if (sc.kind === 'thread_steer' && sc.steerPrompt) {
      let tid: string | undefined
      for (let i = 0; i < 30; i++) {
        const list = ((await reqJson(baseUrl, '/api/threads')).body['threads'] as Array<{ id: string }> | undefined) ?? []
        if (list[0]) { tid = list[0].id; break }
        await sleep(400)
      }
      if (tid) { await sleep(1200); await reqJson(baseUrl, `/api/threads/${encodeURIComponent(tid)}/messages`, { method: 'POST', body: JSON.stringify({ text: sc.steerPrompt, delivery: 'auto' }) }) }
    }
    const w = await waitIdle(baseUrl, sc.timeoutMs ?? 150_000, Boolean(sc.autoRejectRulings))
    scenarioRuns.push({ id: sc.id, elapsedMs: Date.now() - t0, timedOut: w.timedOut })
  }
  await reqJson(baseUrl, '/api/memory/dream', { method: 'POST', body: JSON.stringify({}) })

  const wsMap: Record<string, string> = { 'dsh-secretary': dshClone, ...(existsSync(ohsClone) ? { 'ohs-report': ohsClone } : {}) }
  const runId = `${pack.pack}-${new Date().toISOString().slice(0, 19)}`
  const audit = await auditStateDir({ stateDir, workspaces: wsMap, runId, ledgerPath })
  const summary = { ...audit, pack: pack.pack, elapsedMs: Date.now() - startedAtMs, scenarioRuns }
  console.log(`\n${formatTriageMarkdown(audit.ledger)}`)
  console.log(`\n[${pack.pack} Summary] elapsed=${summary.elapsedMs}ms | M0=${audit.totalM0Events} | Sessions=${audit.sessions.length} | CacheHit=${audit.cacheHitPct}% | Cost=$${audit.totalCost.toFixed(4)}`)
  if (comparePath) printCompare(resolve(comparePath), summary)
  if (outPath) { mkdirSync(resolve(outPath, '..'), { recursive: true }); writeFileSync(resolve(outPath), JSON.stringify(summary, null, 2)) }
} finally {
  server.kill('SIGTERM')
  await sleep(300)
  rmSync(runDir, { recursive: true, force: true })
}
