/** 原生多 Agent 蜂群组建弹窗：选定 Git 工作区、预设编队（工蜂+审查官 / 双工蜂分片+审查+集成）与成员花名册配置。 */
import { Plus, Trash2, Users, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { api } from '../../lib/api'
import type {
  CreateSwarmMemberInput, HarnessProbe, ProviderSummary, SwarmMemberRole,
  SwarmSummaryView, WorkerHarnessId, WorkspaceDef,
} from '../../types'

interface MemberDraft {
  readonly key: string
  readonly name: string
  readonly role: SwarmMemberRole
  readonly harness: WorkerHarnessId
  readonly provider: string
  readonly model: string
  readonly editMode: 'worktree' | 'in-place'
  readonly brief: string
  readonly briefDirty: boolean
}

const HARNESS_OPTIONS: readonly WorkerHarnessId[] = ['pi', 'claude', 'codex', 'omp', 'opencode', 'gemini', 'agy', 'dsh']
const ROLE_LABELS: Record<SwarmMemberRole, string> = { author: '工蜂实现', reviewer: '审查官', integrator: '集成官', worker: '通用协作' }

function buildRoleBrief(name: string, role: SwarmMemberRole, goal: string, slot?: 'a' | 'b'): string {
  const scope = goal.trim() || '当前选定工作区的目标任务'
  if (role === 'author') {
    const part = slot === 'a' ? '负责前半部分 / 模块 A 实现与自测，' : slot === 'b' ? '负责后半部分 / 模块 B 实现与自测，' : ''
    return `围绕目标「${scope}」${part}在独立 worktree 完成编码与验证后，在看板 @reviewer 汇报改动摘要与测试结果。`
  }
  if (role === 'reviewer') {
    return `围绕目标「${scope}」只读审查各工蜂提交，核验边界/测试/红线；发现问题直接 @对应工蜂 返工，全部通过后回复 @coordinator [done]。`
  }
  if (role === 'integrator') {
    return `在 @reviewer 放行后，围绕目标「${scope}」负责整合各分片分支冲突与回归验证，确认全绿后回复 @coordinator [done]。`
  }
  return `协助推进目标「${scope}」（成员 ${name}），完成后在看板汇报结论并在收口时标记 [done]。`
}

function makePresetMembers(preset: 'author-reviewer' | 'sharded-quad', goal: string): MemberDraft[] {
  const stamp = Date.now()
  const base: Array<Omit<MemberDraft, 'key' | 'brief' | 'briefDirty'> & { readonly slot?: 'a' | 'b' }> = preset === 'author-reviewer'
    ? [
        { name: 'author', role: 'author', harness: 'pi', provider: '', model: '', editMode: 'worktree' },
        { name: 'reviewer', role: 'reviewer', harness: 'claude', provider: '', model: '', editMode: 'in-place' },
      ]
    : [
        { name: 'author-a', role: 'author', harness: 'pi', provider: '', model: '', editMode: 'worktree', slot: 'a' },
        { name: 'author-b', role: 'author', harness: 'codex', provider: '', model: '', editMode: 'worktree', slot: 'b' },
        { name: 'reviewer', role: 'reviewer', harness: 'claude', provider: '', model: '', editMode: 'in-place' },
        { name: 'integrator', role: 'integrator', harness: 'pi', provider: '', model: '', editMode: 'in-place' },
      ]
  return base.map((m, idx) => ({
    key: `swm-${stamp}-${idx}-${Math.random().toString(36).slice(2, 6)}`,
    name: m.name,
    role: m.role,
    harness: m.harness,
    provider: m.provider,
    model: m.model,
    editMode: m.editMode,
    brief: buildRoleBrief(m.name, m.role, goal, m.slot),
    briefDirty: false,
  }))
}

export function SwarmModal(props: {
  readonly workspaces: readonly WorkspaceDef[]
  readonly harnesses: readonly HarnessProbe[]
  readonly providers?: readonly ProviderSummary[]
  readonly initialWorkspaceId?: string
  readonly initialGoal?: string
  readonly onClose: () => void
  readonly onCreated: (swarm: SwarmSummaryView) => void
}) {
  const [workspaceId, setWorkspaceId] = useState(props.initialWorkspaceId || props.workspaces[0]?.id || '')
  const [title, setTitle] = useState('')
  const [goal, setGoal] = useState(props.initialGoal ?? '')
  const [preset, setPreset] = useState<'author-reviewer' | 'sharded-quad'>('author-reviewer')
  const [members, setMembers] = useState<MemberDraft[]>(() => makePresetMembers('author-reviewer', props.initialGoal ?? ''))
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const onCloseRef = useRef(props.onClose)
  onCloseRef.current = props.onClose

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onCloseRef.current() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  const handleGoalChange = (nextGoal: string) => {
    setGoal(nextGoal)
    setMembers(prev => prev.map(m => {
      if (m.briefDirty) return m
      const slot = m.name.endsWith('-a') ? 'a' : m.name.endsWith('-b') ? 'b' : undefined
      return { ...m, brief: buildRoleBrief(m.name, m.role, nextGoal, slot) }
    }))
  }

  const applyPreset = (id: 'author-reviewer' | 'sharded-quad') => { setPreset(id); setMembers(makePresetMembers(id, goal)) }
  const updateRow = (key: string, patch: Partial<MemberDraft>) => setMembers(prev => prev.map(row => (row.key === key ? { ...row, ...patch } : row)))

  const addMember = () => {
    if (members.length >= 8) return
    const idx = members.length + 1
    const name = `worker-${idx}`
    setMembers(prev => [...prev, {
      key: `swm-${Date.now()}-${idx}`, name, role: 'worker', harness: 'pi', provider: '', model: '', editMode: 'worktree',
      brief: buildRoleBrief(name, 'worker', goal), briefDirty: false,
    }])
  }

  const removeMember = (key: string) => { if (members.length > 1) setMembers(prev => prev.filter(r => r.key !== key)) }

  const submit = async () => {
    if (!workspaceId || members.length === 0) return
    const cleanMembers: CreateSwarmMemberInput[] = members.map((m, idx) => ({
      name: m.name.trim() || `worker-${idx + 1}`,
      role: m.role,
      harness: m.harness,
      ...(m.provider.trim() ? { provider: m.provider.trim() } : {}),
      ...(m.model.trim() ? { model: m.model.trim() } : {}),
      editMode: m.editMode,
      brief: m.brief.trim() || buildRoleBrief(m.name.trim() || `worker-${idx + 1}`, m.role, goal),
      wakeOnStart: m.role !== 'reviewer' && m.role !== 'integrator',
    }))
    setBusy(true); setErr('')
    try {
      const res = await api.createSwarm({
        title: title.trim() || goal.trim().slice(0, 36) || '多 Agent 协作蜂群',
        workspaceId,
        ...(goal.trim() ? { goal: goal.trim() } : {}),
        members: cleanMembers,
      })
      props.onCreated(res.swarm)
    } catch (e) { setErr(e instanceof Error ? e.message : String(e)) }
    finally { setBusy(false) }
  }

  return (
    <div className="modal-backdrop" onClick={props.onClose}>
      <div className="modal-card is-wide" onClick={e => e.stopPropagation()} role="dialog" aria-modal="true" aria-label="组建原生多 Agent 蜂群">
        <div className="modal-head">
          <span className="topbar-group"><Users size={15} /> <strong>组建原生蜂群（共享 #seq 看板 + 独立工位）</strong></span>
          <button type="button" className="btn btn-ghost btn-xs" onClick={props.onClose} aria-label="关闭"><X size={15} /></button>
        </div>
        <div className="modal-body">
          {err && <div className="banner-err">{err}</div>}
          <div className="race-preset-bar">
            <span className="field-label">快速编队</span>
            <button type="button" className={`btn btn-xs${preset === 'author-reviewer' ? ' btn-primary' : ''}`} onClick={() => applyPreset('author-reviewer')}>
              预设 1：工蜂 + 审查官 (Author + Reviewer)
            </button>
            <button type="button" className={`btn btn-xs${preset === 'sharded-quad' ? ' btn-primary' : ''}`} onClick={() => applyPreset('sharded-quad')}>
              预设 2：双工蜂分片 + 审查官 + 集成官
            </button>
          </div>
          <div className="field-row">
            <div className="field">
              <label className="field-label">目标 Git 工作区</label>
              <select className="select" value={workspaceId} onChange={e => setWorkspaceId(e.target.value)}>
                {props.workspaces.length === 0 && <option value="">请先在「设置」添加工作区</option>}
                {props.workspaces.map(w => <option key={w.id} value={w.id}>{w.id} ({w.baseBranch})</option>)}
              </select>
            </div>
            <div className="field">
              <label className="field-label">蜂群名称（可选）</label>
              <input className="input" value={title} onChange={e => setTitle(e.target.value)} placeholder="默认取任务目标前 36 字" />
            </div>
          </div>
          <div className="field">
            <label className="field-label">共享总目标（将自动注入未手改的成员 Brief）</label>
            <textarea className="wf-json-editor" rows={2} autoFocus value={goal} onChange={e => handleGoalChange(e.target.value)} placeholder="描述本次协作目标、验收边界或分工要点…" />
          </div>
          <div className="field">
            <div className="race-contender-head">
              <span className="field-label">蜂群花名册（<span className="tabular">{members.length}/8</span>）</span>
              <button type="button" className="btn btn-ghost btn-xs" disabled={members.length >= 8} onClick={addMember}><Plus size={12} /> 添加成员</button>
            </div>
            <div className="race-contender-list">
              {members.map((row, idx) => {
                const models = (props.providers ?? []).flatMap(p => (!row.provider || p.id === row.provider ? p.models.map(m => m.id) : []))
                const listId = `dsh-swarm-models-${row.key}`
                return (
                  <div key={row.key} className="swarm-draft-card">
                    <div className="swarm-draft-top">
                      <span className="pill mono tabular">#{idx + 1}</span>
                      <div className="swarm-draft-grid">
                        <input className="input input-sm mono" aria-label={`成员 ${idx + 1} 呼号`} value={row.name} onChange={e => updateRow(row.key, { name: e.target.value })} placeholder="呼号 (如 author)" />
                        <select
                          className="select select-sm" aria-label={`成员 ${idx + 1} 角色`} value={row.role}
                          onChange={e => {
                            const role = e.target.value as SwarmMemberRole
                            updateRow(row.key, { role, editMode: role === 'reviewer' || role === 'integrator' ? 'in-place' : 'worktree', ...(row.briefDirty ? {} : { brief: buildRoleBrief(row.name, role, goal) }) })
                          }}
                        >
                          {(['author', 'reviewer', 'integrator', 'worker'] as const).map(r => <option key={r} value={r}>{ROLE_LABELS[r]}</option>)}
                        </select>
                        <select className="select select-sm" aria-label={`成员 ${idx + 1} 执行器`} value={row.harness} onChange={e => updateRow(row.key, { harness: e.target.value as WorkerHarnessId })}>
                          {HARNESS_OPTIONS.map(id => {
                            const p = props.harnesses.find(h => h.id === id)
                            const ok = id === 'pi' || !p || p.available
                            return <option key={id} value={id} disabled={!ok}>{id}{ok ? '' : ' (未检出)'}</option>
                          })}
                        </select>
                        <select className="select select-sm" aria-label={`成员 ${idx + 1} 工作区模式`} value={row.editMode} onChange={e => updateRow(row.key, { editMode: e.target.value as 'worktree' | 'in-place' })}>
                          <option value="worktree">独立 Worktree</option>
                          <option value="in-place">主区只读/原地</option>
                        </select>
                        <select className="select select-sm" aria-label={`成员 ${idx + 1} 模型源`} value={row.provider} onChange={e => updateRow(row.key, { provider: e.target.value })}>
                          <option value="">继承默认模型源</option>
                          {(props.providers ?? []).map(p => <option key={p.id} value={p.id}>{p.name ?? p.id}</option>)}
                        </select>
                        <input className="input input-sm mono" list={listId} value={row.model} onChange={e => updateRow(row.key, { model: e.target.value })} placeholder="模型（可选）" />
                        <datalist id={listId}>{models.slice(0, 120).map(m => <option key={m} value={m} />)}</datalist>
                      </div>
                      <button type="button" className="btn btn-ghost btn-xs" disabled={members.length <= 1} onClick={() => removeMember(row.key)} title="移除成员"><Trash2 size={12} /></button>
                    </div>
                    <textarea className="wf-json-editor" rows={2} value={row.brief} onChange={e => updateRow(row.key, { brief: e.target.value, briefDirty: true })} placeholder="成员任务 Brief…" />
                  </div>
                )
              })}
            </div>
          </div>
        </div>
        <div className="modal-foot">
          <button type="button" className="btn btn-ghost" onClick={props.onClose}>取消</button>
          <button type="button" className="btn btn-primary" disabled={busy || !workspaceId || members.length === 0} onClick={() => void submit()}>
            <Users size={14} /> {busy ? '组建中…' : `启动 ${members.length} 人蜂群`}
          </button>
        </div>
      </div>
    </div>
  )
}
