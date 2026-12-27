/** 全屏「态势与用量」页：实时工位列表 / 像素工坊可切视图 + 已加载会话实时用量总览。 */
import { ArrowLeft, ArrowUpRight } from 'lucide-react'
import { lazy, Suspense, useMemo } from 'react'
import { usePersistentChoice } from '../../hooks/usePersistentFlag'
import { fmtCompactTokens } from '../../lib/context-telemetry'
import { requestGovSection } from '../../lib/gov-deep-link'
import type { ApprovalGrantScope, RulingItem, TaskRecord, ThreadRecord, TokenUsage } from '../../types'
import type { DesktopSessionView } from '../DesktopSessionStage'
import type { GovTabId } from '../governance/GovernanceModal'
import { SegmentedControl, type SegmentedOption } from '../governance/SegmentedControl'
import { HarnessIcon } from '../HarnessIcon'
import { projectThreadsToStudio } from '../studio/project-threads'
import { StudioLiveFeed } from '../studio/StudioLiveFeed'
import '../../styles/observability.css'

const PixelStudioPane = lazy(() => import('../studio/PixelStudioPane'))
const OBS_MODES = ['list', 'pixel'] as const
type ObsMode = (typeof OBS_MODES)[number]
const OBS_MODE_OPTIONS: readonly SegmentedOption<ObsMode>[] = [
  { value: 'list', label: '实时列表' },
  { value: 'pixel', label: '像素工坊' },
]

const STATUS_TEXT: Readonly<Record<ThreadRecord['status'], string>> = {
  running: '运行中', waiting_approval: '待审批', resting: '休眠', error: '异常', idle: '空闲',
}

function calcBillable(t: TokenUsage): number {
  if (typeof t.billable === 'number' && t.billable >= 0) return t.billable
  const nonCached = t.input + t.output + (t.cacheWrite ?? 0)
  return nonCached > 0 ? nonCached : t.total
}

function formatUsd(amount: number): string {
  return amount >= 1 ? `$${amount.toFixed(2)}` : `$${amount.toFixed(4)}`
}

export interface ObservabilityPageProps {
  readonly theme: 'light' | 'dark'
  readonly threads: readonly ThreadRecord[]
  readonly reviewedThreads?: Readonly<Record<string, string>>
  readonly tasks: readonly TaskRecord[]
  readonly rulings: readonly RulingItem[]
  readonly secBusy: boolean
  readonly focusBadgeCount: number
  readonly dreamerRunning?: boolean
  readonly onOpenThread: (id: string, view?: DesktopSessionView) => void
  readonly onOpenTask?: (taskId?: string) => void
  readonly onOpenFocus: () => void
  readonly onResolveRuling?: (id: string, decision: 'approve' | 'reject', falseBlock?: boolean, grantScope?: ApprovalGrantScope) => Promise<void>
  readonly onThreadUpdated?: () => void
  readonly onBackToWorkspace: () => void
  readonly onOpenSettings: (tab: GovTabId) => void
  readonly onToast?: (msg: string) => void
}

