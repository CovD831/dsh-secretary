/** 输入台底部诚实遥测条与用量详情弹层（总秘与直连线程双端共用）。 */
import { ArrowRightLeft, Database, Gauge } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { resolveComposerTelemetry } from '../../lib/context-telemetry'
import type { FeedEntry, ThreadRecord, ThreadTimelineItem } from '../../types'

export interface ComposerTelemetryBarProps {
  readonly mode: 'thread' | 'secretary'
  readonly thread?: ThreadRecord
  readonly timeline?: readonly ThreadTimelineItem[]
  readonly feed?: readonly FeedEntry[]
  readonly maxTaskTokens?: number | null
  readonly onSuggestHandoff?: () => void
  readonly onOpenObservability?: () => void
}

export function ComposerTelemetryBar(props: ComposerTelemetryBarProps) {
  const [open, setOpen] = useState(false)
  const wrapRef = useRef<HTMLDivElement | null>(null)
  const view = resolveComposerTelemetry({
    mode: props.mode,
    thread: props.thread,
    timeline: props.timeline,
    feed: props.feed,
    maxTaskTokens: props.maxTaskTokens,
  })

  const hasView = Boolean(view)
  useEffect(() => {
    if (!open || !hasView) return
    const onDoc = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', onDoc)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDoc)
      document.removeEventListener('keydown', onKey)
    }
  }, [open, hasView])

  if (!view) return null
  const leftText = [view.ttftText, view.speedText].filter(Boolean).join(' · ')
  const rightText = [view.totalTokText, view.cacheHitText].filter(Boolean).join(' · ')

  return (
    <div ref={wrapRef} className="composer-telemetry-wrap">
      <button
        type="button"
        className={`composer-telemetry-bar mono tabular${view.warn ? ' is-warn' : ''}${open ? ' is-open' : ''}`}
        data-testid="composer-telemetry-bar"
        aria-expanded={open}
        title={view.warn ? '接近上下文或预算上限，点击查看详情' : '点击查看会话遥测与用量明细'}
        onClick={() => setOpen(v => !v)}
      >
        {leftText && (
          <span className="composer-telemetry-cluster">
            <Gauge size={12} />
            <span>{leftText}</span>
          </span>
        )}
        {leftText && rightText && (
          <span className="composer-telemetry-sep" aria-hidden="true">|</span>
        )}
        {rightText && (
          <span className="composer-telemetry-cluster">
            <Database size={12} />
            <span>{rightText}</span>
          </span>
        )}
      </button>

      {open && (
        <div
          className="composer-telemetry-popover"
          role="dialog"
          aria-label="会话遥测与用量明细"
          data-testid="composer-telemetry-popover"
        >
          <div className="composer-telemetry-pop-head">
            {props.mode === 'secretary' ? '总秘会话遥测' : '当前工位遥测'}
          </div>
          {view.detailRows.map(([label, val]) => (
            <div key={label} className="composer-telemetry-pop-row">
              <span className="muted">{label}</span>
              <span className="mono tabular">{val}</span>
            </div>
          ))}
          {((view.warn && props.onSuggestHandoff) || props.onOpenObservability) && (
            <div className="composer-telemetry-pop-foot">
              {props.onOpenObservability && (
                <button
                  type="button"
                  className="btn btn-ghost btn-xs"
                  data-testid="telemetry-open-observability"
                  onClick={() => { setOpen(false); props.onOpenObservability?.() }}
                >
                  态势与用量 →
                </button>
              )}
              {view.warn && props.onSuggestHandoff && (
                <button
                  type="button"
                  className="btn btn-ghost btn-xs"
                  onClick={() => { setOpen(false); props.onSuggestHandoff?.() }}
                >
                  <ArrowRightLeft size={12} /> /handoff 交接会话
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  )
}
