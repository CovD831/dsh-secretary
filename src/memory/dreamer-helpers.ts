/** 做梦编排器的游标上限持久化、Skipped 报告构造与用量事件记账辅助（拆分自 dreamer.ts）。 */
import { randomUUID } from 'node:crypto'
import type { SpineAppender } from '../spine/types.ts'
import { listMemoryPages } from './codec.ts'
import type { DreamCursorState, DreamRunReport } from './dreamer.ts'
import type { DreamExtractCandidate, DreamExtractOutcome, DreamKnownWorkspace } from './dreamer-llm.ts'
import type { SessionWindowSlice } from './session-window.ts'

const MAX_DREAM_CURSORS = 50
const M1_SUFFIX_RE = /^(.*)-(\d+)$/

export const normM1Topic = (s: string): string => s.trim().toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, '-')
export const normM1Statement = (s: string): string => s.trim().replace(/\s+/g, ' ').toLowerCase()
const safeWsSlug = (raw?: string, fallback = 'default'): string =>
  (raw ?? '').trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64) || fallback
const META_CANCEL_RULE_RE = /(?:作废|废除|取消|撤销).{0,14}(?:规矩|规则|约定|习惯)|先前.*(?:作废|撤销|取消)/
const PROJECT_SCOPE_RE = /(?:项目|仓库|代码库|工作区|前端|后端|源码|组件|弹窗|单测|脚本|工作树|分支)/
const PROJECT_RULE_RE = /(?:规矩|规则(?!治理|引擎|模块|系统)|规范|约定|红线|禁令|必须|严禁|禁止|不得|一律|默认支持|不能|不可)/
const normLeakText = (s: string): string => s.toLowerCase().replace(/[\s，。；：、！？“”‘’「」『』（）()【】[\]`"'.,;:!?-]+/g, '')

function sharesBigramOverlap(a: string, b: string): boolean {
  const toBigrams = (t: string): Set<string> => {
    const res = new Set<string>()
    for (let i = 0; i < t.length - 1; i++) res.add(t.slice(i, i + 2))
    return res
  }
  const setA = toBigrams(a), setB = toBigrams(b)
  const minSize = Math.min(setA.size, setB.size)
  if (minSize < 6) return false
  let shared = 0
  for (const bg of setA) if (setB.has(bg)) shared += 1
  return shared >= 6 && shared / minSize >= 0.45
}

export interface DirectM3Entry {
  readonly workspaceKey: string
  readonly topicKey?: string
  readonly statement: string
  readonly verbatimQuote?: string
  readonly observedAtMs: number
}

export async function loadPersistedDirectM3State(memoryDir: string): Promise<DirectM3Entry[]> {
  const out: DirectM3Entry[] = []
  const pages = await listMemoryPages(memoryDir, ['m3']).catch(() => [])
  for (const p of pages) {
    if (p.page.layer !== 'm3') continue
    for (const e of p.page.entries) {
      if (e.sourceType !== 'user_direct' && e.sourceType !== 'user_ruling') continue
      const workspaceKey = e.scope.startsWith('workspace:') ? e.scope.slice(10) : ''
      const ms = Date.parse(e.observedAt)
      out.push({
        workspaceKey,
        ...(e.topicKey ? { topicKey: e.topicKey } : {}),
        statement: e.statement,
        ...(e.verbatimQuote ? { verbatimQuote: e.verbatimQuote } : {}),
        observedAtMs: Number.isFinite(ms) ? ms : 0,
      })
    }
  }
  return out
}

export function resolveKnownWorkspaceKey(
  rawKey: string | undefined,
  defaultWorkspace: string | undefined,
  known: readonly DreamKnownWorkspace[] | undefined,
): string | undefined {
  if (!known || known.length === 0) return safeWsSlug(rawKey ?? defaultWorkspace, 'default')
  for (const cand of [rawKey, defaultWorkspace]) {
    const needle = cand?.trim().toLowerCase()
    if (!needle || needle === 'default') continue
    const exact = known.find(w => w.id.toLowerCase() === needle || w.aliases?.some(a => a.trim().toLowerCase() === needle))
    if (exact) return exact.id
    if (needle.length >= 2) {
      const fuzzy = known.find(w => w.id.toLowerCase().includes(needle)
        || w.aliases?.some(a => { const al = a.trim().toLowerCase(); return al.length >= 2 && (al.includes(needle) || needle.includes(al)) }))
      if (fuzzy) return fuzzy.id
    }
  }
  return undefined
}

export function shouldDropGlobalCrossLayerLeak(
  cand: DreamExtractCandidate,
  effectiveLayer: 'm1' | 'm2' | 'm3',
  lineAtIso: string | undefined,
  directM3: readonly DirectM3Entry[],
  known: readonly DreamKnownWorkspace[] | undefined,
): boolean {
  if (effectiveLayer !== 'm1' && effectiveLayer !== 'm2') return false
  const rawFull = `${cand.statement} ${cand.verbatimQuote}`, lowerFull = rawFull.toLowerCase()
  const mentionsWs = Boolean(known?.some(w => [w.id, ...(w.aliases ?? [])].some(t => {
    const k = t.trim().toLowerCase()
    return k.length >= 2 && lowerFull.includes(k)
  })))
  const hasProjectScope = mentionsWs || PROJECT_SCOPE_RE.test(rawFull)
  const isMetaCancel = META_CANCEL_RULE_RE.test(rawFull)
  const lineMs = lineAtIso ? Date.parse(lineAtIso) : NaN
  const hasRecentM3 = directM3.some(m => (cand.topicKey && m.topicKey === cand.topicKey)
    || (Number.isFinite(lineMs) && m.observedAtMs > 0 && Math.abs(lineMs - m.observedAtMs) <= 10 * 60_000))
  const cStmt = normLeakText(cand.statement), cQuote = normLeakText(cand.verbatimQuote)
  const candTopic = cand.topicKey ? normM1Topic(cand.topicKey) : ''
  const overlapsDirectM3 = directM3.some(m => {
    if (candTopic && m.topicKey && normM1Topic(m.topicKey) === candTopic) return true
    const mStmt = normLeakText(m.statement), mQuote = m.verbatimQuote ? normLeakText(m.verbatimQuote) : ''
    if (cQuote.length >= 6 && (mStmt.includes(cQuote) || (mQuote.length >= 6 && (mQuote.includes(cQuote) || cQuote.includes(mQuote))))) return true
    if (cStmt.length >= 6 && mStmt.length >= 6 && (mStmt.includes(cStmt) || cStmt.includes(mStmt) || (mQuote.length >= 6 && cStmt.includes(mQuote)))) return true
    return sharesBigramOverlap(cStmt, mStmt)
  })
  if (isMetaCancel && (hasProjectScope || hasRecentM3)) return true
  if (overlapsDirectM3) return true
  if (hasProjectScope && PROJECT_RULE_RE.test(rawFull)) return true
  if (effectiveLayer === 'm2' && mentionsWs && (directM3.length > 0 || /(?:规矩|规则(?!治理|引擎|模块|系统)|约定|弹窗|前端|后端|测试|文档|项目)/.test(cand.statement))) return true
  return false
}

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
