/** 右侧蜂群共享看板面板：蜂群切换、花名册实时状态/进工位/增派/撤除、#seq 共享消息流与老板直发指挥台。 */
import { ExternalLink, GitBranch, Maximize2, Pause, Play, Plus, RefreshCw, Send, Trash2, Users } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { api } from '../../lib/api'
import {
  WORKER_HARNESS_IDS, type HarnessProbe, type ProviderSummary, type SwarmMemberRole, type SwarmPostView,
  type SwarmSummaryView, type ThreadRecord, type WorkerHarnessId,
} from '../../types'
import type { DesktopSessionView } from '../DesktopSessionStage'
import { HarnessIcon } from '../HarnessIcon'
import { SwarmWideModal } from './SwarmWideModal'

interface SwarmBoardPanelProps {
  readonly swarms: readonly SwarmSummaryView[]
  readonly recentPosts: readonly SwarmPostView[]
  readonly selectedSwarmId: string | null
  readonly threads?: readonly ThreadRecord[]
  readonly harnesses: readonly HarnessProbe[]
  readonly providers: readonly ProviderSummary[]
  readonly isMobileView?: boolean
  readonly onSelectSwarm: (id: string) => void
  readonly onSwarmUpdated: (swarm: SwarmSummaryView) => void
  readonly onOpenThread: (threadId: string, view?: DesktopSessionView) => void
  readonly onThreadUpdated?: () => void
  readonly onOpenNewSwarm?: () => void
  readonly onToast: (msg: string) => void
}

const ROLE_LABELS: Record<SwarmMemberRole, string> = { author: '工蜂', reviewer: '审查官', integrator: '集成官', worker: '协作者' }
const HARNESS_OPTIONS = WORKER_HARNESS_IDS
const EMPTY_ADD = { name: '', role: 'worker' as SwarmMemberRole, harness: 'pi' as WorkerHarnessId, provider: '', model: '', editMode: 'worktree' as 'worktree' | 'in-place', brief: '' }

function formatTime(iso: string): string {
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleTimeString('zh-CN', { hour12: false })
}

