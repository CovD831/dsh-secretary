/** 新建直连工位弹窗 + 本机历史会话（Claude / Codex）只读扫描与一键接管弹窗。 */
import { History, Plus, Search, X } from 'lucide-react'
import { useEffect, useState } from 'react'
import { api } from '../../lib/api'
import { WORKER_HARNESS_IDS, type AgentProfile, type HarnessProbe, type ImportableSession, type ProviderSummary, type ThreadRecord, type WorkerHarnessId, type WorkspaceDef } from '../../types'
import { harnessDisplayName } from '../HarnessIcon'

export function NewThreadModal(props: {
  readonly workspaces: readonly WorkspaceDef[]
  readonly harnesses: readonly HarnessProbe[]
  readonly providers?: readonly ProviderSummary[]
  readonly profiles?: Record<string, AgentProfile>
  readonly defaultHarness: WorkerHarnessId
  readonly initialWorkspaceId?: string
  readonly onClose: () => void
  readonly onCreated: (th: ThreadRecord) => void
}) {
  const initialWsId = props.initialWorkspaceId || props.workspaces[0]?.id || ''
  const resolveWsEditMode = (wsId: string): 'worktree' | 'in-place' =>
    props.workspaces.find(w => w.id === wsId)?.editMode ?? 'in-place'
  const [workspaceId, setWorkspaceId] = useState(initialWsId)
  const [profileId, setProfileId] = useState('')
  const [harness, setHarness] = useState<WorkerHarnessId>(props.defaultHarness)
  const [provider, setProvider] = useState('')
  const [model, setModel] = useState('')
  const [editMode, setEditMode] = useState<'worktree' | 'in-place'>(() => resolveWsEditMode(initialWsId))
  const [title, setTitle] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')

  const profileEntries = Object.entries(props.profiles ?? {})
  const modelOptions = (props.providers ?? []).flatMap(p => (!provider || p.id === provider ? p.models.map(m => m.id) : []))

  const applyProfile = (pid: string) => {
    setProfileId(pid)
    const p = props.profiles?.[pid]
    if (!p) return
    setHarness(p.harness)
    setProvider(p.provider ?? '')
    setModel(p.model ?? '')
  }

  const submit = async () => {
    setBusy(true); setErr('')
    try {
      const th = await api.createThread({
        ...(workspaceId ? { workspaceId } : {}),
        ...(profileId ? { profileId } : {}),
        harness,
        ...(provider.trim() ? { provider: provider.trim() } : {}),
        ...(model.trim() ? { model: model.trim() } : {}),
        editMode,
        ...(title.trim() ? { title: title.trim() } : {}),
      })
      props.onCreated(th)
      props.onClose()
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
    } finally { setBusy(false) }
  }

  return (
    <div className="modal-backdrop" onClick={props.onClose}>
      <div className="modal-card" onClick={e => e.stopPropagation()} role="dialog" aria-modal="true" aria-label="新建直连工位">
        <div className="modal-head">
          <span className="topbar-group"><Plus size={15} /> <strong>新建直连工位线程</strong></span>
          <button type="button" className="btn btn-ghost btn-xs" onClick={props.onClose}><X size={15} /></button>
        </div>
        <div className="modal-body">
          {err && <div className="banner-err">{err}</div>}
          <div className="field">
            <label className="field-label">目标工作区</label>
            <select
              className="select"
              value={workspaceId}
              onChange={e => {
                const nextId = e.target.value
                setWorkspaceId(nextId)
                setEditMode(resolveWsEditMode(nextId))
              }}
            >
              {props.workspaces.length === 0 && <option value="">请先在「设置」添加工作区</option>}
              {props.workspaces.map(w => <option key={w.id} value={w.id}>{w.id} ({w.baseBranch})</option>)}
            </select>
            {workspaceId && (
              <span className="gov-row-sub mono">{props.workspaces.find(w => w.id === workspaceId)?.repository}</span>
            )}
          </div>
          <div className="field">
            <label className="field-label">工位标题（可选，默认取首句）</label>
            <input className="input" value={title} onChange={e => setTitle(e.target.value)} placeholder="如：优化登录态刷新逻辑" />
          </div>
          <details className="new-thread-advanced">
            <summary>
              引擎与隔离设置 · {harnessDisplayName(harness)} · {editMode === 'worktree' ? '独立分支副本' : '直接改当前目录'}
            </summary>
            <div className="new-thread-advanced-body">
              {profileEntries.length > 0 && (
                <div className="field">
                  <label className="field-label">快捷工位预设（Profile，可选）</label>
                  <select className="select" value={profileId} onChange={e => applyProfile(e.target.value)}>
                    <option value="">自定义执行器与模型</option>
                    {profileEntries.map(([id, p]) => (
                      <option key={id} value={id}>{p.label ?? id} ({p.harness}{p.model ? ` · ${p.model}` : ''})</option>
                    ))}
                  </select>
                </div>
              )}
              <div className="field-row">
                <div className="field">
                  <label className="field-label">执行器 (Harness)</label>
                  <select className="select" value={harness} onChange={e => setHarness(e.target.value as WorkerHarnessId)}>
                    {[...WORKER_HARNESS_IDS]
                      .sort((a, b) => {
                        const pa = props.harnesses.find(h => h.id === a), pb = props.harnesses.find(h => h.id === b)
                        const rank = (id: WorkerHarnessId, p?: HarnessProbe) => {
                          if (!p) return id === 'pi' ? 0 : 1
                          if (p.readiness === 'ready') return 0
                          if (p.readiness === 'needs_auth' || p.available) return 1
                          return 2
                        }
                        return rank(a, pa) - rank(b, pb)
                      })
                      .map(id => {
                        const p = props.harnesses.find(h => h.id === id)
                        const ok = id === 'pi' || !p || p.available
                        const tag = !p ? '' : p.readiness === 'ready' ? ' (已就绪)' : p.readiness === 'needs_auth' ? ' (需登录)' : p.available ? '' : ' (未安装)'
                        return <option key={id} value={id} disabled={!ok}>{harnessDisplayName(id)}{tag}</option>
                      })}
                  </select>
                </div>
                <div className="field">
                  <label className="field-label">隔离模式</label>
                  <select className="select" value={editMode} onChange={e => setEditMode(e.target.value as 'worktree' | 'in-place')}>
                    <option value="in-place">直接改当前目录</option>
                    <option value="worktree">独立分支副本（并行隔离）</option>
                  </select>
                </div>
              </div>
              <div className="field-row">
                <div className="field">
                  <label className="field-label">模型源（留空跟随执行器原生/默认配置）</label>
                  <select className="select" value={provider} onChange={e => setProvider(e.target.value)}>
                    <option value="">跟随执行器原生 / 默认</option>
                    {(props.providers ?? []).map(p => <option key={p.id} value={p.id}>{p.name ?? p.id} ({p.models.length})</option>)}
                  </select>
                </div>
                <div className="field">
                  <label className="field-label">指定模型（可选）</label>
                  <input className="input mono" list="dsh-newthread-models" value={model} onChange={e => setModel(e.target.value)} placeholder="留空按默认模型" />
                  <datalist id="dsh-newthread-models">
                    {modelOptions.slice(0, 120).map(m => <option key={m} value={m} />)}
                  </datalist>
                </div>
              </div>
            </div>
          </details>
        </div>
        <div className="modal-foot">
          <button type="button" className="btn btn-ghost" onClick={props.onClose}>取消</button>
          <button type="button" className="btn btn-primary" disabled={busy || !workspaceId} onClick={() => void submit()}>
            {busy ? '创建中…' : '创建并进入'}
          </button>
        </div>
      </div>
    </div>
  )
}

