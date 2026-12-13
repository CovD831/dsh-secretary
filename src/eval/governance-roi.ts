/** Governance ROI, self-calibrating approval oracle, SOP miner wrapper, and memory health report. */
import { randomUUID } from 'node:crypto'
import { basename } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { DepositDraft } from '../authoring/types.ts'
import { KV } from '../kv.ts'
import { computeMemoryBelievabilityMetrics } from '../memory/lifecycle.ts'
import type { MemoryBelievabilityMetrics } from '../memory/types.ts'
import { buildCalibratedGateRecord, calibrateProbability, computeExpectedCalibrationError, fitTemperatureScaler } from '../rsi/calibration.ts'
import { readM0Events } from '../rsi/online-collector.ts'
import { extractSessionStepSequence, mineWorkflowSopDrafts } from '../rsi/sop-miner.ts'
import { extractSessionPtr } from '../rsi/trace-bridge.ts'
import type {
  CalibratedDecision, CalibratedGateRecord, ExpectedCalibrationReport,
  JoinedSessionMetricRow, SessionStepTrace, TemperatureScaler,
} from '../rsi/types.ts'
import { redactValue } from '../spine/redact.ts'
import type { SourceRef, SpineAppender, SpineEnvelope } from '../spine/types.ts'
import type { StateStore } from '../storage/state-store.ts'
import type { PiSessionTraceStore } from '../trace/pi-adapter.ts'
import type { TraceEvent } from '../trace/types.ts'

const isRec = (v: unknown): v is Record<string, unknown> => Boolean(v && typeof v === 'object' && !Array.isArray(v))
const strOpt = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined)
const clamp01 = (v: number): number => Math.min(1, Math.max(0, v))

export interface ApprovalCalibrationSample {
  readonly rawScore: number
  readonly groundTruthBackfill: 'clean' | 'defect'
}

export interface ApprovalCalibrationCollection {
  readonly records: CalibratedGateRecord[]
  readonly samples: ApprovalCalibrationSample[]
  readonly matchedCount: number
  readonly cleanCount: number
  readonly defectCount: number
}

export type FitCalibrationResult =
  | {
    readonly ok: false; readonly state: 'unmeasured'; readonly reason: string
    readonly labeledCount: number; readonly cleanCount: number; readonly defectCount: number
    readonly minSamples: number; readonly scaler: null; readonly eceReport: ExpectedCalibrationReport
  }
  | {
    readonly ok: true; readonly state: 'measured'; readonly scaler: TemperatureScaler
    readonly eceBefore: ExpectedCalibrationReport; readonly eceAfter: ExpectedCalibrationReport
    readonly labeledCount: number
  }

function resolveMinSamples(raw?: number): number {
  if (raw === undefined) return 6
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 2) {
    throw Object.assign(new Error('minSamples 必须为 >= 2 的有限数字'), { statusCode: 400 })
  }
  return Math.floor(raw)
}

export function recordModuleOverrideReject(input: {
  readonly appender: SpineAppender; readonly moduleId: string
  readonly taskId?: string; readonly reason?: string; readonly now?: () => Date
}): SourceRef {
  const moduleId = input.moduleId?.trim() ?? ''
  if (!moduleId) throw Object.assign(new Error('moduleId 不能为空'), { statusCode: 400 })
  const taskId = strOpt(input.taskId)
  const rawReason = strOpt(input.reason)
  const reason = rawReason ? String(redactValue(rawReason).value) : undefined
  return input.appender.append({
    id: `mod:override-reject:${moduleId}:${randomUUID().slice(0, 10)}`,
    at: (input.now ?? (() => new Date()))().toISOString(),
    stream: 'governance:override',
    type: 'module.override_rejected',
    source: { kind: 'human', ref: 'boss' },
    evidence: taskId ? [{ kind: 'event', ref: `ticket:${taskId}` }] : [],
    taint: 'trusted',
    payload: { moduleId, ...(taskId ? { taskId } : {}), ...(reason ? { reason } : {}) },
  })
}

function parseDecision(p: Record<string, unknown>): CalibratedDecision {
  const band = p['bandDecision']
  if (band === 'allow' || band === 'deterministic_gate' || band === 'block' || band === 'ask') return band
  const raw = p['decision']
  if (raw === 'deny') return 'block'
  return (raw === 'allow' || raw === 'deterministic_gate' || raw === 'block' || raw === 'ask') ? raw : 'ask'
}

