/** 工位上下文/缓存水位格式化与 Browser Check 报错回传文本构造器。 */
import type { BrowserCheckResponse, FeedEntry, ThreadRecord, ThreadTimelineItem, TokenUsage, TurnTelemetrySnapshot } from '../types.ts'

export interface ContextTelemetryView {
  readonly label: string
  readonly title: string
  readonly warn: boolean
  readonly cachePct?: number
}

function fmtCompactTok(n: number): string {
  if (n >= 1000) return `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k`
  return `${Math.round(n)}`
}

export function formatContextTelemetry(
  tokens?: TokenUsage,
  maxTaskTokens?: number | null,
): ContextTelemetryView | null {
  if (!tokens || tokens.total <= 0) return null
  const totalStr = fmtCompactTok(tokens.total)
  const hasCacheField = typeof tokens.cacheRead === 'number'
  const cacheRead = hasCacheField ? tokens.cacheRead! : 0
  const inputTotal = (tokens.input ?? 0) + cacheRead
  const cachePct = cacheRead > 0 && inputTotal > 0
    ? Math.round((cacheRead / inputTotal) * 100)
    : (hasCacheField && cacheRead === 0 && (tokens.input ?? 0) >= 20_000 ? 0 : undefined)
  const billable = tokens.billable ?? tokens.total
  const hasCap = typeof maxTaskTokens === 'number' && maxTaskTokens > 0
  const warn = (hasCap && billable >= maxTaskTokens * 0.8) || tokens.total >= 120_000
  const label = cachePct !== undefined ? `${totalStr} · 缓存 ${cachePct}%` : `${totalStr} tok`
  const parts = [`累计 ${tokens.total} tok`]
  if (tokens.billable !== undefined) parts.push(`净计费 ${tokens.billable}`)
  if (cacheRead > 0) parts.push(`缓存命中 ${cacheRead}`)
  if (cachePct === 0) parts.push('暂未命中提示缓存（常见于间隔超 5 分钟、切换模型或上游未透传缓存键）')
  if (hasCap) parts.push(`单任务上限 ${maxTaskTokens}`)
  if (warn) parts.push('接近上限，建议 /handoff 或新开会话')
  return { label, title: parts.join(' · '), warn, ...(cachePct !== undefined ? { cachePct } : {}) }
}

export function formatBrowserCheckFeedback(resp: BrowserCheckResponse): string {
  const { result, screenshotUrl } = resp
  const lines = [
    `请检查并修复以下浏览器验真结果：`,
    `- 地址：${result.url}${result.httpStatus ? ` (HTTP ${result.httpStatus})` : ''}`,
    `- 状态：${result.status}${result.reason ? `（${result.reason}）` : ''} · 耗时 ${result.durationMs}ms`,
  ]
  const failedAsserts = result.assertionResults.filter(a => !a.passed)
  if (failedAsserts.length > 0) {
    lines.push('- 失败断言：')
    for (const a of failedAsserts.slice(0, 8)) lines.push(`  - [${a.assertion.kind}] ${a.detail}`)
  }
  if (result.pageErrors.length > 0) {
    lines.push('- 页面未捕获异常：')
    for (const e of result.pageErrors.slice(0, 6)) lines.push(`  - ${e}`)
  }
  if (result.consoleErrors.length > 0) {
    lines.push('- Console 报错：')
    for (const e of result.consoleErrors.slice(0, 6)) lines.push(`  - ${e}`)
  }
  if (result.failedRequests.length > 0) {
    lines.push('- 失败网络请求：')
    for (const r of result.failedRequests.slice(0, 6)) lines.push(`  - HTTP ${r.status} ${r.url}`)
  }
  if (result.evidenceMeta || result.annotatedBoxes?.length) {
    const meta = result.evidenceMeta
    const parts = [
      meta ? `env=${meta.env}` : '',
      meta?.sha ? `sha=${meta.sha}` : '',
      meta ? `视口 ${meta.viewport}` : '',
      result.annotatedBoxes?.length ? `红框 ${result.annotatedBoxes.length} 处` : '',
    ].filter(Boolean)
    if (parts.length > 0) lines.push(`- 证据绑定：${parts.join(' · ')}`)
  }
  if (result.screenshotFile) lines.push(`- 截图文件：${result.screenshotFile}${screenshotUrl ? ` (${screenshotUrl})` : ''}`)
  return lines.join('\n')
}