export function ImportSessionModal(props: {
  readonly onClose: () => void
  readonly onImported: (th: ThreadRecord) => void
}) {
  const [query, setQuery] = useState('')
  const [provider, setProvider] = useState<'' | 'claude' | 'codex'>('')
  const [list, setList] = useState<ImportableSession[]>([])
  const [loading, setLoading] = useState(true)
  const [importingId, setImportingId] = useState('')
  const [err, setErr] = useState('')

  useEffect(() => {
    let active = true
    setLoading(true)
    const timer = setTimeout(() => {
      void api.listImportable(query, provider || undefined)
        .then(res => { if (active) setList(res) })
        .catch(e => { if (active) setErr(e instanceof Error ? e.message : String(e)) })
        .finally(() => { if (active) setLoading(false) })
    }, 150)
    return () => { active = false; clearTimeout(timer) }
  }, [query, provider])

  const handleImport = async (s: ImportableSession) => {
    setImportingId(s.sessionId); setErr('')
    try {
      const res = await api.importSession(s.provider, s.sessionId, s.workspaceId)
      props.onImported(res.thread)
      props.onClose()
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
    } finally { setImportingId('') }
  }

  return (
    <div className="modal-backdrop" onClick={props.onClose}>
      <div className="modal-card is-wide" onClick={e => e.stopPropagation()} role="dialog" aria-modal="true" aria-label="导入本机历史会话">
        <div className="modal-head">
          <span className="topbar-group"><History size={15} /> <strong>接管本机 Claude / Codex 历史会话（只读扫描）</strong></span>
          <button type="button" className="btn btn-ghost btn-xs" onClick={props.onClose}><X size={15} /></button>
        </div>
        <div className="modal-body">
          {err && <div className="banner-err">{err}</div>}
          <div className="topbar-group">
            <Search size={14} className="muted" />
            <input className="input" value={query} onChange={e => setQuery(e.target.value)} placeholder="按标题、目录或分支过滤…" />
            <select className="select select-sm" value={provider} onChange={e => setProvider(e.target.value as '' | 'claude' | 'codex')}>
              <option value="">全部来源</option>
              <option value="claude">Claude Code</option>
              <option value="codex">Codex</option>
            </select>
          </div>
          {loading ? (
            <div className="muted">正在只读扫描 ~/.claude/projects 与 ~/.codex/sessions…</div>
          ) : list.length === 0 ? (
            <div className="muted">未检出可导入的历史会话</div>
          ) : (
            <div className="gov-list">
              {list.map(s => (
                <div key={`${s.provider}:${s.sessionId}`} className="gov-row">
                  <div className="gov-row-main">
                    <span className="gov-row-title">{s.title}</span>
                    <span className="gov-row-sub mono">
                      {s.provider} · {s.messageCount} 条消息 · {s.workspaceId ?? s.cwd ?? '未知目录'}
                    </span>
                  </div>
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    disabled={Boolean(importingId)}
                    onClick={() => void handleImport(s)}
                  >
                    {importingId === s.sessionId ? '导入中…' : '接管续聊'}
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
