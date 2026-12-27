/**
 * Swarm 沙盒生命周期与双通道取证脚本：provision | restart | collect | triage
 * 只做隔离环境启停、M0+前端不变量建簇与账本分诊，绝不修改业务源码。
 */
import { execFileSync, spawn } from 'node:child_process'
import { closeSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { computeHumanInterventionTax } from '../src/eval/human-intervention.ts'
import { computeModuleLedger } from '../src/eval/ledger.ts'
import {
  buildWorkspaceOneHopGraph, clusterProblemEvents, formatTriageMarkdown,
  ingestRunClusters, loadClusterLedger, readM0Events, recordFixOutcome, saveClusterLedger,
  type PartialResolutionSpec, type ProblemCluster, type ProblemRootKind,
} from '../src/rsi/index.ts'
import { archiveSandboxArtifacts } from './swarm-dogfood-archive.ts'
import { loadMatrixSlot, seedMiniAppRepo, seedProviderVaultFromV3, spawnIsolatedRelay, spawnMockPlatforms, type MatrixRoleModel } from './w17-sandbox-helpers.ts'

interface EnvState {
  readonly wave: number; readonly slot: number; readonly runDir: string; readonly stateDir: string
  readonly dshClone: string; readonly ohsClone: string; readonly currentBranch: string
  readonly port: number; readonly baseUrl: string; pid: number
  readonly matrixSlotId?: string; readonly models?: Readonly<Record<string, MatrixRoleModel>>
  readonly miniAppDir?: string; readonly hiddenOraclePath?: string
  readonly relayPid?: number; readonly relayUrl?: string
  readonly mockPid?: number; readonly giteeUrl?: string; readonly zentaoUrl?: string; readonly mockAuditPath?: string
}
interface UiFinding {
  readonly key: string; readonly rootKind: ProblemRootKind; readonly category: string
  readonly locus?: string; readonly sharedLoci?: readonly string[]; readonly deterministic?: boolean
  readonly summary: string; readonly evidence?: string; readonly screenshot?: string; readonly workspace?: string
}

const argOf = (k: string): string | undefined => process.argv.slice(2).find(a => a.startsWith(`--${k}=`))?.slice(k.length + 3)
const hasFlag = (k: string): boolean => process.argv.slice(2).includes(`--${k}`) || argOf(k) === 'true'
const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms))
const freePort = (): Promise<number> => new Promise((res, rej) => {
  const s = createServer(); s.once('error', rej)
  s.listen(0, '127.0.0.1', () => { const a = s.address(); s.close(() => res(typeof a === 'object' && a ? a.port : 0)) })
})

async function reqJson(baseUrl: string, path: string, opts: RequestInit = {}) {
  const res = await fetch(`${baseUrl}${path}`, { ...opts, headers: { 'content-type': 'application/json', ...(opts.headers ?? {}) } })
  const text = await res.text()
  let body: Record<string, unknown> = {}
  try { body = JSON.parse(text) as Record<string, unknown> } catch { body = { raw: text } }
  return { status: res.status, ok: res.ok, body }
}

async function reqJsonOk(baseUrl: string, path: string, opts: RequestInit = {}): Promise<Record<string, unknown>> {
  const res = await reqJson(baseUrl, path, opts)
  if (!res.ok) throw new Error(`${opts.method ?? 'GET'} ${path} failed (${res.status}): ${JSON.stringify(res.body)}`)
  return res.body
}

async function spawnServer(repoRoot: string, port: number, stateDir: string, logPath: string): Promise<number> {
  const outFd = openSync(logPath, 'a', 0o600)
  const child = spawn(process.execPath, ['lib/cli.js', 'serve', `--port=${port}`, `--state-dir=${stateDir}`], {
    cwd: repoRoot,
    detached: true,
    stdio: ['ignore', outFd, outFd],
    env: { ...process.env, DSH_HOME: stateDir },
  })
  child.unref(); closeSync(outFd)
  const baseUrl = `http://127.0.0.1:${port}`
  for (let i = 0; i < 80; i++) {
    try { if ((await reqJson(baseUrl, '/api/health')).ok) return child.pid ?? 0 } catch { /* wait */ }
    await sleep(150)
  }
  throw new Error(`server on ${baseUrl} failed health check`)
}

