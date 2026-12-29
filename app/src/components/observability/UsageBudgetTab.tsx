/** 态势「用量与预算」页签：4 KPI + 80%/100% 预算水位条 + 未计量按次数保护标注 + 今日自治简报。 */
import { ArrowUpRight } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { fmtCompactTokens } from '../../lib/context-telemetry'
import { buildFleetHeaders, fleetFetch, resolveApiUrl } from '../../lib/fleet-store'
import { requestGovSection } from '../../lib/gov-deep-link'
import type { AppSettings, ThreadRecord, TokenUsage } from '../../types'
import type { GovTabId } from '../governance/GovernanceModal'
import { HarnessIcon } from '../HarnessIcon'

interface DailyDigestSummary {
  readonly date: string
  readonly tasks?: readonly unknown[]
  readonly threads?: readonly unknown[]
  readonly workItems?: readonly unknown[]
  readonly humanTax?: {
    readonly falseBlockCount?: number
    readonly medianHumanWaitMs?: number | null
    readonly autonomousSettleRate?: number | null
  }
}

const STATUS_TEXT: Readonly<Record<ThreadRecord['status'], string>> = {
  running: '运行中', waiting_approval: '待审批', blocked_prereq: '缺件阻塞', resting: '休眠', error: '异常', idle: '空闲',
}

function calcBillable(t: TokenUsage): number {
  if (typeof t.billable === 'number' && t.billable >= 0) return t.billable
  const nonCached = t.input + t.output + (t.cacheWrite ?? 0)
  return nonCached > 0 ? nonCached : t.total
}

function formatUsd(amount: number): string {
  return amount >= 1 ? `$${amount.toFixed(2)}` : `$${amount.toFixed(4)}`
}

