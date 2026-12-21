/** 总秘冷启动/异常环境自检轻条：全绿零打扰，存在 fail/warn 时提供直达配置与重新体检。 */
import { ChevronDown, ChevronRight, RefreshCw, Settings, X } from 'lucide-react'
import { useState } from 'react'
import type { DoctorReport, DoctorTier } from '../../types'

export interface DoctorHealthStripProps {
  readonly doctor: DoctorReport | null
  readonly onOpenSettings?: () => void
  readonly onRecheck?: (tier?: DoctorTier) => Promise<void> | void
}

export function DoctorHealthStrip(props: DoctorHealthStripProps) {
  const [expanded, setExpanded] = useState(false)
  const [dismissedKey, setDismissedKey] = useState('')
  const [checking, setChecking] = useState(false)

  const issues = (props.doctor?.checks ?? []).filter(c => c.status === 'fail' || c.status === 'warn')
  if (issues.length === 0) return null

  const problemKey = issues.map(c => `${c.id}:${c.status}`).join('|')
  if (dismissedKey === problemKey) return null

  const hasFail = issues.some(c => c.status === 'fail')
  const needsConfig = issues.some(c => c.id === 'workspaces/repos' || c.id === 'providers/configured')

  const recheck = async () => {
    if (!props.onRecheck || checking) return
    setChecking(true)
    try { await props.onRecheck('connect') }
    finally { setChecking(false) }
  }

  return (
    <div className="inline-stage-stack">
      <section className={`inline-stage-card ${hasFail ? 'is-err' : 'is-warn'}`} data-testid="doctor-health-strip" role="status">
        <div className="inline-stage-head">
          <div className="topbar-group">
            <span className={`pulse-dot ${hasFail ? 'is-error' : 'is-review'}`} />
            <span className="inline-stage-title">
              环境检查发现 <strong className="tabular">{issues.length}</strong> 项待处理：{issues[0]!.detail}
            </span>
          </div>
          <div className="inline-stage-actions">
            <button type="button" className="btn btn-ghost btn-xs" onClick={() => setExpanded(v => !v)} aria-expanded={expanded}>
              {expanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />} {expanded ? '收起' : '详情'}
            </button>
            {needsConfig && props.onOpenSettings && (
              <button type="button" className="btn btn-primary btn-xs" onClick={props.onOpenSettings}>
                <Settings size={12} /> 去配置
              </button>
            )}
            {props.onRecheck && (
              <button type="button" className="btn btn-ghost btn-xs" disabled={checking} onClick={() => void recheck()}>
                <RefreshCw size={12} /> {checking ? '体检中…' : '重新体检'}
              </button>
            )}
            <button type="button" className="btn btn-ghost btn-xs" aria-label="收起环境自检提示" onClick={() => setDismissedKey(problemKey)}>
              <X size={12} />
            </button>
          </div>
        </div>
        {expanded && (
          <div className="doctor-check-list">
            {issues.map(c => (
              <div key={c.id} className="doctor-check-row">
                <span className={`pill ${c.status === 'fail' ? 'pill-rust' : 'pill-brass'}`}>{c.status === 'fail' ? '异常' : '提示'}</span>
                <div className="doctor-check-main">
                  <span className="doctor-check-detail">{c.detail}</span>
                  {c.fixHint && <span className="gov-row-sub">{c.fixHint}</span>}
                </div>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  )
}
