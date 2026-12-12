/** 任务详情操作栏：提炼 / 秘书解读 / 取消或重试 / 合并回主干 / 清理分支。 */
import { GitMerge, MessageSquareText, RotateCcw, Sparkles, Square, Trash2 } from 'lucide-react'
import { useState } from 'react'
import { api } from '../../lib/api'
import type { TaskRecord } from '../../types'

export function TaskActionBar(props: {
  readonly task: TaskRecord
  readonly distilled: boolean
  readonly isRunning: boolean
  readonly canMerge: boolean
  readonly busyAction: string
  readonly runAction: (key: string, fn: () => Promise<string>) => Promise<void>
}) {
  const [armedClean, setArmedClean] = useState(false)
  const { task, busyAction, runAction } = props
  const busy = Boolean(busyAction)

  return (
    <div className="task-action-bar">
      {task.status === 'completed' && (
        <button type="button" className="btn btn-xs" disabled={busy} onClick={() => void runAction('distill', async () => { await api.distillTask(task.id, true); return '已用模型重新提炼简报' })}>
          <Sparkles size={12} /> {busyAction === 'distill' ? '提炼中…' : (props.distilled ? '重新提炼' : 'AI 深度提炼')}
        </button>
      )}
      <button type="button" className="btn btn-xs" disabled={busy} onClick={() => void runAction('brief', async () => { await api.briefTask(task.id); return '已请总秘在主频道为你解读此任务' })}>
        <MessageSquareText size={12} /> 让秘书解读
      </button>
      {props.isRunning ? (
        <button type="button" className="btn btn-danger btn-xs" disabled={busy} onClick={() => void runAction('cancel', async () => { await api.cancelTask(task.id); return '已取消任务' })}>
          <Square size={11} /> 取消任务
        </button>
      ) : (
        <button type="button" className="btn btn-ghost btn-xs" disabled={busy} onClick={() => void runAction('retry', async () => { await api.retryTask(task.id); return '已发起任务重试' })}>
          <RotateCcw size={12} /> 重试
        </button>
      )}
      {props.canMerge && (
        <>
          <button type="button" className="btn btn-primary btn-xs" disabled={busy} onClick={() => void runAction('merge', async () => { const r = await api.mergeTask(task.id); return `已合入 ${r.branch ?? '分支'}` })}>
            <GitMerge size={12} /> 合并回主干
          </button>
          <button
            type="button"
            className={`btn btn-xs ${armedClean ? 'btn-danger' : 'btn-ghost'}`}
            disabled={busy}
            onClick={() => {
              if (!armedClean) { setArmedClean(true); return }
              setArmedClean(false)
              void runAction('clean', async () => { await api.cleanupTask(task.id, true); return '已清理 Worktree 分支' })
            }}
            onBlur={() => setArmedClean(false)}
          >
            <Trash2 size={12} /> {armedClean ? '确认丢弃?' : '清理分支'}
          </button>
        </>
      )}
    </div>
  )
}