export function UsageBudgetTab(props: {
  readonly threads: readonly ThreadRecord[]
  readonly settings?: AppSettings
  readonly onOpenThread: (id: string) => void
  readonly onOpenSettings: (tab: GovTabId) => void
}) {
  const [digest, setDigest] = useState<DailyDigestSummary | null>(null)

  useEffect(() => {
    let live = true
    void fleetFetch(resolveApiUrl('/api/eval/daily-digest'), { headers: buildFleetHeaders() })
      .then(r => (r.ok ? r.json() : null))
      .then((d: DailyDigestSummary | null) => { if (live && d) setDigest(d) })
      .catch(() => undefined)
    return () => { live = false }
  }, [])

  const stats = useMemo(() => {
    let totalTok = 0, billableTok = 0, inputSum = 0, outputSum = 0, cacheReadSum = 0
    let costSum = 0, costThreads = 0, tokThreads = 0, runningCount = 0
    const rows: Array<{ readonly th: ThreadRecord; readonly billable: number; readonly total: number }> = []
    for (const th of props.threads) {
      if (th.status === 'running' || th.status === 'waiting_approval') runningCount += 1
      const tk = th.tokens
      const billable = tk ? calcBillable(tk) : 0
      if (tk && tk.total > 0) {
        tokThreads += 1
        totalTok += tk.total; billableTok += billable
        inputSum += tk.input; outputSum += tk.output; cacheReadSum += tk.cacheRead ?? 0
        rows.push({ th, billable, total: tk.total })
      }
      if (typeof th.costTotal === 'number' && th.costTotal > 0) { costSum += th.costTotal; costThreads += 1 }
    }
    rows.sort((a, b) => b.billable - a.billable || b.total - a.total)
    const denom = inputSum + cacheReadSum
    const cacheHitText = cacheReadSum > 0 && denom > 0 ? `${Math.round((cacheReadSum / denom) * 100)}%` : '—'
    const costText = costSum > 0 ? formatUsd(costSum) : '未计量（按次数保护）'
    const costSub = costSum > 0
      ? (costThreads === tokThreads ? '已加载会话全量计价' : `部分计价 (${costThreads}/${tokThreads} 会话)`)
      : (tokThreads > 0 ? '无单价或订阅 CLI · 启用次数熔断保护' : '暂无已记录用量')
    return { totalTok, billableTok, inputSum, outputSum, cacheReadSum, cacheHitText, costText, costSub, runningCount, topRows: rows.slice(0, 10) }
  }, [props.threads])

  const maxTaskTokens = props.settings?.maxTaskTokens
  const topTaskPct = maxTaskTokens && stats.topRows[0] ? Math.min(100, Math.round((stats.topRows[0].total / maxTaskTokens) * 100)) : null

  const openBudgetSettings = () => {
    requestGovSection('permissions', 'budget-watermarks')
    props.onOpenSettings('settings')
  }

  return (
    <section className="obs-section" data-testid="obs-usage-section">
      <div className="obs-section-head">
        <h2 className="obs-section-title">实时用量与预算水位</h2>
        <span className="obs-section-note">统计当前已加载工位会话，80% 软预警 / 100% 请求前硬停</span>
      </div>

      <div className="obs-kpi-grid">
        <div className="obs-kpi-card">
          <span className="obs-kpi-label">活跃工位净消耗</span>
          <strong className="obs-kpi-value mono tabular" data-testid="obs-kpi-billable">{fmtCompactTokens(stats.billableTok)}</strong>
          <span className="obs-kpi-sub tabular">运行中 {stats.runningCount} · 已加载 {props.threads.length} 工位</span>
        </div>
        <div className="obs-kpi-card">
          <span className="obs-kpi-label">已加载总吞吐</span>
          <strong className="obs-kpi-value mono tabular" data-testid="obs-kpi-total">{fmtCompactTokens(stats.totalTok)}</strong>
          <span className="obs-kpi-sub tabular">含缓存读取 {fmtCompactTokens(stats.cacheReadSum)}</span>
        </div>
        <div className="obs-kpi-card">
          <span className="obs-kpi-label">缓存命中率</span>
          <strong className="obs-kpi-value mono tabular" data-testid="obs-kpi-cache">{stats.cacheHitText}</strong>
          <span className="obs-kpi-sub tabular">输入 {fmtCompactTokens(stats.inputSum)} · 输出 {fmtCompactTokens(stats.outputSum)}</span>
        </div>
        <div className="obs-kpi-card">
          <span className="obs-kpi-label">已记录估算费用</span>
          <strong className="obs-kpi-value mono tabular" data-testid="obs-kpi-cost">{stats.costText}</strong>
          <span className="obs-kpi-sub tabular">{stats.costSub}</span>
        </div>
      </div>

      <div className="obs-card budget-meter-card" data-testid="obs-budget-watermarks">
        <div className="obs-section-head">
          <strong className="obs-section-title">预算与次数保护水位（80% 预警 · 100% 请求前硬停）</strong>
          <span className="pill">{stats.costText === '未计量（按次数保护）' ? '未计量（按次数保护）' : '双维度受控'}</span>
        </div>
        <div className="budget-meter-list">
          <div className="budget-meter-row">
            <span className="obs-kpi-sub">单工位 Token 上限</span>
            <span className="mono tabular obs-kpi-sub">
              {maxTaskTokens ? `${fmtCompactTokens(stats.topRows[0]?.total ?? 0)} / ${fmtCompactTokens(maxTaskTokens)} (${topTaskPct ?? 0}%)` : '未设上限 · 建议在「授权与预算闸」配置'}
            </span>
          </div>
          <div className="budget-meter-row">
            <span className="obs-kpi-sub">付费媒体与检索次限保护</span>
            <span className="mono tabular obs-kpi-sub">媒体单任务 10 次 / 日 50 次 · Web API 日 200 次（无单价自动按次数保护）</span>
          </div>
        </div>
      </div>

      {digest && (
        <div className="obs-card" data-testid="obs-daily-digest-card">
          <div className="obs-section-head">
            <strong className="obs-section-title">今日自治与协同税简报 ({digest.date})</strong>
            <span className="obs-section-note tabular">
              工位 {digest.threads?.length ?? 0} · 任务 {digest.tasks?.length ?? 0} · 事项 {digest.workItems?.length ?? 0}
            </span>
          </div>
          <div className="budget-meter-row">
            <span className="obs-kpi-sub">
              自闭环率：{typeof digest.humanTax?.autonomousSettleRate === 'number' ? `${Math.round(digest.humanTax.autonomousSettleRate * 100)}%` : '未测'}
            </span>
            <span className="obs-kpi-sub">
              中位等待：{typeof digest.humanTax?.medianHumanWaitMs === 'number' ? `${Math.round(digest.humanTax.medianHumanWaitMs)}ms` : '—'} · 误拦 {digest.humanTax?.falseBlockCount ?? 0}
            </span>
          </div>
        </div>
      )}

      {stats.topRows.length > 0 && (
        <div className="obs-card obs-table-card">
          <div className="obs-table-wrap">
            <table className="obs-table">
              <thead>
                <tr><th>工位</th><th>引擎 / 模型</th><th>净消耗</th><th>总吞吐</th><th>估算费用</th><th>状态</th></tr>
              </thead>
              <tbody>
                {stats.topRows.map(({ th, billable, total }) => (
                  <tr key={th.id}>
                    <td>
                      <button type="button" className="obs-thread-link" onClick={() => props.onOpenThread(th.id)}>
                        <HarnessIcon harness={th.harness} size={13} /><span>{th.title || th.id}</span>
                      </button>
                    </td>
                    <td className="mono">{th.model ? `${th.harness} · ${th.model}` : th.harness}</td>
                    <td className="mono tabular">{fmtCompactTokens(billable)}</td>
                    <td className="mono tabular">{fmtCompactTokens(total)}</td>
                    <td className="mono tabular">{typeof th.costTotal === 'number' && th.costTotal > 0 ? formatUsd(th.costTotal) : '未计量（按次数保护）'}</td>
                    <td><span className="pill">{STATUS_TEXT[th.status]}</span></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      <div className="obs-foot">
        <button type="button" className="btn btn-ghost btn-xs" data-testid="obs-open-budget" onClick={openBudgetSettings}>
          <span>信任与记忆 → 授权与预算闸</span><ArrowUpRight size={12} />
        </button>
      </div>
    </section>
  )
}