export function SwarmBoardPanel(props: SwarmBoardPanelProps) {
  const activeSwarm = useMemo(() => (
    props.swarms.find(s => s.id === props.selectedSwarmId) ?? props.swarms.find(s => s.status === 'active') ?? props.swarms[0]
  ), [props.swarms, props.selectedSwarmId])

  const [posts, setPosts] = useState<SwarmPostView[]>([])
  const [loading, setLoading] = useState(false)
  const [armedComplete, setArmedComplete] = useState(false)
  const [armedKill, setArmedKill] = useState<string | null>(null)
  const [showAdd, setShowAdd] = useState(false)
  const [rosterOpen, setRosterOpen] = useState(!props.isMobileView)
  const [addForm, setAddForm] = useState(EMPTY_ADD)
  const [draft, setDraft] = useState('')
  const [sending, setSending] = useState(false)
  const [wideOpen, setWideOpen] = useState(false)
  const boardRef = useRef<HTMLDivElement | null>(null)
  const inputRef = useRef<HTMLTextAreaElement | null>(null)
  const loadEpochRef = useRef(0)
  const onSwarmUpdatedRef = useRef(props.onSwarmUpdated)
  onSwarmUpdatedRef.current = props.onSwarmUpdated
  const onToastRef = useRef(props.onToast)
  onToastRef.current = props.onToast

  const loadSwarm = useCallback(async (id: string) => {
    const epoch = ++loadEpochRef.current
    setLoading(true)
    try {
      const res = await api.getSwarm(id, 0)
      if (loadEpochRef.current !== epoch) return
      onSwarmUpdatedRef.current(res.swarm)
      setPosts(res.posts)
    } catch (e) {
      if (loadEpochRef.current === epoch) onToastRef.current(e instanceof Error ? e.message : String(e))
    } finally {
      if (loadEpochRef.current === epoch) setLoading(false)
    }
  }, [])

  useEffect(() => {
    setArmedComplete(false); setArmedKill(null); setShowAdd(false)
    if (!activeSwarm?.id) { ++loadEpochRef.current; setPosts([]); return }
    void loadSwarm(activeSwarm.id)
  }, [activeSwarm?.id, loadSwarm])

  useEffect(() => {
    if (!activeSwarm?.id || props.recentPosts.length === 0) return
    const incoming = props.recentPosts.filter(p => p.swarmId === activeSwarm.id)
    if (incoming.length === 0) return
    setPosts(prev => {
      const bySeq = new Map(prev.map(p => [p.seq, p]))
      let changed = false
      for (const p of incoming) if (!bySeq.has(p.seq)) { bySeq.set(p.seq, p); changed = true }
      return changed ? [...bySeq.values()].sort((a, b) => a.seq - b.seq) : prev
    })
  }, [activeSwarm?.id, props.recentPosts])

  useEffect(() => { if (boardRef.current) boardRef.current.scrollTop = boardRef.current.scrollHeight }, [posts.length])

  if (!activeSwarm) {
    return (
      <div className="wf-empty">
        <p>暂无协作中的蜂群。</p>
        <p className="muted">使用左栏「蜂群」按钮或输入框 <code className="mono">/swarm &lt;目标&gt;</code> 组建多 Agent 蜂群。</p>
        {props.onOpenNewSwarm && <button type="button" className="btn btn-primary btn-sm" onClick={props.onOpenNewSwarm}><Users size={14} /> 组建蜂群</button>}
      </div>
    )
  }

  const handleStatus = async (action: 'pause' | 'resume' | 'complete') => {
    if (action === 'complete' && !armedComplete) { setArmedComplete(true); return }
    setArmedComplete(false)
    try {
      const res = await api.updateSwarmStatus(activeSwarm.id, { action, ...(action === 'complete' ? { cleanupWorktrees: true } : {}) })
      props.onSwarmUpdated(res.swarm)
      props.onToast(action === 'pause' ? '蜂群已暂停' : action === 'resume' ? '蜂群已恢复' : '蜂群已结项并清理临时分支')
    } catch (e) { props.onToast(e instanceof Error ? e.message : String(e)) }
  }
  const handleKillMember = async (name: string) => {
    if (armedKill !== name) { setArmedKill(name); return }
    setArmedKill(null)
    try { const res = await api.killSwarmMember(activeSwarm.id, name, true); props.onSwarmUpdated(res.swarm); props.onToast(`已撤除 @${name}`) }
    catch (e) { props.onToast(e instanceof Error ? e.message : String(e)) }
  }
  const handleAddMember = async () => {
    if (!addForm.name.trim() || !addForm.brief.trim()) return
    try {
      const res = await api.addSwarmMember(activeSwarm.id, {
        name: addForm.name.trim(), role: addForm.role, harness: addForm.harness, editMode: addForm.editMode,
        ...(addForm.provider.trim() ? { provider: addForm.provider.trim() } : {}),
        ...(addForm.model.trim() ? { model: addForm.model.trim() } : {}), brief: addForm.brief.trim(), wakeOnStart: true,
      })
      props.onSwarmUpdated(res.swarm); setAddForm(EMPTY_ADD); setShowAdd(false); props.onToast(`已增派 @${res.member.name}`)
    } catch (e) { props.onToast(e instanceof Error ? e.message : String(e)) }
  }
  const sendPost = async () => {
    const text = draft.trim()
    if (!text || sending || activeSwarm.status === 'completed') return
    setSending(true)
    try {
      const res = await api.postSwarmMessage(activeSwarm.id, text)
      props.onSwarmUpdated(res.swarm)
      setPosts(prev => (prev.some(p => p.seq === res.post.seq) ? prev : [...prev, res.post].sort((a, b) => a.seq - b.seq)))
      setDraft('')
    } catch (e) { props.onToast(e instanceof Error ? e.message : String(e)) }
    finally { setSending(false) }
  }
  const insertMention = (tag: string) => { setDraft(prev => `${prev}${prev && !/\s$/.test(prev) ? ' ' : ''}${tag} `); inputRef.current?.focus() }
  const onComposerKey = (e: KeyboardEvent<HTMLTextAreaElement>) => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void sendPost() } }

  const statusTone = activeSwarm.status === 'active' ? 'pill-sage' : activeSwarm.status === 'paused' ? 'pill-brass' : 'pill-slate'
  const statusText = activeSwarm.status === 'active' ? '运行中' : activeSwarm.status === 'paused' ? '已暂停' : '已结项'
  const addModels = props.providers.flatMap(p => (!addForm.provider || p.id === addForm.provider ? p.models.map(m => m.id) : []))
  const rosterSummary = activeSwarm.members.slice(0, 3).map(m => `@${m.name}`).join(' · ')
  const rosterExpanded = props.isMobileView ? rosterOpen : true

  return (
    <div className="swarm-panel">
      <div className="swarm-head">
        <div className="swarm-head-row">
          <select className="select select-sm swarm-switcher" value={activeSwarm.id} onChange={e => props.onSelectSwarm(e.target.value)} aria-label="切换蜂群">
            {props.swarms.map(s => <option key={s.id} value={s.id}>{s.title} ({s.status === 'active' ? '运行' : s.status === 'paused' ? '暂停' : '结项'})</option>)}
          </select>
          <span className={`pill ${statusTone}`}>{statusText}</span>
          <span className="pill mono tabular" title="看板头序列号 / 自动轮次">#{activeSwarm.headSeq} · {activeSwarm.autoTurnsSinceHuman}/{activeSwarm.maxAutoTurns}</span>
          <button type="button" className="btn btn-ghost btn-xs" disabled={loading} onClick={() => void loadSwarm(activeSwarm.id)} title="刷新看板"><RefreshCw size={12} /></button>
          {!props.isMobileView && (
            <button type="button" className="btn btn-ghost btn-xs" data-testid="swarm-wide-btn" onClick={() => setWideOpen(true)} title="打开蜂群大屏总览">
              <Maximize2 size={12} /> 大屏
            </button>
          )}
        </div>
        <div className="swarm-head-actions">
          {activeSwarm.status === 'active' && <button type="button" className="btn btn-ghost btn-xs" onClick={() => void handleStatus('pause')}><Pause size={12} /> 暂停</button>}
          {activeSwarm.status === 'paused' && <button type="button" className="btn btn-ghost btn-xs" onClick={() => void handleStatus('resume')}><Play size={12} /> 恢复</button>}
          {activeSwarm.status !== 'completed' && (
            <button type="button" className={`btn btn-xs ${armedComplete ? 'btn-danger' : 'btn-ghost'}`} onClick={() => void handleStatus('complete')} onBlur={() => setArmedComplete(false)}>
              {armedComplete ? '确认结项并清理?' : '结项并清理临时分支'}
            </button>
          )}
        </div>
      </div>

      {activeSwarm.goal && !props.isMobileView && <div className="swarm-goal">{activeSwarm.goal}</div>}

      <section className="swarm-roster" aria-label="成员花名册">
        <div className="swarm-roster-head">
          {props.isMobileView ? (
            <button type="button" className="btn btn-ghost btn-xs swarm-roster-toggle" onClick={() => setRosterOpen(v => !v)}>
              <span className="tabular">工蜂 {activeSwarm.members.length} 名：{rosterSummary}{activeSwarm.members.length > 3 ? '…' : ''}</span>
              <span>{rosterExpanded ? '▴' : '▾'}</span>
            </button>
          ) : (
            <span className="field-label">工蜂花名册（<span className="tabular">{activeSwarm.workingCount} 推进 / {activeSwarm.waitingCount} 待命</span>）</span>
          )}
          {activeSwarm.status !== 'completed' && (
            <button type="button" className="btn btn-ghost btn-xs" onClick={() => { setRosterOpen(true); setShowAdd(v => !v) }}><Plus size={12} /> 增派工蜂</button>
          )}
        </div>
        {rosterExpanded && showAdd && (
          <div className="swarm-add-form">
            <div className="swarm-add-grid">
              <input className="input input-sm mono" value={addForm.name} onChange={e => setAddForm(f => ({ ...f, name: e.target.value }))} placeholder="呼号 (如 tester)" />
              <select className="select select-sm" value={addForm.role} onChange={e => { const r = e.target.value as SwarmMemberRole; setAddForm(f => ({ ...f, role: r, editMode: r === 'reviewer' || r === 'integrator' ? 'in-place' : 'worktree' })) }}>
                {(['author', 'reviewer', 'integrator', 'worker'] as const).map(r => <option key={r} value={r}>{ROLE_LABELS[r]}</option>)}
              </select>
              <select className="select select-sm" value={addForm.harness} onChange={e => setAddForm(f => ({ ...f, harness: e.target.value as WorkerHarnessId }))}>
                {HARNESS_OPTIONS.map(id => { const p = props.harnesses.find(h => h.id === id); return <option key={id} value={id} disabled={!(id === 'pi' || !p || p.available)}>{id}</option> })}
              </select>
              <select className="select select-sm" value={addForm.editMode} onChange={e => setAddForm(f => ({ ...f, editMode: e.target.value as 'worktree' | 'in-place' }))}>
                <option value="worktree">Worktree</option><option value="in-place">原地</option>
              </select>
              <select className="select select-sm" value={addForm.provider} onChange={e => setAddForm(f => ({ ...f, provider: e.target.value }))}>
                <option value="">默认模型源</option>
                {props.providers.map(p => <option key={p.id} value={p.id}>{p.name ?? p.id}</option>)}
              </select>
              <input className="input input-sm mono" list="dsh-swarm-add-models" value={addForm.model} onChange={e => setAddForm(f => ({ ...f, model: e.target.value }))} placeholder="模型 (可选)" />
              <datalist id="dsh-swarm-add-models">{addModels.slice(0, 80).map(m => <option key={m} value={m} />)}</datalist>
            </div>
            <textarea className="wf-json-editor" rows={2} value={addForm.brief} onChange={e => setAddForm(f => ({ ...f, brief: e.target.value }))} placeholder="指派给新成员的任务 Brief…" />
            <div className="swarm-add-actions">
              <button type="button" className="btn btn-ghost btn-xs" onClick={() => setShowAdd(false)}>取消</button>
              <button type="button" className="btn btn-primary btn-xs" disabled={!addForm.name.trim() || !addForm.brief.trim()} onClick={() => void handleAddMember()}>确认增派</button>
            </div>
          </div>
        )}
        {rosterExpanded && (
          <div className="swarm-member-list">
            {activeSwarm.members.map(m => {
              const dotCls = m.state === 'working' ? 'pulse-dot is-running' : m.state === 'waiting' ? 'pulse-dot is-idle' : 'pulse-dot is-killed'
              const isArmed = armedKill === m.name
              return (
                <div key={m.name} className={`swarm-member-card${m.state === 'killed' ? ' is-killed' : ''}`}>
                  <div className="swarm-member-top">
                    <span className="topbar-group">
                      <span className={dotCls} title={m.state} />
                      <HarnessIcon harness={m.harness} size={13} />
                      <span className="mono swarm-member-name">@{m.name}</span>
                      <span className="pill">{ROLE_LABELS[m.role]}</span>
                      <span className="mono muted">{m.harness}{m.model ? ` · ${m.model}` : ''}</span>
                    </span>
                    <span className="topbar-group">
                      {m.threadId && <button type="button" className="btn btn-ghost btn-xs" onClick={() => props.onOpenThread(m.threadId)}><ExternalLink size={12} /> 进工位</button>}
                      {m.state !== 'killed' && activeSwarm.status !== 'completed' && (
                        <button type="button" className={`btn btn-xs ${isArmed ? 'btn-danger' : 'btn-ghost'}`} onClick={() => void handleKillMember(m.name)} onBlur={() => { if (isArmed) setArmedKill(null) }}>
                          {isArmed ? '确认撤除?' : <><Trash2 size={12} /> 撤除</>}
                        </button>
                      )}
                    </span>
                  </div>
                  {m.branch && <div className="swarm-member-meta mono"><GitBranch size={11} /> <span>{m.branch}</span></div>}
                </div>
              )
            })}
          </div>
        )}
      </section>

      <div ref={boardRef} className="swarm-board" aria-label="#seq 共享消息看板">
        {posts.length === 0 && <div className="sidebar-empty-hint">看板暂无消息，等待成员汇报或由下方直接点名指挥。</div>}
        {posts.map(p => (
          <article key={p.seq} className={`swarm-post${p.isDone ? ' is-done' : p.isStall ? ' is-stall' : ''}`}>
            <div className="swarm-post-head">
              <span className="topbar-group">
                <span className="pill mono tabular">#{p.seq}</span>
                <span className={`pill ${p.sender === 'boss' || p.sender === 'coordinator' ? 'pill-brass' : 'pill-slate'} mono`}>{p.sender === 'boss' ? '老板' : `@${p.sender}`}</span>
                {p.isDone && <span className="pill pill-sage">[done]</span>}
                {p.isStall && <span className="pill pill-rust">[stall]</span>}
              </span>
              <span className="mono muted tabular">{formatTime(p.createdAt)}</span>
            </div>
            <div className="swarm-post-body">{p.text}</div>
          </article>
        ))}
      </div>

      {activeSwarm.status === 'completed' ? (
        <div className="swarm-completed-pill"><span className="pill pill-slate">该蜂群已结项</span></div>
      ) : (
        <div className="swarm-composer">
          <div className="swarm-chips">
            <button type="button" className="btn btn-ghost btn-xs mono" onClick={() => insertMention('@all')}>@all</button>
            {activeSwarm.members.filter(m => m.state !== 'killed').map(m => (
              <button key={m.name} type="button" className="btn btn-ghost btn-xs mono" onClick={() => insertMention(`@${m.name}`)}>@{m.name}</button>
            ))}
          </div>
          <div className="swarm-composer-row">
            <textarea ref={inputRef} className="wf-json-editor" rows={2} value={draft} onChange={e => setDraft(e.target.value)} onKeyDown={onComposerKey} placeholder="输入看板指令（如 @reviewer 请复核，Enter 发送）" />
            <button type="button" className="btn btn-primary btn-sm" disabled={sending || !draft.trim()} onClick={() => void sendPost()}>
              <Send size={13} /> 发上看板
            </button>
          </div>
        </div>
      )}
      {wideOpen && (
        <SwarmWideModal
          swarm={activeSwarm} posts={posts} threads={props.threads} draft={draft} sending={sending}
          onDraftChange={setDraft} onSendPost={sendPost} onOpenThread={props.onOpenThread}
          onThreadUpdated={props.onThreadUpdated} onClose={() => setWideOpen(false)} onToast={props.onToast}
        />
      )}
    </div>
  )
}