function parseThresholdBand(p: Record<string, unknown>): readonly [number, number] {
  const b = p['thresholdBand']
  if (Array.isArray(b) && b.length === 2) {
    const [lo, hi] = b
    if (typeof lo === 'number' && typeof hi === 'number' && Number.isFinite(lo) && Number.isFinite(hi) && lo >= 0 && lo <= hi && hi <= 1) {
      return [lo, hi]
    }
  }
  const t = typeof p['threshold'] === 'number' && Number.isFinite(p['threshold']) ? clamp01(p['threshold']) : 0.5
  return [Math.max(0, t - 0.3), Math.min(1, t + 0.3)]
}

export function collectApprovalCalibrationRecords(events: readonly SpineEnvelope[]): ApprovalCalibrationCollection {
  const preScreens: Array<{
    seq: number; gateId: string; callId: string; rawCallId?: string; ticketId: string; toolName?: string
    rawScore: number; calibratedProb: number; thresholdBand: readonly [number, number]; decision: CalibratedDecision
  }> = []
  const rulings: Array<{ seq: number; callId?: string; ticketId?: string; toolName?: string; gt: 'clean' | 'defect'; used: boolean }> = []

  for (const ev of events) {
    const p = isRec(ev.payload) ? ev.payload : {}
    const ticketId = strOpt(p['ticketId']) ?? (ev.stream.startsWith('ticket:') ? ev.stream.slice(7) || undefined : undefined)
    const callId = strOpt(p['callId']), toolName = strOpt(p['toolName'])
    if (ev.type === 'gate.calibrated_pre_screen') {
      const rawScore = p['rawScore']
      if (typeof rawScore !== 'number' || !Number.isFinite(rawScore) || rawScore < 0 || rawScore > 1) continue
      const calProb = typeof p['calibratedProb'] === 'number' && Number.isFinite(p['calibratedProb']) ? clamp01(p['calibratedProb']) : rawScore
      preScreens.push({
        seq: ev.seq, gateId: strOpt(p['gateId']) ?? 'approval.smart-auto', callId: callId ?? ev.id,
        ...(callId ? { rawCallId: callId } : {}), ticketId: ticketId ?? 'unknown', ...(toolName ? { toolName } : {}),
        rawScore, calibratedProb: calProb, thresholdBand: parseThresholdBand(p), decision: parseDecision(p),
      })
    } else if (ev.type === 'ruling.decided' && p['kind'] === 'tool_approval' && (p['decision'] === 'approve' || p['decision'] === 'reject')) {
      rulings.push({
        seq: ev.seq, ...(callId ? { callId } : {}), ...(ticketId ? { ticketId } : {}), ...(toolName ? { toolName } : {}),
        gt: p['falseBlock'] === true || p['decision'] === 'approve' ? 'clean' : 'defect', used: false,
      })
    }
  }

  const byCallId = new Map<string, number[]>()
  rulings.forEach((r, i) => { if (r.callId) byCallId.set(r.callId, [...(byCallId.get(r.callId) ?? []), i]) })
  const matchedGt = new Array<'clean' | 'defect' | undefined>(preScreens.length).fill(undefined)
  preScreens.forEach((ps, i) => {
    if (!ps.rawCallId) return
    const q = byCallId.get(ps.rawCallId) ?? []
    for (const rIdx of q) {
      const r = rulings[rIdx]!
      if (!r.used) { r.used = true; matchedGt[i] = r.gt; break }
    }
  })

  // Fallback queue join by (ticketId, toolName) strictly for ask/deterministic_gate events preceding the ruling.
  const byTicketTool = new Map<string, number[]>()
  rulings.forEach((r, i) => {
    if (!r.used && r.ticketId && r.toolName) {
      const k = `${r.ticketId}\u0000${r.toolName}`
      byTicketTool.set(k, [...(byTicketTool.get(k) ?? []), i])
    }
  })
  preScreens.forEach((ps, i) => {
    if (matchedGt[i] || !ps.toolName || ps.ticketId === 'unknown') return
    if (ps.decision !== 'ask' && ps.decision !== 'deterministic_gate') return
    const q = byTicketTool.get(`${ps.ticketId}\u0000${ps.toolName}`) ?? []
    for (const rIdx of q) {
      const r = rulings[rIdx]!
      if (r.used || r.seq <= ps.seq) continue
      if (ps.rawCallId && r.callId && ps.rawCallId !== r.callId) continue
      r.used = true; matchedGt[i] = r.gt; break
    }
  })

  const samples: ApprovalCalibrationSample[] = []
  let cleanCount = 0, defectCount = 0
  const records: CalibratedGateRecord[] = preScreens.map((ps, i) => {
    const gt = matchedGt[i]
    if (gt) {
      samples.push({ rawScore: ps.rawScore, groundTruthBackfill: gt })
      if (gt === 'clean') cleanCount += 1; else defectCount += 1
    }
    return {
      gateId: ps.gateId, callId: ps.callId, ticketId: ps.ticketId, rawScore: ps.rawScore,
      calibratedProb: ps.calibratedProb, thresholdBand: ps.thresholdBand, decision: ps.decision,
      ...(gt ? { groundTruthBackfill: gt } : {}),
    }
  })
  return { records, samples, matchedCount: samples.length, cleanCount, defectCount }
}

