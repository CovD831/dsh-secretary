/** 任务详情「精炼简报」页签：验收报告卡 → AI 简报 → 验证命令 → 涉及文件 → 操作栏。 */
import { FileCode2, Terminal } from 'lucide-react'
import type { StructuredTaskBrief } from '../../lib/summary-cleaner'
import type { TaskRecord, WorkItemRecord } from '../../types'
import { StreamingMarkdown } from '../timeline/StreamingMarkdown'
import { AcceptanceReportCard } from './AcceptanceReportCard'
import { TaskActionBar } from './TaskActionBar'

export function TaskBriefTab(props: {
  readonly task: TaskRecord
  readonly brief: StructuredTaskBrief
  readonly workItem?: WorkItemRecord
  readonly isRunning: boolean
  readonly canMerge: boolean
  readonly busyAction: string
  readonly runAction: (key: string, fn: () => Promise<string>) => Promise<void>
  readonly onOpenFile: (path: string) => void
  readonly onOpenReport: () => void
  readonly onTaskUpdated: () => void
  readonly onToast: (msg: string) => void
}) {
  const { task, brief } = props
  const files = task.delivery?.changedFiles ?? []
  const verifyResults = task.delivery?.verifyResults ?? []

  return (
    <div className="task-tab-body">
      <AcceptanceReportCard task={task} workItem={props.workItem} onTaskUpdated={props.onTaskUpdated} onToast={props.onToast} />

      <div className={`task-brief-card${brief.source === 'error' ? ' is-err' : ''}`}>
        <div className="task-brief-head">
          <span className={`pill ${brief.source === 'distilled' ? 'pill-sage' : brief.source === 'error' ? 'pill-rust' : props.isRunning && brief.source === 'empty' ? 'pill-brass' : 'pill-slate'}`}>
            {brief.source === 'distilled' ? 'AI 提炼简报' : brief.source === 'error' ? '失败归因' : props.isRunning && brief.source === 'empty' ? '实时状态' : '结构化提炼'}
          </span>
          {brief.hasFullReport && (
            <button type="button" className="btn btn-ghost btn-xs" onClick={props.onOpenReport}>阅读完整报告 →</button>
          )}
        </div>
        <p className="task-brief-headline">{brief.headline}</p>
        {brief.bullets.length > 0 && (
          <ul className="task-brief-bullets">
            {brief.bullets.map((b, i) => <li key={i}><StreamingMarkdown text={b} /></li>)}
          </ul>
        )}
      </div>

      {brief.caveat && <div className="banner-info">{brief.caveat}</div>}

      {verifyResults.length > 0 && (
        <div className="task-evidence-box">
          <div className="task-evidence-title"><Terminal size={12} /> 验证命令结果</div>
          {verifyResults.map((v, i) => (
            <div key={i} className="task-verify-row">
              <span className={`pill ${v.exitCode === 0 ? 'pill-sage' : 'pill-rust'} mono`}>{v.exitCode === 0 ? 'PASS' : `EXIT ${v.exitCode ?? '?'}`}</span>
              <code className="mono task-verify-cmd">{v.command}</code>
            </div>
          ))}
        </div>
      )}

      {files.length > 0 && (
        <div className="task-evidence-box">
          <div className="task-evidence-title"><FileCode2 size={12} /> 涉及文件 ({files.length})</div>
          <div className="msg-chips">
            {files.map(f => (
              <button key={f} type="button" className="pill pill-slate mono task-file-chip" onClick={() => props.onOpenFile(f)}>{f}</button>
            ))}
          </div>
        </div>
      )}

      <TaskActionBar
        key={task.id}
        task={task}
        distilled={brief.source === 'distilled'}
        isRunning={props.isRunning}
        canMerge={props.canMerge}
        busyAction={props.busyAction}
        runAction={props.runAction}
      />
    </div>
  )
}