export function ObservabilityPage(props: ObservabilityPageProps) {
  const [mode, setMode] = usePersistentChoice<ObsMode>('dsh.obs.mode', OBS_MODES, 'list')

  const projection = useMemo(
    () => projectThreadsToStudio({
      threads: props.threads, reviewedThreads: props.reviewedThreads ?? {},
      tasks: props.tasks, rulings: props.rulings, secBusy: props.secBusy, dreamer: props.dreamerRunning,
    }),
    [props.threads, props.reviewedThreads, props.tasks, props.rulings, props.secBusy, props.dreamerRunning],
  )
  const liveFeed = useMemo(() => projection.feed.slice(0, 20), [projection.feed])

  const stats = useMemo(() => {
    let totalTok = 0, billableTok = 0, inputSum = 0, outputSum = 0, cacheReadSum = 0
    let costSum = 0, costThreads = 0, tokThreads = 0, runningCount = 0
    const rows: Array<{ readonly th: ThreadRecord; readonly billable: number; readonly total: number }> = []
    for (const th of props.threads) {
      if (th.status === 'running' || th.status === 'waiting_approval') runningCount += 1
      const tk = th.tokens
      const hasTok = Boolean(tk && tk.total > 0)
      const billable = tk ? calcBillable(tk) : 0
      if (hasTok && tk) {
        tokThreads += 1
        totalTok += tk.total
        billableTok += billable
        inputSum += tk.input
        outputSum += tk.output
        cacheReadSum += tk.cacheRead ?? 0
        rows.push({ th, billable, total: tk.total })
      }
      if (typeof th.costTotal === 'number' && th.costTotal > 0) {
        costSum += th.costTotal
        costThreads += 1
      }
    }
    rows.sort((a, b) => b.billable - a.billable || b.total - a.total)
    const denom = inputSum + cacheReadSum
    const cacheHitText = cacheReadSum > 0 && denom > 0 ? `${Math.round((cacheReadSum / denom) * 100)}%` : '—'
    const costText = costSum > 0 ? formatUsd(costSum) : '未计价'
    const costSub = costSum > 0
      ? (costThreads === tokThreads ? '已加载会话全量计价' : `部分计价 (${costThreads}/${tokThreads} 会话)`)
      : (tokThreads > 0 ? '当前未记录单价或为订阅制 CLI' : '暂无已记录用量')
    return { totalTok, billableTok, inputSum, outputSum, cacheReadSum, cacheHitText, costText, costSub, runningCount, topRows: rows.slice(0, 10) }
  }, [props.threads])

  const openBudgetSettings = () => {
    requestGovSection('permissions', 'permissions-default-policy')
    props.onOpenSettings('settings')
  }

  return (
    <div className="obs-page" data-testid="observability-page">
      <div className="obs-inner">
        <header className="obs-head">
          <div className="obs-head-left">
            <button type="button" className="btn btn-ghost btn-sm" data-testid="obs-back-btn" onClick={props.onBackToWorkspace}>
              <ArrowLeft size={14} /><span>返回工作台</span>
            </button>
            <h1 className="obs-title">态势与用量</h1>
            <span className={`pill tabular${projection.activeCount > 0 || props.secBusy ? ' pill-sage' : ''}`}>
              {projection.activeCount > 0 ? `${projection.activeCount} 位活跃` : '安静待命'}
            </span>
            {props.focusBadgeCount > 0 && (
              <button type="button" className="pill pill-brass tabular" data-testid="obs-focus-pill" onClick={props.onOpenFocus}>
                {props.focusBadgeCount} 项待处理
              </button>
            )}
          </div>
          <SegmentedControl
            size="sm" testId="obs-mode-seg" ariaLabel="态势视图模式"
            options={OBS_MODE_OPTIONS} value={mode} onChange={setMode}
          />
        </header>

        <section className="obs-section" data-testid="obs-live-section">
          <div className="obs-section-head">
            <h2 className="obs-section-title">实时态势</h2>
            <span className="obs-section-note">点击任意工位或任务即可回到工作台进入现场</span>
          </div>
          {mode === 'pixel' ? (
            <div className="obs-card">
              <Suspense fallback={<div className="obs-empty">正在加载像素工坊…</div>}>
                <PixelStudioPane
                  theme={props.theme} threads={props.threads} reviewedThreads={props.reviewedThreads} tasks={props.tasks}
                  rulings={props.rulings} secBusy={props.secBusy} focusBadgeCount={props.focusBadgeCount}
                  dreamerRunning={props.dreamerRunning} onOpenThread={props.onOpenThread} onOpenTask={props.onOpenTask}
                  onOpenFocus={props.onOpenFocus} onResolveRuling={props.onResolveRuling}
                  onThreadUpdated={props.onThreadUpdated} onToast={props.onToast}
                />
              </Suspense>
            </div>
          ) : liveFeed.length === 0 ? (
            <div className="obs-card obs-empty">
              <span>当前无活跃后台工位，派发任务或发起对话后将在此实时呈现。</span>
              {props.threads.length === 0 && (
                <button type="button" className="btn btn-primary btn-sm obs-empty-cta" data-testid="obs-empty-cta" onClick={props.onBackToWorkspace}>
                  前往工作台发起任务
                </button>
              )}
            </div>
          ) : (
            <div className="obs-card">
              <StudioLiveFeed
                title="实时工位与任务" items={liveFeed} onOpenThread={props.onOpenThread} onOpenTask={props.onOpenTask}
                onOpenFocus={props.onOpenFocus} onResolveRuling={props.onResolveRuling}
                onThreadUpdated={props.onThreadUpdated} onToast={props.onToast}
              />
            </div>
          )}
        </section>

        <section className="obs-section" data-testid="obs-usage-section">
          <div className="obs-section-head">
            <h2 className="obs-section-title">实时用量概览</h2>
            <span className="obs-section-note">跨日趋势、峰值日与按角色 M0 历史账单将在下一阶段接入</span>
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

          {stats.topRows.length > 0 && (
            <div className="obs-card obs-table-card">
              <div className="obs-table-wrap">
                <table className="obs-table">
                  <thead>
                    <tr>
                      <th>工位</th>
                      <th>引擎 / 模型</th>
                      <th>净消耗</th>
                      <th>总吞吐</th>
                      <th>估算费用</th>
                      <th>状态</th>
                    </tr>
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
                        <td className="mono tabular">{typeof th.costTotal === 'number' && th.costTotal > 0 ? formatUsd(th.costTotal) : '未计价'}</td>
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
              <span>权限 → 单任务熔断预算</span><ArrowUpRight size={12} />
            </button>
          </div>
        </section>
      </div>
    </div>
  )
}
