import { ArrowLeft, ChevronDown, ChevronRight, GitBranch, GitMerge, GitPullRequest, RefreshCw, RotateCcw, Send } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { api } from '../../lib/api'
import { parseUnifiedPatch } from '../../lib/diff-parser'
import type { MergePreflight, StructuredDiff, ThreadRecord, WorkspaceGitStatus } from '../../types'
import { ExistingComments } from '../dock/DiffCommentDrawer'
import { ThreadSideChatBox } from '../dock/ThreadSideChatBox'

interface MobileSourceSheetProps {
  readonly thread: ThreadRecord
  readonly inline?: boolean
  readonly onClose: () => void
  readonly onThreadUpdated: () => void
  readonly onToast: (msg: string) => void
}

export function MobileSourceSheet(props: MobileSourceSheetProps) {
  const [diff, setDiff] = useState<StructuredDiff | null>(null)
  const [gitStatus, setGitStatus] = useState<WorkspaceGitStatus | null>(null)
  const [preflight, setPreflight] = useState<MergePreflight | null>(null)
  const [loading, setLoading] = useState(false)
  const [commitMsg, setCommitMsg] = useState('')
  const [busy, setBusy] = useState(false)
  const [armedMerge, setArmedMerge] = useState(false)
  const [armedRollbackRef, setArmedRollbackRef] = useState('')
  const [rebasing, setRebasing] = useState(false)
  const [expandedPath, setExpandedPath] = useState('')
  const [reworkNote, setReworkNote] = useState('')
  const initExpandedRef = useRef(false)

  const wsId = props.thread.workspaceId
  const isWorktreeLive = Boolean(
    props.thread.editMode === 'worktree' && props.thread.branch && !props.thread.worktreeMergedAt && !props.thread.worktreeCleanedAt,
  )
  const isThreadBusy = props.thread.status === 'running' || props.thread.status === 'waiting_approval'
  const openComments = (props.thread.comments ?? []).filter(c => !c.resolved).length
  const checkpoints = props.thread.checkpoints ?? []
  const latestCheckpoint = checkpoints.length > 0 ? checkpoints[checkpoints.length - 1]! : undefined
  const showRebaseBtn = Boolean(preflight && (preflight.behind > 0 || preflight.conflicts.length > 0))
  const hasDeliveryBadges = (props.thread.reworkCount ?? 0) > 0 || openComments > 0 || Boolean(props.thread.activeRebase) || showRebaseBtn

  useEffect(() => { initExpandedRef.current = false; setArmedRollbackRef(''); setArmedMerge(false) }, [props.thread.id])

  useEffect(() => {
    if (!armedMerge && !armedRollbackRef) return
    const timer = setTimeout(() => { setArmedMerge(false); setArmedRollbackRef('') }, 4000)
    return () => clearTimeout(timer)
  }, [armedMerge, armedRollbackRef])

  const refresh = useCallback(async () => {
    setLoading(true)
    try {
      const [d, gs, pf] = await Promise.all([
        api.getThreadDiff(props.thread.id).catch(() => null),
        wsId ? api.getWorkspaceGitStatus(wsId, props.thread.id).catch(() => null) : Promise.resolve(null),
        isWorktreeLive ? api.getThreadPreflight(props.thread.id).catch(() => null) : Promise.resolve(null),
      ])
      setDiff(d); setGitStatus(gs); setPreflight(pf)
      if (d?.files[0] && !initExpandedRef.current) {
        initExpandedRef.current = true
        setExpandedPath(d.files[0].path)
      }
    } finally { setLoading(false) }
  }, [props.thread.id, wsId, isWorktreeLive])

  useEffect(() => { void refresh() }, [refresh])

  const stagedCount = useMemo(() => (gitStatus?.files ?? []).filter(f => f.staged).length, [gitStatus])
  const parsedLines = useMemo(() => {
    const f = diff?.files.find(x => x.path === expandedPath)
    return f ? parseUnifiedPatch(f.patch) : []
  }, [diff, expandedPath])

  const handleStage = async (action: 'stage' | 'unstage') => {
    if (!wsId || busy) return
    setBusy(true)
    try {
      await api.stageWorkspaceGit(wsId, { action, all: true, threadId: props.thread.id })
      await refresh()
    } catch (e) { props.onToast(e instanceof Error ? e.message : String(e)) }
    finally { setBusy(false) }
  }

  const handleCommit = async () => {
    if (!wsId || !commitMsg.trim() || busy) return
    setBusy(true)
    try {
      const res = await api.commitWorkspaceGit(wsId, { message: commitMsg.trim(), stageAll: stagedCount === 0, threadId: props.thread.id })
      setCommitMsg('')
      const hash = res.commitHash ?? res.commit
      props.onToast(`已提交 ${hash ? hash.slice(0, 7) : 'Commit'}`)
      await refresh()
      props.onThreadUpdated()
    } catch (e) { props.onToast(e instanceof Error ? e.message : String(e)) }
    finally { setBusy(false) }
  }

  const handleMerge = async () => {
    if (!armedMerge) { setArmedMerge(true); return }
    setArmedMerge(false); setBusy(true)
    try {
      const r = await api.mergeThread(props.thread.id)
      props.onToast(`已合入 ${r.branch} → ${r.baseBranch}`)
      props.onThreadUpdated()
      await refresh()
    } catch (e) { props.onToast(e instanceof Error ? e.message : String(e)) }
    finally { setBusy(false) }
  }

  const handlePr = async () => {
    if (busy) return
    setBusy(true)
    try {
      const r = await api.createThreadPr(props.thread.id, { push: true, title: props.thread.title })
      props.onToast(r.url ? `已创建 PR: ${r.url}` : '已创建 PR')
    } catch (e) { props.onToast(e instanceof Error ? e.message : String(e)) }
    finally { setBusy(false) }
  }

  const handleRebase = async () => {
    if (busy || rebasing) return
    setRebasing(true)
    try {
      const updated = await api.rebaseThread(props.thread.id)
      props.onToast(updated.activeRebase ? '已保存检查点并发起变基解冲突' : '已干净变基至主干，无冲突')
      props.onThreadUpdated(); await refresh()
    } catch (e) { props.onToast(e instanceof Error ? e.message : String(e)) }
    finally { setRebasing(false) }
  }

  const handleRollback = async () => {
    if (!latestCheckpoint || busy) return
    if (armedRollbackRef !== latestCheckpoint.ref) { setArmedRollbackRef(latestCheckpoint.ref); return }
    setArmedRollbackRef(''); setBusy(true)
    try {
      await api.rollbackThreadCheckpoint(props.thread.id, latestCheckpoint.ref)
      props.onToast(`已回滚至检查点 ${latestCheckpoint.label}`)
      props.onThreadUpdated(); await refresh()
    } catch (e) { props.onToast(e instanceof Error ? e.message : String(e)) }
    finally { setBusy(false) }
  }

  const toggleResolveComment = (commentId: string, resolved: boolean) => {
    if (busy) return
    setBusy(true)
    void api.resolveThreadComment(props.thread.id, commentId, resolved)
      .then(() => { props.onToast(resolved ? '已标记批注为已解决' : '已重新打开批注'); props.onThreadUpdated(); return refresh() })
      .catch(e => { props.onToast(e instanceof Error ? e.message : String(e)) })
      .finally(() => setBusy(false))
  }

  const sendFileRework = async (filePath: string) => {
    const note = reworkNote.trim()
    if (!note || busy) return
    setBusy(true)
    try {
      if (isWorktreeLive) {
        const filePatch = diff?.files.find(x => x.path === filePath)?.patch ?? ''
        const lines = parseUnifiedPatch(filePatch)
        const line = lines.find(l => l.type === 'add' && l.newLine !== null)?.newLine ?? lines.find(l => l.newLine !== null)?.newLine ?? 1
        await api.submitThreadComments(props.thread.id, [{ path: filePath, line, side: 'new', comment: note }])
        setReworkNote('')
        props.onToast(`已保存检查点并发起 ${filePath} 返工`)
        props.onThreadUpdated(); await refresh()
      } else {
        await api.sendThreadMessage(props.thread.id, { text: `请修改文件 \`${filePath}\`：${note}`, delivery: 'auto', files: [filePath] })
        setReworkNote('')
        props.onToast(`已发送 ${filePath} 返工指令`)
        props.onClose()
      }
    } catch (e) { props.onToast(e instanceof Error ? e.message : String(e)) }
    finally { setBusy(false) }
  }

  const branchLabel = gitStatus?.branch || props.thread.branch || '工作区'

  const body = (
    <div className="mob-scroll">
      {props.inline && (
        <div className="mob-inline-toolbar">
          <span className="mob-head-sub mono"><GitBranch size={11} /> {branchLabel}</span>
          <button type="button" className="btn btn-ghost btn-sm" aria-label="刷新变更" disabled={loading} onClick={() => void refresh()}>
            <RefreshCw size={14} /> {loading ? '刷新中…' : '刷新'}
          </button>
        </div>
      )}
      {hasDeliveryBadges && (
        <div className="topbar-group" data-testid="mobile-thread-delivery-pills">
          {(props.thread.reworkCount ?? 0) > 0 && <span className="pill pill-brass mono">已返工 {props.thread.reworkCount} 次</span>}
          {openComments > 0 && <span className="pill pill-rust mono">待处理批注 {openComments} 条</span>}
          {props.thread.activeRebase && <span className="pill pill-brass mono">变基解冲突中 ({props.thread.activeRebase.baseBranch})</span>}
          {preflight && preflight.behind > 0 && <span className="pill pill-slate mono">落后 {preflight.baseBranch} {preflight.behind} 个提交</span>}
          {preflight && preflight.conflicts.length > 0 && <span className="pill pill-rust mono">冲突 {preflight.conflicts.length} 个文件</span>}
        </div>
      )}
      {wsId && gitStatus?.isGit && (
          <section className="mob-card">
            <div className="mob-card-row">
              <strong className="tabular">变更文件 {gitStatus.files.length} · 已暂存 {stagedCount}</strong>
              <div className="topbar-group">
                <button type="button" className="btn btn-xs" disabled={busy || gitStatus.files.length === 0} onClick={() => void handleStage('stage')}>暂存全部</button>
                <button type="button" className="btn btn-ghost btn-xs" disabled={busy || stagedCount === 0} onClick={() => void handleStage('unstage')}>取消暂存</button>
              </div>
            </div>
            <div className="mob-inline-form">
              <input className="input" value={commitMsg} onChange={e => setCommitMsg(e.target.value)} placeholder="Commit 说明…" />
              <button type="button" className="btn btn-primary" disabled={busy || !commitMsg.trim() || gitStatus.files.length === 0} onClick={() => void handleCommit()}>提交</button>
            </div>
            {isWorktreeLive && (
              <div className="mob-worktree-actions">
                <button type="button" className={`btn btn-sm ${armedMerge ? 'btn-danger' : 'btn-primary'}`} disabled={busy || (preflight ? !preflight.canMerge : false)} onClick={() => void handleMerge()} onBlur={() => setArmedMerge(false)}>
                  <GitMerge size={13} /> {armedMerge ? '确认合入主干?' : '预检并合并回主分支'}
                </button>
                <button type="button" className="btn btn-sm" disabled={busy} onClick={() => void handlePr()}>
                  <GitPullRequest size={13} /> 创建 GitHub PR
                </button>
                {showRebaseBtn && (
                  <button type="button" className="btn btn-sm" disabled={busy || rebasing || isThreadBusy} onClick={() => void handleRebase()}>
                    <GitBranch size={13} /> {rebasing ? '变基中…' : '变基并解冲突'}
                  </button>
                )}
                {latestCheckpoint && (
                  <button type="button" className={`btn btn-sm ${armedRollbackRef === latestCheckpoint.ref ? 'btn-danger' : 'btn-ghost'}`} disabled={busy || isThreadBusy} onClick={() => void handleRollback()} onBlur={() => setArmedRollbackRef('')}>
                    <RotateCcw size={13} /> {armedRollbackRef === latestCheckpoint.ref ? `确认回滚 (${latestCheckpoint.label})?` : '回滚检查点'}
                  </button>
                )}
                {preflight && preflight.blockers.length > 0 && <span className="pill pill-rust">{preflight.blockers[0]}</span>}
              </div>
            )}
          </section>
        )}

        <ThreadSideChatBox threadId={props.thread.id} focusPath={expandedPath || undefined} />

        <section className="mob-bucket">
          <div className="mob-bucket-head">
            <span>文件改动 ({diff?.files.length ?? 0})</span>
            {diff && <span className="diff-stat-chip mono tabular"><span className="diff-stat-add">+{diff.totalAdditions}</span><span className="diff-stat-del">-{diff.totalDeletions}</span></span>}
          </div>

          {(!diff || diff.files.length === 0) && (
            <div className="mob-empty-card">{loading ? '正在加载 Diff…' : '工作区干净，暂无代码改动。'}</div>
          )}

          {diff?.files.map(f => {
            const isOpen = expandedPath === f.path
            return (
              <div key={f.path} className="mob-diff-acc">
                <button type="button" className="mob-diff-acc-head" onClick={() => setExpandedPath(isOpen ? '' : f.path)}>
                  <span className="mob-diff-acc-left">
                    {isOpen ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
                    <span className={`pill ${f.status === 'A' ? 'pill-sage' : f.status === 'D' ? 'pill-rust' : 'pill-brass'}`}>{f.status}</span>
                    <span className="mono mob-diff-path">{f.path}</span>
                  </span>
                  <span className="diff-stat-chip mono tabular">
                    <span className="diff-stat-add">+{f.additions}</span>
                    <span className="diff-stat-del">-{f.deletions}</span>
                  </span>
                </button>

                {isOpen && (() => {
                  const fileComments = (props.thread.comments ?? []).filter(c => c.path === f.path)
                  return (
                  <div className="mob-diff-acc-body">
                    <div className="mob-diff-scroll">
                      <table className="diff-table">
                        <tbody>
                          {parsedLines.map((ln, idx) => (
                            <tr key={idx} className={ln.type === 'add' ? 'diff-row-add' : ln.type === 'del' ? 'diff-row-del' : ln.type === 'hunk' ? 'diff-row-hunk' : ''}>
                              <td className="diff-ln">{ln.newLine ?? ln.oldLine ?? ''}</td>
                              <td>{ln.type === 'add' ? `+${ln.text}` : ln.type === 'del' ? `-${ln.text}` : ln.text}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                    {fileComments.length > 0 && <ExistingComments items={fileComments} onToggle={toggleResolveComment} />}
                    <div className="mob-inline-form">
                      <input className="input" value={reworkNote} onChange={e => setReworkNote(e.target.value)} placeholder={`针对 ${f.path.split('/').pop()} 发返工指令…`} />
                      <button type="button" className="btn btn-primary" disabled={busy || isThreadBusy || !reworkNote.trim()} onClick={() => void sendFileRework(f.path)} aria-label="发送返工指令">
                        <Send size={14} />
                      </button>
                    </div>
                  </div>
                  )
                })()}
              </div>
            )
          })}
        </section>
      </div>
  )

  if (props.inline) return <div className="mob-inline-pane">{body}</div>

  return (
    <div className="mob-overlay" role="dialog" aria-modal="true" aria-label="源码与变更">
      <header className="mob-head">
        <div className="mob-head-left">
          <button type="button" className="btn btn-ghost mob-head-icon-btn" aria-label="返回会话" onClick={props.onClose}>
            <ArrowLeft size={18} />
          </button>
          <div className="mob-head-stack">
            <strong className="mob-head-title">源码与变更</strong>
            <span className="mob-head-sub mono"><GitBranch size={10} /> {branchLabel}</span>
          </div>
        </div>
        <button type="button" className="btn btn-ghost mob-head-icon-btn" aria-label="刷新" disabled={loading} onClick={() => void refresh()}>
          <RefreshCw size={16} />
        </button>
      </header>
      {body}
    </div>
  )
}