export async function getCalibrationStatus(input: {
  readonly db?: DatabaseSync; readonly memoryDir?: string
  readonly store: StateStore; readonly minSamples?: number; readonly now?: () => Date
}) {
  const minSamples = resolveMinSamples(input.minSamples)
  const collected = collectApprovalCalibrationRecords(await readM0Events({ db: input.db, memoryDir: input.memoryDir }))
  const labeledCount = collected.matchedCount
  const hasLowBand = collected.samples.some(s => s.rawScore < 0.3), hasHighBand = collected.samples.some(s => s.rawScore >= 0.3)
  return {
    currentScaler: input.store.get(KV.governance.temperatureScaler) ?? null,
    eceReport: computeExpectedCalibrationError(collected.records),
    labeledCount, cleanCount: collected.cleanCount, defectCount: collected.defectCount, minSamples,
    readyToFit: collected.cleanCount > 0 && collected.defectCount > 0 && labeledCount >= minSamples && hasLowBand && hasHighBand,
  }
}

export async function fitAndPersistCalibration(input: {
  readonly db?: DatabaseSync; readonly memoryDir?: string; readonly store: StateStore
  readonly appender: SpineAppender; readonly minSamples?: number; readonly now?: () => Date
}): Promise<FitCalibrationResult> {
  const minSamples = resolveMinSamples(input.minSamples)
  const collected = collectApprovalCalibrationRecords(await readM0Events({ db: input.db, memoryDir: input.memoryDir }))
  const eceBefore = computeExpectedCalibrationError(collected.records), labeledCount = collected.matchedCount
  const fail = (reason: string): FitCalibrationResult => ({
    ok: false, state: 'unmeasured', reason, labeledCount,
    cleanCount: collected.cleanCount, defectCount: collected.defectCount, minSamples, scaler: null, eceReport: eceBefore,
  })
  if (labeledCount < minSamples) return fail(`已回填样本不足 (${labeledCount} < ${minSamples})，保持 unmeasured`)
  if (collected.cleanCount === 0 || collected.defectCount === 0) return fail('样本仅含单一类别，保持 unmeasured')
  if (!collected.samples.some(s => s.rawScore < 0.3) || !collected.samples.some(s => s.rawScore >= 0.3)) {
    return fail('样本仅覆盖单侧风险带（缺少 <0.3 低分或 >=0.3 高分对照），拒绝外推拟合，保持 unmeasured')
  }
  const scaler = fitTemperatureScaler(collected.samples)
  if (!scaler.fitted) return fail('温度缩放拟合未满足条件 (fitted=false)，保持 unmeasured')
  if (calibrateProbability(0.18, scaler) >= 0.2) {
    return fail('拟合结果将安全分值 (<0.2) 外推越过审批阈值，保持 unmeasured')
  }

  const postRecords = collected.records.map(r => buildCalibratedGateRecord({
    gateId: r.gateId, callId: r.callId, ticketId: r.ticketId, rawScore: r.rawScore,
    ...(r.groundTruthBackfill ? { groundTruthBackfill: r.groundTruthBackfill } : {}),
  }, scaler, r.thresholdBand))
  const eceAfter = computeExpectedCalibrationError(postRecords)
  input.store.set(KV.governance.temperatureScaler, scaler)
  input.appender.append({
    id: `oracle:calibrated:${randomUUID().slice(0, 10)}`,
    at: (input.now ?? (() => new Date()))().toISOString(),
    stream: 'oracle:calibration', type: 'oracle.calibrated',
    source: { kind: 'system', ref: 'governance-roi' }, evidence: [], taint: 'trusted',
    payload: {
      scaler, labeledCount, cleanCount: collected.cleanCount, defectCount: collected.defectCount,
      eceBefore: eceBefore.ece ?? null, eceAfter: eceAfter.ece ?? null,
    },
  })
  return { ok: true, state: 'measured', scaler, eceBefore, eceAfter, labeledCount }
}

