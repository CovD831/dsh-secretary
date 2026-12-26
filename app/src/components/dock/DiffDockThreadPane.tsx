/** 直连工位 Diff 审阅面板：Worktree 合并/PR/丢弃工具栏 + 复用型 DiffTableView + 行内批注发回。 */
import { GitMerge, GitPullRequest, MessageSquare, Trash2, X } from 'lucide-react'
import { useEffect, useState } from 'react'
import { api } from '../../lib/api'
import type { MergePreflight, StructuredDiff, ThreadRecord } from '../../types'
import type { DesktopSessionView } from '../DesktopSessionStage'
import { DiffTableView, type BatchCommentInput } from './DiffTableView'
import { RaceCompareBar } from './RaceCompareBar'
import { ThreadPersistentBar } from './ThreadPersistentBar'
import { ThreadSideChatBox } from './ThreadSideChatBox'

const readViewMode = (): 'unified' | 'split' => {
  try { return localStorage.getItem('dsh.diff.viewMode') === 'split' ? 'split' : 'unified' } catch { return 'unified' }
}

interface DiffDockThreadPaneProps {
  readonly thread: ThreadRecord
  readonly threads: readonly ThreadRecord[]
  readonly diff: StructuredDiff | null
  readonly preflight: MergePreflight | null
  readonly loading: boolean
  readonly selectedPath: string
  readonly onSelectPath: (path: string) => void
  readonly onOpenThread: (id: string, view?: DesktopSessionView) => void
  readonly onRefresh: (preserveBanner?: boolean) => Promise<void>
  readonly onBanner: (msg: string) => void
  readonly onThreadUpdated: () => void
  readonly onToast: (msg: string) => void
}

export function DiffDockThreadPane(props: DiffDockThreadPaneProps) {
  const [viewMode, setViewMode] = useState<'unified' | 'split'>(readViewMode)
  const [armedMerge, setArmedMerge] = useState(false)
  const [armedDiscard, setArmedDiscard] = useState(false)
  const [reworkSentCount, setReworkSentCount] = useState(0)

  useEffect(() => { setReworkSentCount(0) }, [props.thread.id])

  useEffect(() => {
    if (!armedMerge) return
    const timer = setTimeout(() => setArmedMerge(false), 4000)
    return () => clearTimeout(timer)
  }, [armedMerge])

  const changeViewMode = (m: 'unified' | 'split') => {
    setViewMode(m)
    try { localStorage.setItem('dsh.diff.viewMode', m) } catch { /* ignore */ }
  }

  const runAction = async (fn: () => Promise<string>) => {
    props.onBanner('')
    try {
      const msg = await fn()
      props.onBanner(msg)
      props.onThreadUpdated()
      await props.onRefresh(true)
    } catch (e) {
      props.onBanner(e instanceof Error ? e.message : String(e))
    }
  }

  const submitThreadComments = async (items: BatchCommentInput[]) => {
    if (items.length === 0) return
    const lines = items.map((c, i) => `${i + 1}. \`${c.path}:${c.line}\`（${c.side === 'old' ? '旧' : '新'}）：${c.comment}`)
    const text = `请按以下 Diff 行级批注修改代码：\n${lines.join('\n')}`
    try {
      await api.sendThreadMessage(props.thread.id, { text, delivery: 'auto' })
      setReworkSentCount(items.length)
      props.onToast(`已将 ${items.length} 条 Diff 批注发回当前工位`)
      props.onThreadUpdated()
    } catch (e) {
      props.onToast(e instanceof Error ? e.message : String(e))
      throw e
    }
  }

  const isWorktreeLive = Boolean(
    props.thread.editMode === 'worktree' && props.thread.branch && !props.thread.worktreeMergedAt && !props.thread.worktreeCleanedAt,
  )

  return (
    <>
      {props.thread.race && (
        <RaceCompareBar
          thread={props.thread}
          threads={props.threads}
          onOpenThread={props.onOpenThread}
          onThreadUpdated={props.onThreadUpdated}
          onRefreshDiff={() => props.onRefresh(true)}
          onBanner={props.onBanner}
          onToast={props.onToast}
        />
      )}
      <ThreadPersistentBar
        thread={props.thread}
        onThreadUpdated={props.onThreadUpdated}
        onRefreshDiff={() => props.onRefresh(true)}
        onBanner={props.onBanner}
        onToast={props.onToast}
      />
      <ThreadSideChatBox threadId={props.thread.id} focusPath={props.selectedPath || undefined} />
      {isWorktreeLive && (
        <div className="diff-toolbar">
          <button
            type="button"
            className={`btn btn-xs ${armedMerge ? 'btn-danger' : 'btn-primary'}`}
            disabled={props.preflight ? !props.preflight.canMerge : false}
            onClick={() => {
              if (!armedMerge) { setArmedMerge(true); return }
              setArmedMerge(false)
              void runAction(async () => {
                const r = await api.mergeThread(props.thread.id)
                return `已合入 ${r.branch} → ${r.baseBranch} (${r.mergedCommit})`
              })
            }}
            onBlur={() => setArmedMerge(false)}
          >
            <GitMerge size={12} /> {armedMerge ? '确认合入?' : '合并回主干'}
          </button>
          <button
            type="button"
            className="btn btn-xs"
            onClick={() => void runAction(async () => {
              const r = await api.createThreadPr(props.thread.id, { push: true, title: props.thread.title })
              return r.url ? `已创建 PR: ${r.url}` : '已创建 PR'
            })}
          >
            <GitPullRequest size={12} /> 建 PR
          </button>
          <button
            type="button"
            className={`btn btn-xs ${armedDiscard ? 'btn-danger' : 'btn-ghost'}`}
            onClick={() => {
              if (!armedDiscard) { setArmedDiscard(true); return }
              setArmedDiscard(false)
              void runAction(async () => { await api.cleanupThread(props.thread.id, true); return '已丢弃并清理 Worktree' })
            }}
            onBlur={() => setArmedDiscard(false)}
          >
            <Trash2 size={12} /> {armedDiscard ? '确认丢弃?' : '丢弃分支'}
          </button>
          {props.preflight && props.preflight.blockers.length > 0 && (
            <span className="pill pill-rust">{props.preflight.blockers[0]}</span>
          )}
        </div>
      )}

      {reworkSentCount > 0 && (
        <div className="rework-sent-bar" data-testid="rework-sent-bar" role="status">
          <span>已将 {reworkSentCount} 条批注发回工位返工，改动将在完成后自动刷新</span>
          <div className="topbar-group">
            <button type="button" className="btn btn-primary btn-xs" onClick={() => props.onOpenThread(props.thread.id, 'chat')}>
              <MessageSquare size={12} /> 查看返工对话
            </button>
            <button type="button" className="btn btn-ghost btn-xs" aria-label="收起返工提示" onClick={() => setReworkSentCount(0)}>
              <X size={12} />
            </button>
          </div>
        </div>
      )}

      <DiffTableView
        diff={props.diff}
        loading={props.loading}
        viewMode={viewMode}
        onViewModeChange={changeViewMode}
        selectedPath={props.selectedPath}
        onSelectPath={props.onSelectPath}
        branch={props.thread.branch}
        canRevertFile={isWorktreeLive}
        onRevertFile={path => void runAction(async () => { await api.revertThreadFile(props.thread.id, path); return `已回滚 ${path}` })}
        canComment={true}
        onSubmitBatchComments={submitThreadComments}
        emptyText="当前工作目录干净，暂无未提交或分支改动。"
      />
    </>
  )
}
