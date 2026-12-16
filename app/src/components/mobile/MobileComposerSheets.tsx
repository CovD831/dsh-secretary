import { Play, Plus, Search, Send, Trash2, X } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { api } from '../../lib/api'
import type { HarnessProbe, ProviderSummary, QuickCommandItem, ThreadRecord, WorkerHarnessId } from '../../types'

const EFFORTS = ['low', 'medium', 'high', 'xhigh'] as const

export function MobileModelSheet(props: {
  readonly thread: ThreadRecord
  readonly harnesses: readonly HarnessProbe[]
  readonly providers: readonly ProviderSummary[]
  readonly onClose: () => void
  readonly onApplied: (th: ThreadRecord) => void
  readonly onToast: (msg: string) => void
}) {
  const [harness, setHarness] = useState<WorkerHarnessId>(props.thread.harness)
  const [provider, setProvider] = useState(props.thread.provider ?? '')
  const [model, setModel] = useState(props.thread.model ?? '')
  const [effort, setEffort] = useState(props.thread.effort ?? 'medium')
  const [saving, setSaving] = useState(false)

  const apply = async (next?: { provider?: string; model?: string }) => {
    if (saving) return
    setSaving(true)
    const p = next?.provider !== undefined ? next.provider : provider
    const m = next?.model !== undefined ? next.model : model
    try {
      const updated = await api.updateThread(props.thread.id, {
        harness,
        ...(p ? { provider: p } : {}),
        ...(m ? { model: m } : {}),
        effort,
      })
      props.onApplied(updated)
      props.onToast(`已切换为 ${updated.harness}${updated.model ? ` · ${updated.model}` : ''}`)
      props.onClose()
    } catch (e) { props.onToast(e instanceof Error ? e.message : String(e)) }
    finally { setSaving(false) }
  }

  const shownProviders = provider ? props.providers.filter(p => p.id === provider) : props.providers

  return (
    <div className="mob-sheet-backdrop" onClick={props.onClose}>
      <div className="mob-sheet mob-sheet-tall" role="dialog" aria-modal="true" aria-label="切换模型与推理强度" onClick={e => e.stopPropagation()}>
        <div className="mob-sheet-head">
          <strong className="mob-sheet-title">模型与推理强度</strong>
          <button type="button" className="btn btn-ghost mob-head-icon-btn" onClick={props.onClose}><X size={16} /></button>
        </div>
        <div className="mob-sheet-scroll">
          <div className="mob-sheet-sec">
            <span className="field-label">执行器 (Harness)</span>
            <div className="mob-chip-wrap">
              {props.harnesses.map(h => (
                <button key={h.id} type="button" disabled={!h.available && h.id !== 'pi'} className={`mob-chip${harness === h.id ? ' is-active' : ''}`} onClick={() => setHarness(h.id)}>
                  {h.label}
                </button>
              ))}
            </div>
          </div>

          <div className="mob-sheet-sec">
            <span className="field-label">推理强度 (Effort)</span>
            <div className="mob-chip-wrap">
              {EFFORTS.map(ef => (
                <button key={ef} type="button" className={`mob-chip mono${effort === ef ? ' is-active' : ''}`} onClick={() => setEffort(ef)}>
                  {ef}
                </button>
              ))}
            </div>
          </div>

          <div className="mob-sheet-sec">
            <span className="field-label">模型源 (Provider)</span>
            <div className="mob-chip-wrap">
              <button type="button" className={`mob-chip${provider === '' ? ' is-active' : ''}`} onClick={() => setProvider('')}>全部模型源</button>
              {props.providers.map(p => (
                <button key={p.id} type="button" className={`mob-chip${provider === p.id ? ' is-active' : ''}`} onClick={() => setProvider(p.id)}>
                  {p.name || p.id}
                </button>
              ))}
            </div>
          </div>

          <div className="mob-sheet-sec">
            <span className="field-label">一键切换模型</span>
            <div className="mob-model-list">
              {shownProviders.flatMap(p => p.models.map(m => (
                <button
                  key={`${p.id}:${m.id}`} type="button"
                  className={`mob-action-row${model === m.id && (!provider || provider === p.id) ? ' is-active' : ''}`}
                  disabled={saving}
                  onClick={() => { setProvider(p.id); setModel(m.id); void apply({ provider: p.id, model: m.id }) }}
                >
                  <span className="mono">{m.name || m.id}</span>
                  <span className="muted mono">{p.id}</span>
                </button>
              )))}
            </div>
          </div>
        </div>
        <div className="mob-sheet-foot">
          <button type="button" className="btn btn-primary mob-cta-full" disabled={saving} onClick={() => void apply()}>
            {saving ? '切换中…' : '应用当前配置'}
          </button>
        </div>
      </div>
    </div>
  )
}

