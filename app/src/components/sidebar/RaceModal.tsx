/** 多执行器平行赛马发起弹窗：选定 Git 工作区、2–4 位并行选手（独立 Worktree）与可选自动验收命令。 */
import { Plus, Trash2, X, Zap } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { api } from '../../lib/api'
import type { HarnessProbe, ProviderSummary, RaceContenderInput, ThreadRecord, WorkerHarnessId, WorkspaceDef } from '../../types'

interface ContenderDraft {
  readonly key: string
  readonly harness: WorkerHarnessId
  readonly provider: string
  readonly model: string
  readonly label: string
}

const HARNESS_OPTIONS: readonly WorkerHarnessId[] = ['pi', 'claude', 'codex', 'omp', 'opencode', 'gemini', 'agy', 'dsh']

const PRESETS: readonly { readonly id: string; readonly title: string; readonly contenders: readonly Omit<ContenderDraft, 'key'>[] }[] = [
  {
    id: 'claude-codex',
    title: 'Claude vs Codex',
    contenders: [
      { harness: 'claude', provider: '', model: '', label: 'Claude' },
      { harness: 'codex', provider: '', model: '', label: 'Codex' },
    ],
  },
  {
    id: 'pi-codex',
    title: 'Pi vs Codex (同源双驱)',
    contenders: [
      { harness: 'pi', provider: '', model: '', label: 'Pi' },
      { harness: 'codex', provider: '', model: '', label: 'Codex' },
    ],
  },
]

const makeDraft = (base: Omit<ContenderDraft, 'key'>, idx: number): ContenderDraft => ({
  ...base,
  key: `c-${Date.now()}-${idx}-${Math.random().toString(36).slice(2, 6)}`,
})