export interface ComposerTelemetryView {
  readonly ttftText?: string
  readonly speedText?: string
  readonly totalTokText?: string
  readonly cacheHitText?: string
  readonly warn: boolean
  readonly detailRows: ReadonlyArray<readonly [string, string]>
}

export function fmtCompactTokens(n: number): string {
  const safe = Math.max(0, n)
  if (safe >= 1_000_000) return `${(safe / 1_000_000).toFixed(safe >= 100_000_000 ? 0 : 1).replace(/\.0$/, '')}M`
  if (safe >= 100_000) return `${Math.round(safe / 1000)}k`
  if (safe >= 1_000) return `${(safe / 1000).toFixed(1).replace(/\.0$/, '')}k`
  return `${Math.round(safe)}`
}

export function fmtDurationCompact(ms: number): string {
  const safe = Math.max(0, Math.round(ms))
  if (safe < 1000) return `${safe}ms`
  if (safe < 60_000) return `${(safe / 1000).toFixed(1).replace(/\.0$/, '')}s`
  const totalSec = Math.round(safe / 1000)
  return `${Math.floor(totalSec / 60)}m ${totalSec % 60}s`
}

export function computeCacheHitPct(tokens?: TokenUsage): number | undefined {
  if (!tokens) return undefined
  const cacheRead = tokens.cacheRead ?? 0
  const promptTotal = (tokens.input ?? 0) + cacheRead + (tokens.cacheWrite ?? 0)
  if (promptTotal <= 0) return undefined
  if (cacheRead > 0) return Math.round((cacheRead / promptTotal) * 100)
  if (typeof tokens.cacheRead === 'number' && (tokens.input ?? 0) >= 20_000) return 0
  return undefined
}

function shortModelName(model?: string): string | undefined {
  const m = model?.trim()
  if (!m) return undefined
  const idx = m.lastIndexOf('/')
  return idx >= 0 ? (m.slice(idx + 1).trim() || m) : m
}

function isTokenUsageLike(v: unknown): v is TokenUsage {
  return Boolean(v && typeof v === 'object' && typeof (v as TokenUsage).total === 'number' && typeof (v as TokenUsage).input === 'number' && typeof (v as TokenUsage).output === 'number')
}

export function extractTurnTelemetry(meta?: Record<string, unknown>): TurnTelemetrySnapshot | undefined {
  const raw = meta?.telemetry
  if (!raw || typeof raw !== 'object') return undefined
  return typeof (raw as TurnTelemetrySnapshot).durationMs === 'number' ? raw as TurnTelemetrySnapshot : undefined
}

function sumTokens(list: readonly TokenUsage[]): TokenUsage | undefined {
  if (list.length === 0) return undefined
  let input = 0, output = 0, cacheRead = 0, cacheWrite = 0, total = 0, billable = 0, hasBillable = false
  for (const t of list) {
    input += t.input; output += t.output; cacheRead += t.cacheRead ?? 0; cacheWrite += t.cacheWrite ?? 0; total += t.total
    if (typeof t.billable === 'number') { billable += t.billable; hasBillable = true }
  }
  if (total <= 0) return undefined
  return { input, output, ...(cacheRead > 0 ? { cacheRead } : {}), ...(cacheWrite > 0 ? { cacheWrite } : {}), ...(hasBillable ? { billable } : {}), total }
}

function latestAssistantTelemetry(timeline?: readonly ThreadTimelineItem[]): TurnTelemetrySnapshot | undefined {
  if (!timeline) return undefined
  for (let i = timeline.length - 1; i >= 0; i--) {
    const it = timeline[i]!
    if (it.kind === 'assistant_message' && !it.streaming && it.telemetry) return it.telemetry
  }
  return undefined
}