function summarizeSessions(dir: string) {
  if (!existsSync(dir)) return []
  return readdirSync(dir).filter(f => f.endsWith('.jsonl')).sort().map(name => {
    const models = new Set<string>()
    let reqs = 0, input = 0, output = 0, cacheRead = 0, cost = 0, toolErrors = 0
    for (const ln of readFileSync(join(dir, name), 'utf8').split(/\r?\n/).filter(Boolean)) {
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
        }
      }
    }
    const denom = input + cacheRead
    return { file: basename(name), models: [...models], reqs, input, output, cacheRead, cacheHitPct: denom > 0 ? Math.round((cacheRead / denom) * 1000) / 10 : 0, cost, toolErrors }
  })
}

function findingsToClusters(findings: readonly UiFinding[], wave: number, slot: number): ProblemCluster[] {
  const day = new Date().toISOString().slice(0, 10)
  return findings.map((f, idx) => {
    const ws = f.workspace ?? 'dsh-secretary'
    const loci = f.locus ? [f.locus.includes(':') ? f.locus : `${ws}:${f.locus}`] : []
    const sharedLoci = (f.sharedLoci ?? []).map(l => (l.includes(':') ? l : `${ws}:${l}`))
    const ref = { seq: 1_000_000 + wave * 10_000 + slot * 100 + idx, id: `ui-w${wave}-s${slot}-${idx}` }
    const det = f.deterministic !== false
    return {
      key: f.key, rootKind: f.rootKind, category: f.category, point: 'ui.invariant',
      attribution: det ? 'wrong_rule' : 'missing_rule',
      loci, sharedLoci, workspaces: [ws], ticketIds: [`w${wave}-s${slot}`], distinctDays: [day],
      refs: [ref], explainedSymptoms: [],
      features: {
        entryPointCount: 1, oneHopFileCount: Math.max(1, loci.length), sharedLocusCount: sharedLoci.length,
        deterministicOracle: det, safetyDirection: 'neutral',
        distinctWorkspaces: 1, distinctTickets: 1, distinctDays: 1, maxRetryCount: 1, explainedSymptomCount: 0,
      },
      qualifiesForRung1: det && f.rootKind !== 'spec-ruling',
    }
  })
}

const cmd = process.argv[2], repoRoot = resolve('.')

