/** 零 Token 常驻巡检调度器：主开关熔断、三项内置零代码预检与 Seatbelt 断网沙箱 `--precheck`。 */
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { admitDeposit, compileDeclarativeEntry, evaluateCompiledEntry, type RegistryEntry } from '../judgement/index.ts'
import type { Settings } from '../policy.ts'
import { redactValue } from '../spine/redact.ts'
import type { SpineAppender } from '../spine/types.ts'
import type { StateStore } from '../storage/state-store.ts'
import type { RuntimeEventBus } from './event-bus.ts'
import { canonicalPath, escapeSbpl, IS_POSIX, killProcessGroup, SEATBELT_DENY_ENV_RULES } from './process-control.ts'
import type { RulingRecord } from './rulings.ts'
import { classifyToolRisk, isHardRedline, isOsSandboxAvailable } from './sandbox.ts'
import type { FeedEntry } from './secretary-host.ts'
import type { TaskRecord } from './worker-guard.ts'

export type PatrolPrecheckOutcome = 'idle' | 'triggered' | 'skipped_paused' | 'error'
export type BuiltinPatrolId = 'stale-ticket-patrol' | 'dreamer-scheduled' | 'worktree-gc'

export interface PatrolJobState {
  readonly jobId: string; readonly kind: 'builtin' | 'custom'; readonly name: string; readonly enabled: boolean
  readonly intervalMs: number; readonly cooldownMs: number; readonly lastRunAt?: string; readonly lastTriggeredAt?: string
  readonly lastPrecheckResult?: PatrolPrecheckOutcome; readonly lastError?: string; readonly runCount: number; readonly triggerCount: number
  readonly itemCooldowns?: Readonly<Record<string, string>>
}
export interface CustomPatrolJob {
  readonly id: string; readonly name: string; readonly workspaceId: string; readonly precheckCommand: string
  readonly intervalMs: number; readonly cooldownMs: number; readonly enabled: boolean; readonly action: 'notify' | 'readonly_task'
  readonly taskPrompt?: string; readonly createdAt: string; readonly updatedAt: string
}
export interface PatrolTickEntry { readonly jobId: string; readonly outcome: PatrolPrecheckOutcome; readonly detail?: string }
export interface PatrolTickResult { readonly paused: boolean; readonly ran: readonly PatrolTickEntry[] }
export interface PrecheckCommandResult { readonly exitCode: number; readonly stdout: string; readonly stderr: string; readonly timedOut?: boolean; readonly aborted?: boolean; readonly noSandbox?: boolean }

export interface PatrolSchedulerDeps {
  readonly stateDir: string; readonly store: StateStore; readonly appender: SpineAppender; readonly bus: RuntimeEventBus
  readonly getSettings: () => Settings; readonly appendFeed: (entry: FeedEntry) => FeedEntry
  readonly listTasks: () => readonly TaskRecord[]; readonly listPendingRulings: () => readonly RulingRecord[]
  readonly hasDreamerModel: () => boolean; readonly getActiveSessionId: () => string | undefined
  readonly isDreamDue?: (sessionId: string) => boolean
  readonly runScheduledDream: (sessionId: string) => Promise<{ readonly status: string; readonly detail?: string }>
  readonly hasWorktreeGcCandidates?: () => boolean; readonly isSandboxAvailable?: () => boolean
  readonly runWorktreeGc: () => Promise<{ readonly removed: number; readonly checked?: number }>
  readonly dispatchReadonlyTask?: (input: { readonly title: string; readonly prompt: string; readonly workspaceId: string }) => Promise<unknown> | unknown
  readonly runPrecheckCommand?: (input: { readonly command: string; readonly cwd: string; readonly signal: AbortSignal; readonly timeoutMs: number }) => Promise<PrecheckCommandResult>
  readonly onTickExtra?: (signal: AbortSignal) => Promise<void>
  readonly depositDir?: string; readonly tickIntervalMs?: number; readonly maxIdleMinutes?: number; readonly now?: () => Date
}