export function RaceModal(props: {
  readonly workspaces: readonly WorkspaceDef[]
  readonly harnesses: readonly HarnessProbe[]
  readonly providers?: readonly ProviderSummary[]
  readonly initialWorkspaceId?: string
  readonly initialPrompt?: string
  readonly onClose: () => void
  readonly onStarted: (threads: ThreadRecord[]) => void
}) {
  const [workspaceId, setWorkspaceId] = useState(props.initialWorkspaceId || props.workspaces[0]?.id || '')
  const [prompt, setPrompt] = useState(props.initialPrompt ?? '')
  const [contenders, setContenders] = useState<ContenderDraft[]>(() => PRESETS[1]!.contenders.map(makeDraft))
  const [verifyCommands, setVerifyCommands] = useState('')
  const [autoPersist, setAutoPersist] = useState(false)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const onCloseRef = useRef(props.onClose)
  onCloseRef.current = props.onClose

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onCloseRef.current() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  const updateRow = (key: string, patch: Partial<Omit<ContenderDraft, 'key'>>) => {
    setContenders(prev => prev.map(row => (row.key === key ? { ...row, ...patch } : row)))
  }

  const addContender = () => {
    if (contenders.length >= 4) return
    setContenders(prev => [...prev, makeDraft({ harness: 'pi', provider: '', model: '', label: `选手 ${prev.length + 1}` }, prev.length)])
  }

  const removeContender = (key: string) => {
    if (contenders.length <= 2) return
    setContenders(prev => prev.filter(row => row.key !== key))
  }

  const submit = async () => {
    if (!workspaceId || !prompt.trim() || contenders.length < 2) return
    setBusy(true); setErr('')
    try {
      const cmds = verifyCommands.split('\n').map(s => s.trim()).filter(Boolean)
      const bodyContenders: RaceContenderInput[] = contenders.map((c, idx) => ({
        harness: c.harness,
        ...(c.provider.trim() ? { provider: c.provider.trim() } : {}),
        ...(c.model.trim() ? { model: c.model.trim() } : {}),
        label: c.label.trim() || `${c.harness}-${idx + 1}`,
      }))
      const res = await api.startRace({
        workspaceId,
        prompt: prompt.trim(),
        ...(autoPersist && cmds.length > 0 ? { persistent: { enabled: true, commands: cmds } } : {}),
        contenders: bodyContenders,
      })
      props.onStarted(res.threads)
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="modal-backdrop" onClick={props.onClose}>
      <div className="modal-card is-wide" onClick={e => e.stopPropagation()} role="dialog" aria-modal="true" aria-label="发起多执行器平行赛马">
        <div className="modal-head">
          <span className="topbar-group"><Zap size={15} /> <strong>多执行器平行赛马（独立 Worktree）</strong></span>
          <button type="button" className="btn btn-ghost btn-xs" onClick={props.onClose} aria-label="关闭"><X size={15} /></button>
        </div>

        <div className="modal-body">
          {err && <div className="banner-err">{err}</div>}
          <div className="race-preset-bar">
            <span className="field-label">快速预设</span>
            {PRESETS.map(p => (
              <button
                key={p.id}
                type="button"
                className="btn btn-xs"
                onClick={() => setContenders(p.contenders.map(makeDraft))}
              >
                {p.title}
              </button>
            ))}
          </div>

          <div className="field">
            <label className="field-label">目标 Git 工作区</label>
            <select className="select" value={workspaceId} onChange={e => setWorkspaceId(e.target.value)}>
              {props.workspaces.length === 0 && <option value="">请先在「设置」添加工作区</option>}
              {props.workspaces.map(w => <option key={w.id} value={w.id}>{w.id} ({w.baseBranch})</option>)}
            </select>
          </div>

          <div className="field">
            <label className="field-label">赛马任务指令（将同时下发给所有选手）</label>
            <textarea
              className="wf-json-editor"
              rows={3}
              autoFocus
              value={prompt}
              onChange={e => setPrompt(e.target.value)}
              placeholder="描述要实现的功能或修复的问题，各选手将在独立 Git Worktree 并行编码…"
            />
          </div>

          <div className="field">
            <div className="race-contender-head">
              <span className="field-label">参赛选手（{contenders.length}/4）</span>
              <button type="button" className="btn btn-ghost btn-xs" disabled={contenders.length >= 4} onClick={addContender}>
                <Plus size={12} /> 添加选手
              </button>
            </div>
            <div className="race-contender-list">
              {contenders.map((row, idx) => {
                const models = (props.providers ?? []).flatMap(p => (!row.provider || p.id === row.provider ? p.models.map(m => m.id) : []))
                const listId = `dsh-race-models-${row.key}`
                return (
                  <div key={row.key} className="race-contender-row">
                    <span className="pill mono tabular">#{idx + 1}</span>
                    <div className="race-contender-grid">
                      <select
                        className="select select-sm"
                        aria-label={`选手 ${idx + 1} 执行器`}
                        value={row.harness}
                        onChange={e => updateRow(row.key, { harness: e.target.value as WorkerHarnessId })}
                      >
                        {HARNESS_OPTIONS.map(id => {
                          const p = props.harnesses.find(h => h.id === id)
                          const ok = id === 'pi' || !p || p.available
                          return <option key={id} value={id} disabled={!ok}>{id}{ok ? '' : ' (未检出)'}</option>
                        })}
                      </select>
                      <select
                        className="select select-sm"
                        aria-label={`选手 ${idx + 1} 模型源`}
                        value={row.provider}
                        onChange={e => updateRow(row.key, { provider: e.target.value })}
                      >
                        <option value="">继承默认模型源</option>
                        {(props.providers ?? []).map(p => <option key={p.id} value={p.id}>{p.name ?? p.id}</option>)}
                      </select>
                      <input
                        className="input input-sm mono"
                        list={listId}
                        value={row.model}
                        onChange={e => updateRow(row.key, { model: e.target.value })}
                        placeholder="模型（可选）"
                      />
                      <datalist id={listId}>
                        {models.slice(0, 120).map(m => <option key={m} value={m} />)}
                      </datalist>
                      <input
                        className="input input-sm"
                        value={row.label}
                        onChange={e => updateRow(row.key, { label: e.target.value })}
                        placeholder={`标签（默认 ${row.harness}-${idx + 1}）`}
                      />
                    </div>
                    <button
                      type="button"
                      className="btn btn-ghost btn-xs"
                      disabled={contenders.length <= 2}
                      onClick={() => removeContender(row.key)}
                      title="移除选手"
                    >
                      <Trash2 size={12} />
                    </button>
                  </div>
                )
              })}
            </div>
          </div>

          <div className="field">
            <div className="race-contender-head">
              <label className="field-label" htmlFor="race-verify-cmds">验收命令（每行一条，可选）</label>
              <label className="check-label">
                <input type="checkbox" checked={autoPersist} onChange={e => setAutoPersist(e.target.checked)} />
                自动开启各选手持续自验
              </label>
            </div>
            <textarea
              id="race-verify-cmds"
              className="wf-json-editor mono"
              rows={2}
              value={verifyCommands}
              onChange={e => {
                const next = e.target.value
                setVerifyCommands(next)
                if (next.trim() && !autoPersist) setAutoPersist(true)
              }}
              placeholder="pnpm typecheck&#10;node --test"
            />
          </div>
        </div>

        <div className="modal-foot">
          <button type="button" className="btn btn-ghost" onClick={props.onClose}>取消</button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={busy || !workspaceId || !prompt.trim() || contenders.length < 2}
            onClick={() => void submit()}
          >
            <Zap size={14} /> {busy ? '启动中…' : `发起 ${contenders.length} 路赛马`}
          </button>
        </div>
      </div>
    </div>
  )
}