export function MobileQuickCommandsSheet(props: {
  readonly workspaceId?: string
  readonly threadId?: string
  readonly onClose: () => void
  readonly onInsertDraft: (text: string) => void
  readonly onSendPrompt: (text: string) => Promise<void>
  readonly onToast: (msg: string) => void
}) {
  const [items, setItems] = useState<QuickCommandItem[]>([])
  const [loading, setLoading] = useState(true)
  const [showAdd, setShowAdd] = useState(false)
  const [label, setLabel] = useState('')
  const [kind, setKind] = useState<'prompt' | 'command'>('prompt')
  const [body, setBody] = useState('')
  const [runResult, setRunResult] = useState<{ label: string; output: string } | null>(null)
  const [busyId, setBusyId] = useState('')

  const load = useCallback(async () => {
    setLoading(true)
    try { setItems(await api.listQuickCommands()) }
    catch (e) { props.onToast(e instanceof Error ? e.message : String(e)) }
    finally { setLoading(false) }
  }, [props.onToast])

  useEffect(() => { void load() }, [load])

  const handleSave = async () => {
    if (!label.trim() || !body.trim()) return
    try {
      await api.saveQuickCommand({ label: label.trim(), kind, body: body.trim(), workspaceId: props.workspaceId, autoSend: kind === 'prompt' })
      setLabel(''); setBody(''); setShowAdd(false)
      await load()
    } catch (e) { props.onToast(e instanceof Error ? e.message : String(e)) }
  }

  const handleRun = async (item: QuickCommandItem) => {
    if (item.kind === 'prompt') { props.onClose(); await props.onSendPrompt(item.body); return }
    setBusyId(item.id)
    try {
      const res = await api.runQuickCommand(item.id, { workspaceId: props.workspaceId, threadId: props.threadId })
      setRunResult({ label: item.label, output: res.output ?? ([res.stdout, res.stderr].filter(Boolean).join('\n') || res.error || '(无输出)') })
    } catch (e) { props.onToast(e instanceof Error ? e.message : String(e)) }
    finally { setBusyId('') }
  }
  const handleDelete = async (id: string) => {
    try { await api.deleteQuickCommand(id); setItems(prev => prev.filter(x => x.id !== id)) }
    catch (e) { props.onToast(e instanceof Error ? e.message : String(e)) }
  }

  return (
    <div className="mob-sheet-backdrop" onClick={props.onClose}>
      <div className="mob-sheet mob-sheet-tall" role="dialog" aria-modal="true" aria-label="快捷指令" onClick={e => e.stopPropagation()}>
        <div className="mob-sheet-head">
          <strong className="mob-sheet-title">快捷指令</strong>
          <div className="topbar-group">
            <button type="button" className="btn btn-sm" onClick={() => setShowAdd(v => !v)}><Plus size={14} /> 新增</button>
            <button type="button" className="btn btn-ghost mob-head-icon-btn" onClick={props.onClose}><X size={16} /></button>
          </div>
        </div>
        <div className="mob-sheet-scroll">
          {showAdd && (
            <div className="mob-card">
              <input className="input" value={label} onChange={e => setLabel(e.target.value)} placeholder="指令名称（如：跑单测 / 总结改动）" />
              <div className="mob-chip-wrap">
                <button type="button" className={`mob-chip${kind === 'prompt' ? ' is-active' : ''}`} onClick={() => setKind('prompt')}>对话提示词</button>
                <button type="button" className={`mob-chip${kind === 'command' ? ' is-active' : ''}`} onClick={() => setKind('command')}>只读命令直跑</button>
              </div>
              <textarea className="mob-file-editor mono" rows={3} value={body} onChange={e => setBody(e.target.value)} placeholder={kind === 'prompt' ? '输入提示词内容…' : '输入安全只读命令（如 git status --short）'} />
              <button type="button" className="btn btn-primary btn-sm" disabled={!label.trim() || !body.trim()} onClick={() => void handleSave()}>保存快捷指令</button>
            </div>
          )}
          {runResult && (
            <div className="mob-card">
              <div className="mob-card-row"><strong>{runResult.label} 输出</strong><button type="button" className="btn btn-ghost btn-xs" onClick={() => setRunResult(null)}>收起</button></div>
              <pre className="mob-file-code mono">{runResult.output}</pre>
            </div>
          )}
          {loading && <div className="mob-empty-card">加载快捷指令…</div>}
          {!loading && items.length === 0 && <div className="mob-empty-card">暂无快捷指令，点击右上角「+ 新增」添加常用提示词或只读命令。</div>}
          {items.map(item => (
            <div key={item.id} className="mob-card">
              <div className="mob-card-row">
                <span className="topbar-group">
                  <span className={`pill ${item.kind === 'command' ? 'pill-slate' : 'pill-brass'}`}>{item.kind === 'command' ? '命令' : '提示词'}</span>
                  <strong>{item.label}</strong>
                </span>
                <div className="topbar-group">
                  {item.kind === 'prompt' && <button type="button" className="btn btn-ghost btn-xs" onClick={() => { props.onInsertDraft(item.body); props.onClose() }}>填入</button>}
                  <button type="button" className="btn btn-primary btn-xs" disabled={busyId === item.id} onClick={() => void handleRun(item)}>
                    {item.kind === 'command' ? <><Play size={11} /> 直跑</> : <><Send size={11} /> 发送</>}
                  </button>
                  <button type="button" className="btn btn-ghost btn-xs" aria-label="删除快捷指令" onClick={() => void handleDelete(item.id)}><Trash2 size={12} /></button>
                </div>
              </div>
              <div className="muted mono mob-cmd-preview">{item.body}</div>
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}

export function MobileAtFileSheet(props: {
  readonly workspaceId: string
  readonly threadId?: string
  readonly onClose: () => void
  readonly onPickFile: (path: string) => void
}) {
  const [q, setQ] = useState('')
  const [files, setFiles] = useState<string[]>([])

  useEffect(() => {
    let alive = true
    const timer = setTimeout(() => {
      void api.searchFiles(props.workspaceId, q.trim(), props.threadId)
        .then(list => { if (alive) setFiles(list) })
        .catch(() => { if (alive) setFiles([]) })
    }, 120)
    return () => { alive = false; clearTimeout(timer) }
  }, [q, props.workspaceId, props.threadId])

  return (
    <div className="mob-sheet-backdrop" onClick={props.onClose}>
      <div className="mob-sheet mob-sheet-tall" role="dialog" aria-modal="true" aria-label="引用工作区文件" onClick={e => e.stopPropagation()}>
        <div className="mob-sheet-head">
          <strong className="mob-sheet-title">@ 引用文件</strong>
          <button type="button" className="btn btn-ghost mob-head-icon-btn" onClick={props.onClose}><X size={16} /></button>
        </div>
        <div className="mob-sheet-scroll">
          <div className="mob-search-bar">
            <Search size={15} className="muted" />
            <input className="mob-search-input" value={q} onChange={e => setQ(e.target.value)} placeholder="输入文件名筛选…" autoFocus />
          </div>
          {files.map(f => (
            <button key={f} type="button" className="mob-action-row mono" onClick={() => { props.onPickFile(f); props.onClose() }}>
              {f}
            </button>
          ))}
          {files.length === 0 && <div className="mob-empty-card">未找到匹配文件</div>}
        </div>
      </div>
    </div>
  )
}