const KV_PATROL_STATE = 'v3-patrol-state', KV_PATROL_JOBS = 'v3-patrol-jobs'
const MIN_INTERVAL_MS = 60_000, DEFAULT_TICK_MS = 60_000, PRECHECK_TIMEOUT_MS = 10_000, MAX_OUTPUT_BYTES = 4096
const ACTIVE_STATUSES = new Set(['running', 'queued', 'waiting_approval', 'waiting_quota'])
const BUILTIN_JOBS: readonly { readonly id: BuiltinPatrolId; readonly name: string; readonly intervalMs: number; readonly cooldownMs: number }[] = [
  { id: 'stale-ticket-patrol', name: 'Stale Ticket Patrol', intervalMs: 5 * 60_000, cooldownMs: 5 * 60_000 },
  { id: 'dreamer-scheduled', name: 'Scheduled Dreamer', intervalMs: 15 * 60_000, cooldownMs: 15 * 60_000 },
  { id: 'worktree-gc', name: 'Worktree GC', intervalMs: 30 * 60_000, cooldownMs: 30 * 60_000 },
]
const BUILTIN_IDS = new Set<string>(BUILTIN_JOBS.map(b => b.id))
const httpErr = (statusCode: number, msg: string) => Object.assign(new Error(msg), { statusCode })
const scrubOutput = (text: string): string => {
  const buf = Buffer.from(text, 'utf8')
  const clipped = buf.length <= MAX_OUTPUT_BYTES ? text : `${buf.subarray(0, MAX_OUTPUT_BYTES).toString('utf8')}…[truncated]`
  return String(redactValue(clipped).value).trim()
}
function buildPrecheckChildEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { PYTHONDONTWRITEBYTECODE: '1' }
  for (const k of ['PATH', 'HOME', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TMPDIR', 'TEMP', 'TMP', 'TERM']) if (process.env[k]) env[k] = process.env[k]
  return env
}
export function buildPrecheckSandboxProfile(workDir: string, stateDir: string): string {
  const home = canonicalPath(homedir())
  const denyDirs = ['.ssh', '.aws', '.dsh', '.pi'].map(d => canonicalPath(join(home, d))).concat(canonicalPath(join(stateDir, 'models')), canonicalPath(join(stateDir, 'connectors')))
  const denyLines = denyDirs.flatMap(d => [`(deny file-read* (subpath "${escapeSbpl(d)}"))`, `(deny file-write* (subpath "${escapeSbpl(d)}"))`]).concat('(deny file-read* (regex #"/connectors/vault\\.(key|enc)$"))')
  return ['(version 1)', '(allow default)', '(deny network*)', '(deny file-write*)', '(allow file-write* (literal "/dev/null") (literal "/dev/tty"))', `(deny file-write* (subpath "${escapeSbpl(canonicalPath(workDir))}"))`, ...denyLines, SEATBELT_DENY_ENV_RULES].join('\n')
}
export async function runSandboxedPrecheck(input: { readonly command: string; readonly cwd: string; readonly stateDir: string; readonly signal: AbortSignal; readonly timeoutMs: number; readonly checkSandbox: () => boolean }): Promise<PrecheckCommandResult> {
  if (input.signal.aborted) return { exitCode: 130, stdout: '', stderr: 'aborted', aborted: true }
  if (!input.checkSandbox()) return { exitCode: -1, stdout: '', stderr: 'no-os-sandbox', noSandbox: true }
  const profile = buildPrecheckSandboxProfile(input.cwd, input.stateDir)
  const child = spawn('/usr/bin/sandbox-exec', ['-p', profile, '/bin/sh', '-c', input.command], { cwd: input.cwd, env: buildPrecheckChildEnv(), detached: IS_POSIX, stdio: ['ignore', 'pipe', 'pipe'] })
  return new Promise(resolveRun => {
    let settled = false, timedOut = false, aborted = false, outBytes = 0, errBytes = 0
    const outChunks: Buffer[] = [], errChunks: Buffer[] = []
    const finish = (code: number) => {
      if (settled) return
      settled = true; clearTimeout(timer); input.signal.removeEventListener('abort', onAbort)
      resolveRun({ exitCode: code, stdout: scrubOutput(Buffer.concat(outChunks).toString('utf8')), stderr: scrubOutput(Buffer.concat(errChunks).toString('utf8')), ...(timedOut ? { timedOut: true } : {}), ...(aborted ? { aborted: true } : {}) })
    }
    const onAbort = () => { aborted = true; killProcessGroup(child.pid); finish(130) }
    input.signal.addEventListener('abort', onAbort, { once: true })
    const timer = setTimeout(() => { timedOut = true; killProcessGroup(child.pid); finish(124) }, input.timeoutMs)
    timer.unref?.()
    child.stdout?.on('data', (c: Buffer) => { if (outBytes < MAX_OUTPUT_BYTES) { outChunks.push(c); outBytes += c.length } })
    child.stderr?.on('data', (c: Buffer) => { if (errBytes < MAX_OUTPUT_BYTES) { errChunks.push(c); errBytes += c.length } })
    child.once('error', err => { errChunks.push(Buffer.from(err.message)); finish(-1) })
    child.once('close', (code, sig) => finish(sig ? 128 + 15 : (code ?? -1)))
  })
}

export class PatrolScheduler {
  private readonly now: () => Date; private readonly tickIntervalMs: number; private readonly maxIdleMinutes: number; private readonly defaultDepositDir: string
  private timer: ReturnType<typeof setInterval> | undefined; private inflight: Promise<PatrolTickResult> | undefined
  private abortCtrl: AbortController | undefined; private staleSopEntry: RegistryEntry | undefined
  constructor(private readonly deps: PatrolSchedulerDeps) {
    this.now = deps.now ?? (() => new Date())
    const rawTick = deps.tickIntervalMs ?? DEFAULT_TICK_MS
    this.tickIntervalMs = Number.isFinite(rawTick) && rawTick > 0 ? rawTick : DEFAULT_TICK_MS
    this.maxIdleMinutes = Math.max(1, deps.maxIdleMinutes ?? 30)
    this.defaultDepositDir = deps.depositDir ?? resolve(dirname(fileURLToPath(import.meta.url)), '../../deposits/stale-ticket-patrol')
  }
  private loadStates(): Record<string, PatrolJobState> {
    const out: Record<string, PatrolJobState> = { ...(this.deps.store.getRaw<Record<string, PatrolJobState>>(KV_PATROL_STATE) ?? {}) }
    for (const b of BUILTIN_JOBS) out[b.id] ??= { jobId: b.id, kind: 'builtin', name: b.name, enabled: true, intervalMs: b.intervalMs, cooldownMs: b.cooldownMs, runCount: 0, triggerCount: 0 }
    return out
  }
  private loadCustomJobs(): CustomPatrolJob[] { return this.deps.store.getRaw<CustomPatrolJob[]>(KV_PATROL_JOBS) ?? [] }
  private defaultStateOf(c: CustomPatrolJob): PatrolJobState { return { jobId: c.id, kind: 'custom', name: c.name, enabled: c.enabled, intervalMs: c.intervalMs, cooldownMs: c.cooldownMs, runCount: 0, triggerCount: 0 } }
  private validateCommandSafety(command: string, repoDir: string): void {
    const redline = isHardRedline('bash', { command }, repoDir)
    if (redline) throw httpErr(403, `巡检命令触碰不可豁免硬红线：${redline}`)
    const risk = classifyToolRisk('bash', { command }, repoDir)
    if (risk.risk !== 'safe') throw httpErr(403, `常驻巡检仅允许只读安全命令：${risk.reason ?? risk.risk}`)
  }
  private getStaleSopEntry(): RegistryEntry {
    if (this.staleSopEntry) return this.staleSopEntry
    const admitted = admitDeposit(readFileSync(join(this.defaultDepositDir, 'DEPOSIT.md'), 'utf8'))
    if (!admitted.admitted) throw new Error('stale-ticket-patrol deposit 准入失败')
    return (this.staleSopEntry = compileDeclarativeEntry(admitted.manifest))
  }
  private mergeAndSaveStates(updates: Record<string, Partial<PatrolJobState>>, pausedAll = false): void {
    const fresh = this.loadStates(), customList = this.loadCustomJobs(), customMap = new Map(customList.map(c => [c.id, c]))
    for (const id of Object.keys(fresh)) if (!BUILTIN_IDS.has(id) && !customMap.has(id)) delete fresh[id]
    for (const c of customList) fresh[c.id] ??= this.defaultStateOf(c)
    for (const [id, patch] of Object.entries(updates)) if (fresh[id]) {
      fresh[id] = { ...fresh[id]!, ...patch }; if ('lastError' in patch && patch.lastError === undefined) delete (fresh[id] as { lastError?: string }).lastError
    }
    if (pausedAll) for (const id of Object.keys(fresh)) fresh[id] = { ...fresh[id]!, lastPrecheckResult: 'skipped_paused' }
    this.deps.store.setRaw(KV_PATROL_STATE, fresh)
  }
  start(): void { if (!this.timer) { this.timer = setInterval(() => { void this.tick().catch(() => undefined) }, this.tickIntervalMs); this.timer.unref?.() } }
  async stop(): Promise<void> {
    if (this.timer) { clearInterval(this.timer); this.timer = undefined }
    this.abortCtrl?.abort(); this.abortCtrl = undefined
    if (!this.inflight) return
    let t: ReturnType<typeof setTimeout> | undefined
    try { await Promise.race([this.inflight.catch(() => undefined), new Promise<void>(r => { t = setTimeout(r, 2000); t.unref?.() })]) } finally { if (t) clearTimeout(t) }
  }
  status(): { readonly running: boolean; readonly paused: boolean; readonly tickIntervalMs: number; readonly jobs: PatrolJobState[]; readonly customJobs: CustomPatrolJob[] } {
    const customJobs = this.loadCustomJobs(), states = this.loadStates()
    return { running: Boolean(this.timer), paused: Boolean(this.deps.getSettings().paused), tickIntervalMs: this.tickIntervalMs, jobs: [...BUILTIN_JOBS.map(b => states[b.id]!), ...customJobs.map(c => states[c.id] ?? this.defaultStateOf(c))], customJobs }
  }
  upsertCustomJob(input: { readonly id?: string; readonly name: string; readonly workspaceId: string; readonly precheckCommand: string; readonly intervalMs?: number; readonly cooldownMs?: number; readonly enabled?: boolean; readonly action?: 'notify' | 'readonly_task'; readonly taskPrompt?: string }): CustomPatrolJob {
    const name = typeof input.name === 'string' ? input.name.trim() : ''
    if (!name) throw httpErr(400, '巡检任务名称 name 不能为空')
    const ws = this.deps.getSettings().workspaces.find(w => w.id === input.workspaceId)
    if (!ws) throw httpErr(400, `找不到已注册工作区: ${input.workspaceId}`)
    const cmd = typeof input.precheckCommand === 'string' ? input.precheckCommand.trim() : ''
    if (!cmd) throw httpErr(400, '预检命令 precheckCommand 不能为空')
    this.validateCommandSafety(cmd, ws.repository)
    const intervalMs = input.intervalMs ?? 5 * 60_000, cooldownMs = input.cooldownMs ?? 10 * 60_000
    if (!Number.isFinite(intervalMs) || intervalMs < MIN_INTERVAL_MS) throw httpErr(400, `intervalMs 不能小于 ${MIN_INTERVAL_MS}ms`)
    if (!Number.isFinite(cooldownMs) || cooldownMs < MIN_INTERVAL_MS) throw httpErr(400, `cooldownMs 不能小于 ${MIN_INTERVAL_MS}ms`)
    const nowIso = this.now().toISOString(), jobs = this.loadCustomJobs(), id = input.id?.trim() || `patrol-${randomUUID().slice(0, 8)}`
    const idx = jobs.findIndex(j => j.id === id), prev = idx >= 0 ? jobs[idx] : undefined
    const job: CustomPatrolJob = { id, name, workspaceId: ws.id, precheckCommand: cmd, intervalMs, cooldownMs, enabled: input.enabled ?? prev?.enabled ?? true, action: input.action ?? prev?.action ?? 'notify', ...(input.taskPrompt?.trim() ? { taskPrompt: input.taskPrompt.trim() } : {}), createdAt: prev?.createdAt ?? nowIso, updatedAt: nowIso }
    if (idx >= 0) jobs[idx] = job; else jobs.push(job)
    this.deps.store.setRaw(KV_PATROL_JOBS, jobs)
    const states = this.loadStates()
    states[id] = { ...(states[id] ?? this.defaultStateOf(job)), name: job.name, enabled: job.enabled, intervalMs: job.intervalMs, cooldownMs: job.cooldownMs }
    this.deps.store.setRaw(KV_PATROL_STATE, states)
    return job
  }
  removeCustomJob(id: string): boolean {
    const jobs = this.loadCustomJobs(), next = jobs.filter(j => j.id !== id)
    if (next.length === jobs.length) return false
    this.deps.store.setRaw(KV_PATROL_JOBS, next)
    const states = this.loadStates(); delete states[id]; this.deps.store.setRaw(KV_PATROL_STATE, states)
    return true
  }
  runJobNow(jobId: string): Promise<PatrolTickResult> { return this.tick({ force: true, jobId }) }
  async tick(opts?: { readonly force?: boolean; readonly ignoreCooldown?: boolean; readonly jobId?: string }): Promise<PatrolTickResult> {
    if (this.inflight) {
      if (!opts?.force && !opts?.jobId) return this.inflight
      while (this.inflight) await this.inflight.catch(() => undefined)
    }
    const ctrl = new AbortController(); this.abortCtrl = ctrl
    const run = this.executeTick(ctrl.signal, opts).finally(() => {
      if (this.inflight === run) this.inflight = undefined
      if (this.abortCtrl === ctrl) this.abortCtrl = undefined
    })
    return (this.inflight = run)
  }
  private async executeTick(signal: AbortSignal, opts?: { readonly force?: boolean; readonly ignoreCooldown?: boolean; readonly jobId?: string }): Promise<PatrolTickResult> {
    if (this.deps.getSettings().paused) { this.mergeAndSaveStates({}, true); return { paused: true, ran: [] } }
    const states = this.loadStates(), customJobs = this.loadCustomJobs(), updates: Record<string, Partial<PatrolJobState>> = {}
    const nowMs = this.now().getTime(), nowIso = new Date(nowMs).toISOString(), force = Boolean(opts?.force), ignoreCooldown = Boolean(opts?.ignoreCooldown), ran: PatrolTickEntry[] = []
    const isDue = (st: PatrolJobState) => force || !st.lastRunAt || nowMs - Date.parse(st.lastRunAt) >= st.intervalMs
    const inCooldown = (st: PatrolJobState) => !force && Boolean(st.lastTriggeredAt && nowMs - Date.parse(st.lastTriggeredAt) < st.cooldownMs)

    for (const b of BUILTIN_JOBS) {
      if (signal.aborted || (opts?.jobId && opts.jobId !== b.id)) continue
      if (this.deps.getSettings().paused) { this.mergeAndSaveStates(updates, true); return { paused: true, ran } }
      const cur = states[b.id]!
      if (!cur.enabled || !isDue(cur) || inCooldown(cur)) continue
      const res = await this.runBuiltinJob(b.id, cur, nowMs, nowIso)
      updates[b.id] = { lastRunAt: nowIso, runCount: cur.runCount + 1, lastPrecheckResult: res.outcome, ...(res.outcome === 'triggered' ? { lastTriggeredAt: nowIso, triggerCount: cur.triggerCount + 1 } : {}), ...(res.outcome === 'error' ? (res.detail ? { lastError: res.detail } : {}) : { lastError: undefined }), ...(res.itemCooldowns ? { itemCooldowns: res.itemCooldowns } : {}) }
      ran.push({ jobId: b.id, outcome: res.outcome, ...(res.detail ? { detail: res.detail } : {}) })
    }
    for (const job of customJobs) {
      if (signal.aborted || (opts?.jobId && opts.jobId !== job.id) || !job.enabled) continue
      const curSettings = this.deps.getSettings()
      if (curSettings.paused) { this.mergeAndSaveStates(updates, true); return { paused: true, ran } }
      const cur = states[job.id] ?? this.defaultStateOf(job)
      if (!isDue(cur)) continue
      const res = await this.runCustomJob(job, cur, curSettings, signal, nowMs, nowIso, ignoreCooldown)
      updates[job.id] = { lastRunAt: nowIso, runCount: cur.runCount + 1, lastPrecheckResult: res.outcome, ...(res.dispatchedOrAlerted ? { lastTriggeredAt: nowIso, triggerCount: cur.triggerCount + 1 } : {}), ...(res.outcome === 'error' ? (res.detail ? { lastError: res.detail } : {}) : { lastError: undefined }) }
      ran.push({ jobId: job.id, outcome: res.outcome, ...(res.detail ? { detail: res.detail } : {}) })
    }
    this.mergeAndSaveStates(updates)
    if (!signal.aborted && !opts?.jobId && !this.deps.getSettings().paused && this.deps.onTickExtra) {
      await this.deps.onTickExtra(signal).catch(() => undefined)
    }
    return { paused: false, ran }
  }
  private async runBuiltinJob(id: BuiltinPatrolId, state: PatrolJobState, nowMs: number, nowIso: string): Promise<{ outcome: PatrolPrecheckOutcome; detail?: string; itemCooldowns?: Record<string, string> }> {
    try {
      if (id === 'stale-ticket-patrol') return await this.runStaleTicketPatrol(state, nowMs, nowIso)
      if (id === 'dreamer-scheduled') {
        if (!this.deps.hasDreamerModel()) return { outcome: 'idle', detail: 'no-dreamer-model' }
        const sid = this.deps.getActiveSessionId()
        if (!sid) return { outcome: 'idle', detail: 'no-active-session' }
        if (this.deps.isDreamDue && !this.deps.isDreamDue(sid)) return { outcome: 'idle', detail: 'not-due' }
        const rep = await this.deps.runScheduledDream(sid)
        return rep.status === 'completed' ? { outcome: 'triggered', detail: sid } : rep.status === 'failed' ? { outcome: 'error', detail: rep.detail ?? 'dream-failed' } : { outcome: 'idle', detail: rep.detail ?? rep.status }
      }
      const hasCand = this.deps.hasWorktreeGcCandidates ? this.deps.hasWorktreeGcCandidates() : this.defaultHasWorktreeGcCandidates()
      if (!hasCand) return { outcome: 'idle', detail: 'no-candidates' }
      const gc = await this.deps.runWorktreeGc()
      if (gc.removed > 0) this.deps.bus.emit('patrol.alert', { jobId: id, removed: gc.removed, at: nowIso }, nowIso)
      return gc.removed > 0 ? { outcome: 'triggered', detail: `removed=${gc.removed}` } : { outcome: 'idle', detail: 'nothing-removed' }
    } catch (err) { return { outcome: 'error', detail: err instanceof Error ? err.message : String(err) } }
  }
  private taskActivityMs(t: TaskRecord): number {
    const stamps = [t.createdAt, t.checkpoints?.at(-1)?.at, t.comments?.at(-1)?.at].map(s => (s ? Date.parse(s) : NaN)).filter(Number.isFinite)
    for (const p of [t.sessionFile, t.externalTracePath]) {
      if (p && existsSync(p)) try { stamps.push(statSync(p).mtimeMs) } catch { /* ignore */ }
    }
    return stamps.length ? Math.max(...stamps) : NaN
  }
  private async runStaleTicketPatrol(state: PatrolJobState, nowMs: number, nowIso: string): Promise<{ outcome: PatrolPrecheckOutcome; detail?: string; itemCooldowns: Record<string, string> }> {
    const thresholdMs = this.maxIdleMinutes * 60_000, nextCooldowns: Record<string, string> = {}
    for (const [k, v] of Object.entries(state.itemCooldowns ?? {})) if (nowMs - Date.parse(v) < state.cooldownMs * 2) nextCooldowns[k] = v
    const pendingRulings = this.deps.listPendingRulings().filter(r => r.status === 'pending')
    const ruledTaskIds = new Set(pendingRulings.map(r => r.taskId).filter((id): id is string => Boolean(id)))
    const candidates: Array<{ key: string; ticketId: string; label: string; staleMinutes: number; taskId?: string; rulingId?: string }> = []
    for (const t of this.deps.listTasks()) {
      if ((t.status !== 'running' && t.status !== 'waiting_approval') || (t.status === 'waiting_approval' && ruledTaskIds.has(t.id))) continue
      const actMs = this.taskActivityMs(t)
      if (Number.isFinite(actMs) && nowMs - actMs > thresholdMs) candidates.push({ key: `task:${t.id}`, ticketId: t.id, label: `任务 ${t.title || t.id} (${t.status})`, staleMinutes: Math.round((nowMs - actMs) / 60_000), taskId: t.id })
    }
    for (const r of pendingRulings) {
      const createdMs = Date.parse(r.createdAt)
      if (Number.isFinite(createdMs) && nowMs - createdMs > thresholdMs) candidates.push({ key: `ruling:${r.id}`, ticketId: r.taskId ?? r.id, label: `待裁决 ${r.question.slice(0, 60)}`, staleMinutes: Math.round((nowMs - createdMs) / 60_000), ...(r.taskId ? { taskId: r.taskId } : {}), rulingId: r.id })
    }
    if (candidates.length === 0) return { outcome: 'idle', itemCooldowns: nextCooldowns }
    const sop = this.getStaleSopEntry(); let alerted = 0
    for (const item of candidates) {
      const prevAt = nextCooldowns[item.key], elapsedMs = prevAt ? Math.max(0, nowMs - Date.parse(prevAt)) : Number.MAX_SAFE_INTEGER
      const verdict = await evaluateCompiledEntry(sop, { signal: 'ticket.stale', elapsedMs, isolation: 'I1', payload: { status: 'working', ticketId: item.ticketId, idleExceeded: true, ticketOpen: true, completedSteps: ['verify-heartbeat-timeout', 'confirm-open-ticket'] } })
      if (verdict.kind !== 'allow') continue
      nextCooldowns[item.key] = nowIso; alerted += 1
      this.deps.appender.append({ id: `patrol:stale:${item.key}:${nowMs}:${randomUUID().slice(0, 6)}`, at: nowIso, stream: `ticket:${item.ticketId}`, type: 'ticket.stale', source: { kind: 'standing-order', ref: 'stale-ticket-patrol' }, evidence: [], taint: 'trusted', payload: { ticketId: item.ticketId, itemKey: item.key, staleMinutes: item.staleMinutes, ...(item.rulingId ? { rulingId: item.rulingId } : {}) } })
      this.deps.bus.emit('patrol.alert', { jobId: 'stale-ticket-patrol', itemKey: item.key, ticketId: item.ticketId, staleMinutes: item.staleMinutes, at: nowIso }, nowIso)
      this.deps.appendFeed({ id: `patrol-stale-${item.key}-${nowMs}`, at: nowIso, role: 'system', kind: 'message', text: `巡检提醒：${item.label} 已静默超过 ${item.staleMinutes} 分钟，请留意是否需要介入。`, ...(item.taskId ? { taskId: item.taskId } : {}), ...(item.rulingId ? { rulingId: item.rulingId } : {}), meta: { jobId: 'stale-ticket-patrol', staleMinutes: item.staleMinutes } })
    }
    return alerted > 0 ? { outcome: 'triggered', detail: `alerted=${alerted}`, itemCooldowns: nextCooldowns } : { outcome: 'idle', detail: 'cooldown', itemCooldowns: nextCooldowns }
  }
  private defaultHasWorktreeGcCandidates(): boolean {
    const wtDir = join(this.deps.stateDir, 'worktrees')
    if (!existsSync(wtDir)) return false
    const active = new Set(this.deps.listTasks().filter(t => ACTIVE_STATUSES.has(t.status)).map(t => canonicalPath(t.workDir)))
    return readdirSync(wtDir, { withFileTypes: true }).some(e => e.isDirectory() && !active.has(canonicalPath(join(wtDir, e.name))))
  }
  private async runCustomJob(job: CustomPatrolJob, state: PatrolJobState, settings: Settings, signal: AbortSignal, nowMs: number, nowIso: string, ignoreCooldown: boolean): Promise<{ outcome: PatrolPrecheckOutcome; detail?: string; dispatchedOrAlerted?: boolean }> {
    const ws = settings.workspaces.find(w => w.id === job.workspaceId)
    if (!ws) return { outcome: 'error', detail: `工作区不存在: ${job.workspaceId}` }
    try { this.validateCommandSafety(job.precheckCommand, ws.repository) } catch (err) { return { outcome: 'error', detail: err instanceof Error ? err.message : String(err) } }
    const res = this.deps.runPrecheckCommand
      ? await this.deps.runPrecheckCommand({ command: job.precheckCommand, cwd: ws.repository, signal, timeoutMs: PRECHECK_TIMEOUT_MS })
      : await runSandboxedPrecheck({ command: job.precheckCommand, cwd: ws.repository, stateDir: this.deps.stateDir, signal, timeoutMs: PRECHECK_TIMEOUT_MS, checkSandbox: this.deps.isSandboxAvailable ?? isOsSandboxAvailable })
    if (res.noSandbox || res.aborted || res.timedOut || res.exitCode < 0) return { outcome: 'error', detail: res.noSandbox ? 'no-os-sandbox' : res.aborted ? 'aborted' : res.timedOut ? 'precheck-timeout' : `exit=${res.exitCode}` }
    if (res.exitCode === 0) return { outcome: 'idle' }
    const outSummary = scrubOutput([res.stdout, res.stderr].filter(Boolean).join('\n'))
    const outsideCooldown = ignoreCooldown || !state.lastTriggeredAt || nowMs - Date.parse(state.lastTriggeredAt) >= job.cooldownMs
    if (!outsideCooldown) return { outcome: 'triggered', detail: `cooldown(exit=${res.exitCode})`, dispatchedOrAlerted: false }
    this.deps.appender.append({ id: `patrol:precheck:${job.id}:${nowMs}:${randomUUID().slice(0, 6)}`, at: nowIso, stream: `patrol:${job.id}`, type: 'patrol.precheck_triggered', source: { kind: 'standing-order', ref: job.id }, evidence: [{ kind: 'command', ref: job.precheckCommand }], taint: 'derived', payload: { jobId: job.id, name: job.name, workspaceId: job.workspaceId, exitCode: res.exitCode, output: outSummary } })
    this.deps.bus.emit('patrol.alert', { jobId: job.id, name: job.name, workspaceId: job.workspaceId, exitCode: res.exitCode, output: outSummary, at: nowIso }, nowIso)
    this.deps.appendFeed({ id: `patrol-custom-${job.id}-${nowMs}`, at: nowIso, role: 'system', kind: 'message', text: `巡检「${job.name}」预检命中（exit=${res.exitCode}）${outSummary ? `：${outSummary.slice(0, 200)}` : ''}`, meta: { jobId: job.id, exitCode: res.exitCode } })
    if (job.action === 'readonly_task' && this.deps.dispatchReadonlyTask) {
      const base = job.taskPrompt || `巡检任务「${job.name}」预检命令返回非零退出码 ${res.exitCode}，请只读排查原因并给出简明结论。`
      try { await this.deps.dispatchReadonlyTask({ title: `巡检排查：${job.name}`, prompt: outSummary ? `${base}\n\n预检输出（已脱敏）：\n${outSummary}` : base, workspaceId: job.workspaceId }) }
      catch (err) { return { outcome: 'error', detail: err instanceof Error ? err.message : String(err), dispatchedOrAlerted: true } }
    }
    return { outcome: 'triggered', detail: `exit=${res.exitCode}`, dispatchedOrAlerted: true }
  }
}