if (cmd === 'provision') {
  const wave = Number(argOf('wave') ?? 1), slot = Number(argOf('slot') ?? 1), out = resolve(argOf('out') ?? `.artifacts/swarm/w${wave}-s${slot}-env.json`)
  const matrixPath = argOf('matrix'), presetId = argOf('preset')
  const matrixSlot = matrixPath ? loadMatrixSlot(matrixPath, wave, slot, presetId) : undefined
  const withMiniApp = hasFlag('with-mini-app') || Boolean(matrixSlot?.flags?.withMiniApp)
  const withRelay = hasFlag('with-relay') || Boolean(matrixSlot?.flags?.withRelay)
  const withMockPlatforms = hasFlag('with-mock-platforms') || Boolean(matrixSlot?.flags?.withMockPlatforms)
  const modelsSrc = resolve(join(homedir(), '.dsh-secretary-v3', 'models')), ohsRepo = resolve(join(homedir(), 'Desktop', 'ohs-report'))
  const runDir = mkdtempSync(join(tmpdir(), `dsh-swarm-w${wave}-s${slot}-`))
  const stateDir = join(runDir, 'state'), dshClone = join(runDir, 'dsh-secretary'), ohsClone = join(runDir, 'ohs-report')
  mkdirSync(join(stateDir, 'models'), { recursive: true, mode: 0o700 })
  if (existsSync(modelsSrc)) cpSync(modelsSrc, join(stateDir, 'models'), { recursive: true })
  await seedProviderVaultFromV3(resolve(join(homedir(), '.dsh-secretary-v3')), stateDir)
  execFileSync('git', ['clone', '--local', '--no-hardlinks', repoRoot, dshClone], { stdio: 'ignore' })
  const dirty = execFileSync('git', ['status', '--porcelain', '--untracked-files=all'], { cwd: repoRoot, encoding: 'utf8' })
  let syncedFiles = 0
  for (const line of dirty.split(/\r?\n/)) {
    if (!line.trim()) continue
    const rawPath = line.slice(3).replace(/^.* -> /, '').replace(/^"|"$/g, '')
    if (!/^(?:(?:src|app\/src|app\/public|tests|scripts)\/|(?:DESIGN|STATUS)\.md$)/.test(rawPath)) continue
    const srcAbs = join(repoRoot, rawPath), dstAbs = join(dshClone, rawPath)
    if (existsSync(srcAbs)) { mkdirSync(dirname(dstAbs), { recursive: true }); cpSync(srcAbs, dstAbs); syncedFiles += 1 }
    else { rmSync(dstAbs, { force: true }); syncedFiles += 1 }
  }
  if (syncedFiles > 0) {
    execFileSync('git', ['config', 'user.email', 'dogfood@dsh.local'], { cwd: dshClone, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.name', 'Dogfood'], { cwd: dshClone, stdio: 'ignore' })
    execFileSync('git', ['add', '-A'], { cwd: dshClone, stdio: 'ignore' })
    execFileSync('git', ['commit', '-m', 'chore: sync v7.8 working tree snapshot', '--allow-empty'], { cwd: dshClone, stdio: 'ignore' })
  }
  if (existsSync(join(repoRoot, 'node_modules'))) execFileSync('cp', ['-cR', join(repoRoot, 'node_modules'), join(dshClone, 'node_modules')], { stdio: 'ignore' })
  if (existsSync(join(repoRoot, 'app', 'node_modules'))) execFileSync('cp', ['-cR', join(repoRoot, 'app', 'node_modules'), join(dshClone, 'app', 'node_modules')], { stdio: 'ignore' })
  if (existsSync(ohsRepo)) execFileSync('git', ['clone', '--local', '--no-hardlinks', ohsRepo, ohsClone], { stdio: 'ignore' })
  const miniApp = withMiniApp ? seedMiniAppRepo(runDir) : undefined
  const relayInfo = withRelay ? await spawnIsolatedRelay(repoRoot, await freePort(), join(runDir, 'relay.log')) : undefined
  const mockAuditPath = join(runDir, 'mock-platforms.jsonl')
  const mockInfo = withMockPlatforms ? await spawnMockPlatforms(await freePort(), mockAuditPath) : undefined
  const currentBranch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).trim() || 'v3-pi-core'
  const port = await freePort(), baseUrl = `http://127.0.0.1:${port}`
  const pid = await spawnServer(repoRoot, port, stateDir, join(runDir, 'server.log'))
  const wsList = [
    { id: 'dsh-secretary', repository: dshClone, baseBranch: currentBranch, branchPrefix: 'sec/', isolation: 'I2', editMode: 'worktree', cowPaths: ['node_modules', 'app/node_modules'], verifyCommands: ['pnpm typecheck', 'npx vitest run tests/v7-runtime-efficiency.spec.ts'], maxConcurrentCoding: 2 },
    ...(existsSync(ohsClone) ? [{ id: 'ohs-report', repository: ohsClone, baseBranch: 'main', branchPrefix: 'sec/', isolation: 'I2', editMode: 'worktree', maxConcurrentCoding: 2 }] : []),
    ...(miniApp ? [{ id: 'mini-app', repository: miniApp.miniAppDir, baseBranch: 'main', branchPrefix: 'sec/', isolation: 'I2', editMode: 'worktree', verifyCommands: ['node --test'], maxConcurrentCoding: 2 }] : []),
  ]
  const appliedModels: Readonly<Record<string, MatrixRoleModel>> = matrixSlot?.models ?? {
    secretary: { provider: 'pinhaozhan', model: 'deepseek-v4.1-flash' },
    fastWorker: { provider: 'pinhaozhan', model: 'deepseek-v4.1-flash' },
    codingWorker: { provider: 'pinhaozhan', model: 'glm-5.3' },
    dreamer: { provider: 'pinhaozhan', model: 'deepseek-v4.1-flash' },
  }
  const briefingMode = argOf('briefing') === 'receipt' ? 'receipt' : (argOf('briefing') === 'auto' ? 'auto' : (matrixSlot?.flags?.briefingMode ?? 'auto'))
  const rawApproval = argOf('approval') === 'manual' ? 'manual' : (argOf('approval') ?? matrixSlot?.flags?.approvalMode ?? 'smart-auto')
  const approvalMode = rawApproval === 'manual' ? 'always-ask' : rawApproval
  await reqJsonOk(baseUrl, '/api/workspaces', { method: 'PUT', body: JSON.stringify({ workspaces: wsList }) })
  await reqJsonOk(baseUrl, '/api/settings', { method: 'PATCH', body: JSON.stringify({ approvalMode, briefingMode, models: appliedModels }) })
  if (matrixSlot?.profiles) {
    for (const [profileId, prof] of Object.entries(matrixSlot.profiles)) {
      await reqJsonOk(baseUrl, `/api/profiles/${encodeURIComponent(profileId)}`, { method: 'PUT', body: JSON.stringify(prof) })
    }
  }
  const env: EnvState = {
    wave, slot, runDir, stateDir, dshClone, ohsClone, currentBranch, port, baseUrl, pid,
    models: appliedModels,
    ...(matrixSlot ? { matrixSlotId: matrixSlot.id } : {}),
    ...(miniApp ? { miniAppDir: miniApp.miniAppDir, hiddenOraclePath: miniApp.hiddenOraclePath } : {}),
    ...(relayInfo ? { relayPid: relayInfo.relayPid, relayUrl: relayInfo.relayUrl } : {}),
    ...(mockInfo ? { mockPid: mockInfo.mockPid, giteeUrl: mockInfo.giteeUrl, zentaoUrl: mockInfo.zentaoUrl, mockAuditPath } : {}),
  }
  mkdirSync(dirname(out), { recursive: true }); writeFileSync(out, `${JSON.stringify(env, null, 2)}\n`)
  console.log(JSON.stringify(env))
} else if (cmd === 'restart') {
  const envPath = resolve(argOf('env')!)
  const env = JSON.parse(readFileSync(envPath, 'utf8')) as EnvState
  try { process.kill(env.pid, 'SIGTERM') } catch { /* exited */ }
  for (let i = 0; i < 30; i++) {
    try { process.kill(env.pid, 0); await sleep(150) } catch { break }
  }
  env.pid = await spawnServer(repoRoot, env.port, env.stateDir, join(env.runDir, 'server.log'))
  writeFileSync(envPath, `${JSON.stringify(env, null, 2)}\n`)
  console.log(JSON.stringify({ ok: true, port: env.port, pid: env.pid, baseUrl: env.baseUrl }))
} else if (cmd === 'collect') {
  const env = JSON.parse(readFileSync(resolve(argOf('env')!), 'utf8')) as EnvState
  const findingsPath = argOf('findings') ? resolve(argOf('findings')!) : undefined
  const out = resolve(argOf('out') ?? `.artifacts/swarm/w${env.wave}-s${env.slot}-report.json`)
  const archiveRoot = resolve(argOf('archive-dir') ?? '.artifacts/swarm/archives')
  const keepWaves = Number(argOf('keep-waves') ?? 10)
  const findings: UiFinding[] = findingsPath && existsSync(findingsPath) ? JSON.parse(readFileSync(findingsPath, 'utf8')) as UiFinding[] : []
  try { await reqJson(env.baseUrl, '/api/memory/dream', { method: 'POST', body: JSON.stringify({}) }) } catch { /* ignore if offline */ }
  const dbPath = join(env.stateDir, 'state.sqlite')
  const db = existsSync(dbPath) ? new DatabaseSync(dbPath, { readOnly: true }) : undefined
  let report: Record<string, unknown> | undefined
  let archiveDir: string | undefined
  try {
    const events = await readM0Events({ ...(db ? { db } : {}), memoryDir: join(env.stateDir, 'memory') })
    const wsMap: Record<string, string> = { 'dsh-secretary': env.dshClone, ...(existsSync(env.ohsClone) ? { 'ohs-report': env.ohsClone } : {}) }
    const oneHopGraph = await buildWorkspaceOneHopGraph(wsMap)
    const m0Clusters = clusterProblemEvents(events, { mode: 'e2e', minSeen: 1, minDistinctDays: 1, oneHopGraph })
    const uiClusters = findingsToClusters(findings, env.wave, env.slot)
    const moduleLedger = await computeModuleLedger({ events })
    const sessions = summarizeSessions(join(env.stateDir, 'sessions'))
    const totalCost = sessions.reduce((s, x) => s + x.cost, 0), totalIn = sessions.reduce((s, x) => s + x.input, 0), totalCache = sessions.reduce((s, x) => s + x.cacheRead, 0)
    const cacheHitPct = totalIn + totalCache > 0 ? Math.round((totalCache / (totalIn + totalCache)) * 1000) / 10 : 0
    report = {
      wave: env.wave, slot: env.slot, runId: `wave${env.wave}-slot${env.slot}`, totalM0Events: events.length,
      ...(env.matrixSlotId ? { matrixSlotId: env.matrixSlotId } : {}),
      ...(env.models ? { models: env.models } : {}),
      clusters: [...m0Clusters, ...uiClusters], m0ClusterCount: m0Clusters.length, uiFindingCount: uiClusters.length,
      findings, moduleLedger, humanTax: computeHumanInterventionTax(events), sessions, totalCost, totalIn, totalCache, cacheHitPct,
    }
  } finally {
    db?.close()
    for (const targetPid of [env.pid, env.relayPid, env.mockPid]) {
      if (typeof targetPid === 'number' && targetPid > 0) {
        try { process.kill(targetPid, 'SIGTERM') } catch { /* ignore */ }
      }
    }
    await sleep(300)
    try {
      archiveDir = archiveSandboxArtifacts({ wave: env.wave, slot: env.slot, runDir: env.runDir, stateDir: env.stateDir, archiveRoot, keepWaves }).archiveDir
    } catch (err) {
      console.warn(`[collect] archive skipped: ${err instanceof Error ? err.message : String(err)}`)
    }
    rmSync(env.runDir, { recursive: true, force: true })
  }
  if (report) {
    const finalReport: Record<string, unknown> = { ...report, ...(archiveDir ? { archiveDir } : {}) }
    mkdirSync(dirname(out), { recursive: true }); writeFileSync(out, `${JSON.stringify(finalReport, null, 2)}\n`)
    console.log(JSON.stringify({ runId: finalReport['runId'], m0: finalReport['totalM0Events'], m0Clusters: finalReport['m0ClusterCount'], uiFindings: finalReport['uiFindingCount'], cacheHitPct: finalReport['cacheHitPct'], totalCost: finalReport['totalCost'], ...(archiveDir ? { archiveDir } : {}) }))
  }
} else if (cmd === 'record-fix') {
  const ledgerPath = resolve(argOf('ledger') ?? '.artifacts/swarm-dogfood-ledger.json')
  const fixId = argOf('fix-id') ?? `fix-${Date.now()}`
  const commit = argOf('commit')
  const resolvedBucketIds = (argOf('buckets') ?? '').split(',').map(s => s.trim()).filter(Boolean)
  const partialRaw = process.argv.slice(2).filter(a => a.startsWith('--partial=')).flatMap(a => a.slice(10).split(','))
  const partialResolutions: PartialResolutionSpec[] = partialRaw.map(s => {
    const [bucketId = '', excludedCondition = '', ...rest] = s.split('|')
    return { bucketId: bucketId.trim(), excludedCondition: excludedCondition.trim(), remainingSummary: rest.join('|').trim() || 'remaining partial defect' }
  }).filter(p => p.bucketId && p.excludedCondition)
  if (resolvedBucketIds.length === 0 && partialResolutions.length === 0) {
    console.error('Usage: swarm-dogfood-harness.ts record-fix --buckets=<id1,id2> [--partial=<id|excl|summary>] [--commit=<sha>] [--fix-id=<id>] [--ledger=<path>]')
    process.exit(2)
  }
  const next = recordFixOutcome(loadClusterLedger(ledgerPath), { fixId, ...(commit ? { commit } : {}), resolvedBucketIds, partialResolutions })
  saveClusterLedger(ledgerPath, next)
  const activeBuckets = next.buckets.filter(b => !b.mergedInto && b.status !== 'fixed' && b.status !== 'wontfix').length
  console.log(JSON.stringify({ ok: true, ledgerPath, fixId, resolvedCount: resolvedBucketIds.length, partialCount: partialResolutions.length, activeBuckets }))
} else if (cmd === 'triage') {
  const wave = Number(argOf('wave') ?? 1)
  const reportPaths = (argOf('reports') ?? '').split(',').map(s => s.trim()).filter(Boolean).map(p => resolve(p))
  const ledgerPath = resolve(argOf('ledger') ?? '.artifacts/swarm-dogfood-ledger.json')
  const out = resolve(argOf('out') ?? `.artifacts/swarm/w${wave}-triage.md`)
  let ledger = loadClusterLedger(ledgerPath)
  let totalCost = 0, totalIn = 0, totalCache = 0, totalM0 = 0
  for (const rp of reportPaths) {
    const r = JSON.parse(readFileSync(rp, 'utf8')) as { runId: string; clusters: ProblemCluster[]; totalCost: number; totalIn: number; totalCache: number; totalM0Events: number }
    ledger = ingestRunClusters(ledger, { runId: r.runId, clusters: r.clusters })
    totalCost += r.totalCost; totalIn += r.totalIn; totalCache += r.totalCache; totalM0 += r.totalM0Events
  }
  saveClusterLedger(ledgerPath, ledger)
  const cacheHitPct = totalIn + totalCache > 0 ? Math.round((totalCache / (totalIn + totalCache)) * 1000) / 10 : 0
  const md = `${formatTriageMarkdown(ledger)}\n\n## Wave ${wave} 汇总\n- M0 事件：${totalM0} | 全局缓存命中：${cacheHitPct}% | 本波总费用：$${totalCost.toFixed(4)}\n`
  mkdirSync(dirname(out), { recursive: true }); writeFileSync(out, md)
  console.log(md)
} else {
  console.error('Usage: swarm-dogfood-harness.ts <provision|restart|collect|record-fix|triage> ...')
  process.exit(2)
}