export async function computeGovernanceSopDrafts(input: {
  readonly db?: DatabaseSync; readonly memoryDir?: string
  readonly traceStore: Pick<PiSessionTraceStore, 'listSessions' | 'readAll'>; readonly minSupport?: number
}): Promise<{ readonly scannedEvents: number; readonly scannedSessions: number; readonly drafts: DepositDraft[] }> {
  const events = await readM0Events({ db: input.db, memoryDir: input.memoryDir })
  const recent = [...input.traceStore.listSessions()]
    .sort((a, b) => (Date.parse(a.createdAt ?? '') || 0) - (Date.parse(b.createdAt ?? '') || 0)).slice(-40)
  const rawBySession = new Map<string, readonly TraceEvent[]>(), stepsBySession = new Map<string, readonly SessionStepTrace[]>()
  for (const meta of recent) {
    const raw = await input.traceStore.readAll(meta.filePath ?? meta.sessionId)
    if (!raw?.length) continue
    rawBySession.set(meta.sessionId, raw)
    if (meta.filePath) { const stem = basename(meta.filePath, '.jsonl'); if (!rawBySession.has(stem)) rawBySession.set(stem, raw) }
  }
  const joinedSessionMetrics: JoinedSessionMetricRow[] = []
  for (const ev of events) {
    const ptr = extractSessionPtr(ev), raw = ptr ? rawBySession.get(ptr.sessionId) : undefined
    if (!ptr || !raw) continue
    let steps: readonly SessionStepTrace[]
    if (ptr.fromSeq !== undefined || ptr.toSeq !== undefined) {
      steps = extractSessionStepSequence(raw.filter(e =>
        (ptr.fromSeq === undefined || Number(e.seq) >= ptr.fromSeq) && (ptr.toSeq === undefined || Number(e.seq) <= ptr.toSeq)))
    } else {
      steps = stepsBySession.get(ptr.sessionId) ?? extractSessionStepSequence(raw)
      stepsBySession.set(ptr.sessionId, steps)
    }
    joinedSessionMetrics.push({
      envelopeSeq: ev.seq, envelopeId: ev.id, eventType: ev.type, stream: ev.stream,
      ...(ev.causationId !== undefined ? { causationId: ev.causationId } : {}),
      ...(ev.correlationId !== undefined ? { correlationId: ev.correlationId } : {}),
      sessionId: ptr.sessionId, ...(ptr.commit ? { commit: ptr.commit } : {}), metricsState: 'partial',
      toolCalls: steps.length, commandExitCodes: [], failedCommandCount: steps.filter(s => s.isError).length,
      durationMs: undefined, tokens: undefined, steps,
    })
  }
  const drafts = mineWorkflowSopDrafts({ events, joinedSessionMetrics, minSupport: input.minSupport ?? 2 })
  return { scannedEvents: events.length, scannedSessions: recent.length, drafts }
}

export async function computeMemoryHealthReport(input: {
  readonly memoryDir: string; readonly db?: DatabaseSync; readonly now?: Date | string | (() => Date)
}): Promise<MemoryBelievabilityMetrics> {
  const events = await readM0Events({ db: input.db, memoryDir: input.memoryDir })
  return computeMemoryBelievabilityMetrics(input.memoryDir, events, typeof input.now === 'function' ? input.now() : input.now)
}