export function resolveComposerTelemetry(input: {
  readonly mode: 'thread' | 'secretary'
  readonly thread?: ThreadRecord
  readonly timeline?: readonly ThreadTimelineItem[]
  readonly feed?: readonly FeedEntry[]
  readonly maxTaskTokens?: number | null
}): ComposerTelemetryView | null {
  let tokens: TokenUsage | undefined
  let costTotal = 0
  let lastTurn: TurnTelemetrySnapshot | undefined
  let turns = 0

  if (input.mode === 'thread') {
    tokens = input.thread?.tokens
    costTotal = input.thread?.costTotal ?? 0
    lastTurn = input.thread?.lastTelemetry ?? latestAssistantTelemetry(input.timeline)
    turns = (input.timeline ?? []).filter(i => i.kind === 'user_message').length
  } else {
    const feed = input.feed ?? []
    let startIdx = 0
    for (let i = feed.length - 1; i >= 0; i--) {
      if (feed[i]!.role === 'system' && feed[i]!.id.startsWith('sys-reset-')) { startIdx = i + 1; break }
    }
    const postReset = feed.slice(startIdx)
    const turnTokList: TokenUsage[] = []
    let latestSessionTokens: TokenUsage | undefined
    for (const entry of postReset) {
      if (entry.role === 'boss') turns += 1
      if (entry.role !== 'secretary' || entry.kind !== 'message') continue
      const tel = extractTurnTelemetry(entry.meta)
      if (tel) {
        lastTurn = tel
        if (tel.tokens && tel.tokens.total > 0) turnTokList.push(tel.tokens)
        if ((tel.costTotal ?? 0) > 0) costTotal += tel.costTotal!
      }
      if (isTokenUsageLike(entry.meta?.sessionTokens) && entry.meta.sessionTokens.total > 0) {
        latestSessionTokens = entry.meta.sessionTokens
      }
    }
    tokens = latestSessionTokens ?? sumTokens(turnTokList)
  }

  const ttftText = lastTurn?.ttftMs !== undefined ? `TTFT ${fmtDurationCompact(lastTurn.ttftMs)}` : undefined
  const speedText = lastTurn?.tokPerSec !== undefined ? `${lastTurn.tokPerSec} token/s` : undefined
  const hasTokens = Boolean(tokens && tokens.total > 0)
  const totalTokText = hasTokens ? `${fmtCompactTokens(tokens!.total)} tok` : undefined
  const cachePct = hasTokens ? computeCacheHitPct(tokens) : undefined
  const cacheHitText = cachePct !== undefined ? `缓存命中 ${cachePct}%` : undefined
  if (!ttftText && !speedText && !totalTokText) return null

  const billable = tokens?.billable ?? tokens?.total ?? 0
  const hasCap = typeof input.maxTaskTokens === 'number' && input.maxTaskTokens > 0
  const warn = hasTokens && ((hasCap && billable >= input.maxTaskTokens! * 0.8) || tokens!.total >= 120_000)

  const detailRows: Array<readonly [string, string]> = []
  if (hasTokens) detailRows.push(['输入 / 输出', `${fmtCompactTokens(tokens!.input)} / ${fmtCompactTokens(tokens!.output)}`])
  if (cachePct !== undefined) detailRows.push(['缓存命中', `${cachePct}%${tokens?.cacheRead ? ` (${fmtCompactTokens(tokens.cacheRead)})` : ''}`])
  if (lastTurn?.ttftMs !== undefined) detailRows.push(['首包延迟 (TTFT)', fmtDurationCompact(lastTurn.ttftMs)])
  if (lastTurn?.tokPerSec !== undefined) detailRows.push(['输出速度', `${lastTurn.tokPerSec} token/s`])
  if (lastTurn?.durationMs !== undefined) detailRows.push(['上一轮耗时', fmtDurationCompact(lastTurn.durationMs)])
  if (costTotal > 0) detailRows.push(['累计费用', `$${costTotal.toFixed(costTotal >= 1 ? 2 : 4)}`])
  if (turns > 0) detailRows.push(['对话轮数', `${turns} 轮`])

  return {
    ...(ttftText ? { ttftText } : {}),
    ...(speedText ? { speedText } : {}),
    ...(totalTokText ? { totalTokText } : {}),
    ...(cacheHitText ? { cacheHitText } : {}),
    warn,
    detailRows,
  }
}

export function formatMessageTelemetryParts(telemetry?: TurnTelemetrySnapshot, fallbackModel?: string): string[] {
  if (!telemetry) return []
  const cachePct = computeCacheHitPct(telemetry.tokens)
  const tokPart = telemetry.tokens && telemetry.tokens.total > 0
    ? `${fmtCompactTokens(telemetry.tokens.total)} tok${cachePct !== undefined && cachePct > 0 ? ` (缓存 ${cachePct}%)` : ''}`
    : ''
  return [
    shortModelName(telemetry.model ?? fallbackModel) ?? '',
    fmtDurationCompact(telemetry.durationMs),
    telemetry.ttftMs !== undefined ? `TTFT ${fmtDurationCompact(telemetry.ttftMs)}` : '',
    telemetry.tokPerSec !== undefined ? `${telemetry.tokPerSec} token/s` : '',
    tokPart,
  ].filter(Boolean)
}
