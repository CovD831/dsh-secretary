/** L3 无损执行轨迹子视图：支持结构化步骤折叠审阅与原始事件 JSON 一键切换。 */
import { ChevronDown, ChevronRight } from 'lucide-react'
import { useMemo, useState } from 'react'
import { buildTraceSteps, formatDuration } from '../../lib/task-trace'
import type { TaskTraceEvent } from '../../types'

export function TaskTraceView(props: {
  readonly events: readonly TaskTraceEvent[] | null
  readonly loading: boolean
}) {
  const [rawTrace, setRawTrace] = useState(false)
  const [openTraceId, setOpenTraceId] = useState<string | null>(null)
  const steps = useMemo(() => buildTraceSteps(props.events ?? []), [props.events])

  return (
    <div className="task-tab-body">
      <div className="diff-toolbar">
        <span className="muted">共 {steps.length} 步关键轨迹（原始事件 {props.events?.length ?? 0} 条）</span>
        <button type="button" className={`btn btn-ghost btn-xs${rawTrace ? ' is-active' : ''}`} onClick={() => setRawTrace(v => !v)}>
          {rawTrace ? '切回结构化步骤' : '查看原始 JSON'}
        </button>
      </div>
      {props.loading ? (
        <div className="muted">正在读取无损执行轨迹…</div>
      ) : rawTrace ? (
        <pre className="tool-pre task-raw-pre">{JSON.stringify(props.events ?? [], null, 2)}</pre>
      ) : steps.length === 0 ? (
        <div className="muted">暂无可展示的执行轨迹事件。</div>
      ) : (
        <div className="task-trace-list">
          {steps.map(step => {
            const isOpen = openTraceId === step.id
            return (
              <div key={step.id} className="disclosure-card">
                <button type="button" className="disclosure-trigger" onClick={() => setOpenTraceId(isOpen ? null : step.id)}>
                  <span className="disclosure-left">
                    {isOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                    <span className={`pill ${step.isError ? 'pill-rust' : step.kind === 'prompt' ? 'pill-slate' : step.kind === 'assistant' ? 'pill-sage' : ''}`}>
                      {step.name}
                    </span>
                    <span className="disclosure-summary">{step.summary}</span>
                  </span>
                  {step.durationMs !== undefined && <span className="muted mono">{formatDuration(step.durationMs)}</span>}
                </button>
                {isOpen && (
                  <div className="disclosure-body">
                    {step.inputText && <pre className="tool-pre">{step.inputText}</pre>}
                    {step.outputText && <pre className="tool-pre">{step.outputText}</pre>}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
