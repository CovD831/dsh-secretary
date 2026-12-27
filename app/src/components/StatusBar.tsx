/** 桌面全局底部 26px 状态条：左显今日/已载用量与活跃工位（直达态势页），右显轻量体检提示与主机连接态。 */
import { Activity, Laptop } from 'lucide-react'
import { useMemo } from 'react'
import { fmtCompactTokens } from '../lib/context-telemetry'
import { requestGovSection } from '../lib/gov-deep-link'
import type { ConnState } from '../lib/sse'
import type { DoctorReport, TaskRecord, ThreadRecord } from '../types'
import type { GovTabId } from './governance/GovernanceModal'

export interface StatusBarProps {
  readonly threads: readonly ThreadRecord[]
  readonly tasks: readonly TaskRecord[]
  readonly secBusy: boolean
  readonly doctor: DoctorReport | null
  readonly conn: ConnState
  readonly fleetLabel: string
  readonly fleetCount: number
  readonly onOpenObservability: () => void
  readonly onOpenFleet: () => void
  readonly onOpenSettings: (tab: GovTabId) => void
}

export function StatusBar(props: StatusBarProps) {
  const usage = useMemo(() => {
    let billable = 0
    let inputSum = 0
    let cacheReadSum = 0
    let activeCount = props.secBusy ? 1 : 0
    for (const th of props.threads) {
      if (th.status === 'running' || th.status === 'waiting_approval') activeCount += 1
      const tk = th.tokens
      if (!tk || tk.total <= 0) continue
      const b = typeof tk.billable === 'number' && tk.billable >= 0 ? tk.billable : (tk.input + tk.output + (tk.cacheWrite ?? 0))
      billable += b > 0 ? b : tk.total
      inputSum += tk.input
      cacheReadSum += tk.cacheRead ?? 0
    }
    for (const t of props.tasks) {
      if (t.status === 'running' || t.status === 'queued' || t.status === 'waiting_approval' || t.status === 'waiting_quota') activeCount += 1
    }
    const denom = inputSum + cacheReadSum
    const cachePct = cacheReadSum > 0 && denom > 0 ? `${Math.round((cacheReadSum / denom) * 100)}%` : '—'
    return { billable, cachePct, activeCount }
  }, [props.threads, props.tasks, props.secBusy])

  const issues = useMemo(
    () => (props.doctor?.checks ?? []).filter(c => c.status === 'fail' || c.status === 'warn'),
    [props.doctor],
  )
  const hasFail = issues.some(c => c.status === 'fail')
  const needsConfig = issues.some(c => c.id === 'workspaces/repos' || c.id === 'providers/configured')
  const connTone = props.conn === 'open' ? 'is-open' : props.conn === 'connecting' ? 'is-warn' : 'is-err'

  const openDoctorTarget = () => {
    requestGovSection(needsConfig ? 'routing' : 'ops')
    props.onOpenSettings('settings')
  }

  return (
    <footer className="statusbar" aria-label="全局状态与用量栏">
      <button
        type="button"
        className="statusbar-btn"
        data-testid="statusbar-usage"
        title="打开态势与用量看板"
        onClick={props.onOpenObservability}
      >
        <Activity size={12} />
        <span className={`pulse-dot ${usage.activeCount > 0 ? 'is-running' : 'is-idle'}`} />
        <span className="mono tabular">
          {usage.billable > 0
            ? `已载净耗 ${fmtCompactTokens(usage.billable)} · 缓存 ${usage.cachePct}`
            : '用量 0 tok'}
        </span>
        <span className="statusbar-sep">·</span>
        <span className="tabular">{usage.activeCount > 0 ? `${usage.activeCount} 活跃` : '安静待命'}</span>
      </button>

      <div className="statusbar-right">
        {issues.length > 0 && (
          <button
            type="button"
            className={`statusbar-btn statusbar-doctor${hasFail ? ' is-fail' : ' is-warn'}`}
            data-testid="statusbar-doctor"
            title={issues[0]?.detail || '查看环境配置'}
            onClick={openDoctorTarget}
          >
            <span className={`pulse-dot ${hasFail ? 'is-error' : 'is-review'}`} />
            <span className="tabular">{needsConfig ? `${issues.length} 项待配置` : `环境提示 ${issues.length}`}</span>
          </button>
        )}

        <button
          type="button"
          className="statusbar-btn"
          data-testid="statusbar-host"
          title="切换或配对运行主机"
          onClick={props.onOpenFleet}
        >
          <span className={`conn-dot ${connTone}`} />
          <Laptop size={12} />
          <span>{props.fleetLabel}</span>
          {props.fleetCount > 1 && <span className="mono tabular">({props.fleetCount})</span>}
        </button>
      </div>
    </footer>
  )
}
