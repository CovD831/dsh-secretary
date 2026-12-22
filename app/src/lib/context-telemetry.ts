/** 工位上下文/缓存水位格式化与 Browser Check 报错回传文本构造器。 */
import type { BrowserCheckResponse, TokenUsage } from '../types.ts'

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
  if (result.screenshotFile) lines.push(`- 截图文件：${result.screenshotFile}${screenshotUrl ? ` (${screenshotUrl})` : ''}`)
  return lines.join('\n')
}
