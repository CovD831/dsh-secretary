/** 做梦编排器的游标上限持久化、Skipped 报告构造与用量事件记账辅助（拆分自 dreamer.ts）。 */
import { randomUUID } from 'node:crypto'
import type { SpineAppender } from '../spine/types.ts'
import { listMemoryPages } from './codec.ts'
import type { DreamCursorState, DreamRunReport } from './dreamer.ts'
import type { DreamExtractOutcome } from './dreamer-llm.ts'
import type { SessionWindowSlice } from './session-window.ts'

const MAX_DREAM_CURSORS = 50
const M1_SUFFIX_RE = /^(.*)-(\d+)$/

export const normM1Topic = (s: string): string => s.trim().toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, '-')
export const normM1Statement = (s: string): string => s.trim().replace(/\s+/g, ' ').toLowerCase()

export async function loadPersistedM1State(memoryDir: string): Promise<{ topicCounts: Map<string, number>; statements: Set<string> }> {
  const topicCounts = new Map<string, number>(), statements = new Set<string>()
  const pages = await listMemoryPages(memoryDir, ['m1']).catch(() => [])
  for (const p of pages) {
    if (p.page.layer !== 'm1') continue
    for (const e of p.page.entries) {
      if (e.invalidatedBy) continue
      const st = normM1Statement(e.statement)
      if (st) statements.add(st)
      const tk = e.topicKey?.trim()
      if (!tk) continue
      const nk = normM1Topic(tk)
      topicCounts.set(nk, Math.max(topicCounts.get(nk) ?? 0, 1))
      const m = M1_SUFFIX_RE.exec(nk)
      if (m?.[1] && m[2]) {
        const num = Number(m[2])
        if (Number.isFinite(num) && num >= 2) topicCounts.set(m[1], Math.max(topicCounts.get(m[1]) ?? 0, num))
      }
    }
  }
  return { topicCounts, statements }
}

export function saveCappedCursors(
  save: (cursors: Record<string, DreamCursorState>) => void,
  cursors: Record<string, DreamCursorState>,
  keepId: string,
): void {
  const entries = Object.entries(cursors)
  if (entries.length <= MAX_DREAM_CURSORS) { save(cursors); return }
  const ranked = entries.map(([k, v], idx) => {
    const ms = v.lastRunAt ? Date.parse(v.lastRunAt) : 0
    return { k, v, idx, ms: Number.isFinite(ms) ? ms : 0 }
  })
  ranked.sort((a, b) => (b.k === keepId ? 1 : 0) - (a.k === keepId ? 1 : 0) || b.ms - a.ms || b.idx - a.idx)
  save(Object.fromEntries(ranked.slice(0, MAX_DREAM_CURSORS).map(x => [x.k, x.v])))
}

export function buildSkippedDreamReport(
  sessionId: string,
  trigger: DreamRunReport['trigger'],
  seq: number,
  detail: string,
  at: string,
  batchesProcessed = 0,
): DreamRunReport {
  return {
    sessionId, trigger, status: 'skipped', fromSeq: seq, throughSeq: seq, batchesProcessed,
    extracted: 0, accepted: 0, conflicted: 0, rejectedQuotes: 0, promotedM4: 0, demotedResident: 0, deduped: 0,
    detail, at,
  }
}

export function recordDreamBatchUsage(
  appender: SpineAppender,
  sessionId: string,
  slice: SessionWindowSlice,
  outcome: Extract<DreamExtractOutcome, { readonly ok: true }>,
  nowIso: string,
): void {
  const u = (outcome as { usage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; total?: number; costTotal?: number } }).usage
  if (!u || ((u.input ?? 0) <= 0 && (u.output ?? 0) <= 0 && (u.total ?? 0) <= 0)) return
  const inputTok = u.input ?? 0, outputTok = u.output ?? 0, cacheWrite = u.cacheWrite ?? 0
  const totalTok = u.total ?? (inputTok + outputTok + (u.cacheRead ?? 0) + cacheWrite)
  appender.append({
    id: `usage:dreamer:${sessionId}:${slice.fromSeq}-${slice.throughSeq}:${randomUUID().slice(0, 8)}`,
    at: nowIso, stream: 'memory:dream', type: 'usage.recorded', source: { kind: 'system', ref: 'dreamer' }, evidence: [], taint: 'trusted',
    payload: {
      taskId: `dream:${sessionId}`, mode: 'readonly', role: 'dreamer', model: outcome.model,
      tokens: { input: inputTok, output: outputTok, total: totalTok, ...(u.cacheRead ? { cacheRead: u.cacheRead } : {}), ...(cacheWrite ? { cacheWrite } : {}) },
      billableTokens: (inputTok + outputTok + cacheWrite) || totalTok, ...(u.costTotal !== undefined ? { costTotal: u.costTotal } : {}),
    },
  })
}
