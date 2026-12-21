/** 蜂群主舞台宽屏总览浮层：左栏展示全员状态、分支 diffStat、进工位/看变更/一键合入，右栏展示完整 #seq 看板。 */
import { ExternalLink, GitBranch, GitMerge, Send, X } from 'lucide-react'
import { useEffect, useState } from 'react'
import { api } from '../../lib/api'
import type { SwarmMemberRole, SwarmPostView, SwarmSummaryView, ThreadRecord } from '../../types'
import type { DesktopSessionView } from '../DesktopSessionStage'
import { HarnessIcon } from '../HarnessIcon'

const ROLE_LABELS: Record<SwarmMemberRole, string> = { author: '工蜂', reviewer: '审查官', integrator: '集成官', worker: '协作者' }
const fmtTime = (iso: string) => { const d = new Date(iso); return Number.isNaN(d.getTime()) ? '' : d.toLocaleTimeString('zh-CN', { hour12: false }) }

export function SwarmWideModal(props: {
  readonly swarm: SwarmSummaryView
  readonly posts: readonly SwarmPostView[]
  readonly threads?: readonly ThreadRecord[]
  readonly draft: string
  readonly sending: boolean
  readonly onDraftChange: (v: string) => void
  readonly onSendPost: () => Promise<void>
  readonly onOpenThread: (threadId: string, view?: DesktopSessionView) => void
  readonly onThreadUpdated?: () => void
  readonly onClose: () => void
  readonly onToast: (msg: string) => void
}) {
  const [armedMergeId, setArmedMergeId] = useState('')
  const [busyId, setBusyId] = useState('')

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.preventDefault(); props.onClose() } }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [props.onClose])

  const threadById = new Map((props.threads ?? []).map(t => [t.id, t]))

  const quickMerge = async (threadId: string) => {
    if (armedMergeId !== threadId) { setArmedMergeId(threadId); return }
    setArmedMergeId(''); setBusyId(threadId)
    try {
      const r = await api.mergeThread(threadId)
      props.onThreadUpdated?.()
      props.onToast(`已合入 ${r.branch} → ${r.baseBranch}`)
    } catch (e) { props.onToast(e instanceof Error ? e.message : String(e)) }
    finally { setBusyId('') }
  }

  return (
    <div className="modal-backdrop" onClick={props.onClose}>
      <div className="modal-card is-wide-diff" onClick={e => e.stopPropagation()} role="dialog" aria-modal="true" aria-label="蜂群大屏总览">
        <div className="modal-head">
          <div className="topbar-group">
            <strong>{props.swarm.title}</strong>
            <span className={`pill ${props.swarm.status === 'active' ? 'pill-sage' : 'pill-slate'}`}>{props.swarm.status === 'active' ? '运行中' : props.swarm.status === 'paused' ? '已暂停' : '已结项'}</span>
            <span className="pill mono tabular">#{props.swarm.headSeq} · 成员 {props.swarm.members.length}</span>
          </div>
          <button type="button" className="btn btn-ghost btn-xs" aria-label="关闭蜂群总览" onClick={props.onClose}><X size={14} /> 收回</button>
        </div>

        <div className="modal-body swarm-wide-grid">
          <section className="swarm-wide-roster" aria-label="成员与分支进度">
            <div className="swarm-roster-head"><span className="field-label">工蜂席位与变更统计</span></div>
            {props.swarm.members.map(m => {
              const th = threadById.get(m.threadId)
              const ds = th?.diffStat
              const hasDiff = Boolean(ds && (ds.additions > 0 || ds.deletions > 0))
              const mergeable = Boolean(hasDiff && th?.editMode === 'worktree' && th.branch && !th.worktreeMergedAt && !th.worktreeCleanedAt && m.state !== 'working')
              const dotCls = m.state === 'working' ? 'pulse-dot is-running' : m.state === 'waiting' ? 'pulse-dot is-idle' : 'pulse-dot is-killed'
              return (
                <div key={m.name} className="swarm-wide-card">
                  <div className="swarm-member-top">
                    <span className="swarm-member-name">
                      <span className={dotCls} /><strong className="mono">@{m.name}</strong>
                      <span className="pill">{ROLE_LABELS[m.role]}</span>
                      <HarnessIcon harness={m.harness} size={12} />
                      {m.branch && <span className="pill pill-slate mono"><GitBranch size={10} /> {m.branch.replace(/^sec\//, '')}</span>}
                    </span>
                    {hasDiff && ds && (
                      <span className="diff-stat-chip mono"><span className="diff-stat-add">+{ds.additions}</span><span className="diff-stat-del">-{ds.deletions}</span></span>
                    )}
                  </div>
                  <div className="swarm-member-brief">{m.brief}</div>
                  <div className="swarm-wide-actions">
                    <button type="button" className="btn btn-ghost btn-xs" onClick={() => { props.onClose(); props.onOpenThread(m.threadId, 'chat') }}>
                      <ExternalLink size={11} /> 进工位
                    </button>
                    <button type="button" className="btn btn-ghost btn-xs" onClick={() => { props.onClose(); props.onOpenThread(m.threadId, 'changes') }}>
                      看变更
                    </button>
                    {mergeable && (
                      <button
                        type="button"
                        className={`btn btn-xs${armedMergeId === m.threadId ? ' btn-danger' : ' btn-primary'}`}
                        disabled={busyId === m.threadId}
                        onClick={() => void quickMerge(m.threadId)}
                        onBlur={() => { if (armedMergeId === m.threadId) setArmedMergeId('') }}
                      >
                        <GitMerge size={11} /> {armedMergeId === m.threadId ? '确认合入?' : '合入主干'}
                      </button>
                    )}
                  </div>
                </div>
              )
            })}
          </section>

          <section className="swarm-wide-board" aria-label="共享消息看板">
            <div className="swarm-board-list">
              {props.posts.length === 0 ? <div className="muted">看板尚无发言记录。</div> : props.posts.map(p => (
                <article key={p.seq} className={`swarm-post${p.isDone ? ' is-done' : p.isStall ? ' is-stall' : ''}`}>
                  <div className="swarm-post-head">
                    <span className="topbar-group">
                      <span className="pill mono tabular">#{p.seq}</span>
                      <span className={`pill ${p.sender === 'boss' || p.sender === 'coordinator' ? 'pill-brass' : 'pill-slate'} mono`}>{p.sender === 'boss' ? '老板' : `@${p.sender}`}</span>
                      {p.isDone && <span className="pill pill-sage">[done]</span>}
                    </span>
                    <span className="muted mono tabular">{fmtTime(p.createdAt)}</span>
                  </div>
                  <div className="swarm-post-body">{p.text}</div>
                </article>
              ))}
            </div>
            {props.swarm.status !== 'completed' && (
              <div className="swarm-composer-row">
                <textarea className="wf-json-editor" rows={2} value={props.draft} onChange={e => props.onDraftChange(e.target.value)} placeholder="在共享看板发指令，@成员名 可点名唤醒…" />
                <button type="button" className="btn btn-primary btn-xs" disabled={props.sending || !props.draft.trim()} onClick={() => void props.onSendPost()}><Send size={11} /> 发送</button>
              </div>
            )}
          </section>
        </div>
      </div>
    </div>
  )
}
