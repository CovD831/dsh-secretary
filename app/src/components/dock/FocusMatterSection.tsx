/** 焦点收件箱「长期事项」分区：展示持续追踪事项、最近观察笔记与就地建档/结项。 */
import { Check, Layers, Plus, Trash2, X } from 'lucide-react'
import { useState } from 'react'
import { api } from '../../lib/api'
import type { WorkItemRecord, WorkspaceDef } from '../../types'

interface FocusMatterSectionProps {
  readonly workItems: readonly WorkItemRecord[]
  readonly workspaces: readonly WorkspaceDef[]
  readonly onRefreshFocus: () => void
  readonly onToast: (msg: string) => void
}

const STATUS_META: Record<WorkItemRecord['status'], { readonly label: string; readonly cls: string }> = {
  tracking: { label: '追踪中', cls: 'pill-sage' },
  working: { label: '执行中', cls: 'pill-brass' },
  needs_you: { label: '需处理', cls: 'pill-rust' },
  ready_to_merge: { label: '待合并', cls: 'pill-sage' },
  ready_to_close: { label: '待结项', cls: 'pill-sage' },
  done: { label: '已完成', cls: '' },
  cancelled: { label: '已取消', cls: '' },
}

export function FocusMatterSection(props: FocusMatterSectionProps) {
  const [adding, setAdding] = useState(false)
  const [title, setTitle] = useState('')
  const [doneMeans, setDoneMeans] = useState('')
  const [workspaceId, setWorkspaceId] = useState('')
  const [ttlDays, setTtlDays] = useState('14')
  const [busyId, setBusyId] = useState('')

  const openMatters = props.workItems.filter(w => w.kind === 'matter' && w.status !== 'done' && w.status !== 'cancelled')

  const handleCreate = async () => {
    if (!title.trim() || !doneMeans.trim()) {
      props.onToast('请填写事项标题与完成标准')
      return
    }
    setBusyId('create')
    try {
      const ws = workspaceId ? props.workspaces.find(w => w.id === workspaceId) : undefined
      const days = Number(ttlDays)
      await api.createWorkItem({
        title: title.trim(),
        kind: 'matter',
        doneMeans: doneMeans.trim(),
        ...(ws ? { workspaceId: ws.id, spaceKind: ws.kind === 'space' ? 'general' : 'workspace' } : {}),
        ...(Number.isFinite(days) && days > 0 ? { ttlDays: days } : {}),
      })
      setTitle(''); setDoneMeans(''); setWorkspaceId(''); setTtlDays('14'); setAdding(false)
      props.onRefreshFocus()
      props.onToast('已创建长期事项')
    } catch (e) { props.onToast(e instanceof Error ? e.message : String(e)) }
    finally { setBusyId('') }
  }

  const handleClose = async (id: string, cancel = false) => {
    setBusyId(id)
    try {
      await api.closeWorkItem(id, { cancel })
      props.onRefreshFocus()
      props.onToast(cancel ? '已取消事项并清理关联追踪' : '已结项')
    } catch (e) { props.onToast(e instanceof Error ? e.message : String(e)) }
    finally { setBusyId('') }
  }

  return (
    <div className="field">
      <div className="delivery-receipt-head">
        <span className="field-label"><Layers size={12} /> 长期事项 ({openMatters.length})</span>
        <button type="button" className="btn btn-ghost btn-xs" onClick={() => setAdding(v => !v)}>
          {adding ? <X size={12} /> : <Plus size={12} />} {adding ? '收起' : '新建事项'}
        </button>
      </div>

      {adding && (
        <div className="delivery-receipt">
          <input className="input" value={title} onChange={e => setTitle(e.target.value)} placeholder="事项标题（如：跟进抖音周更排期）" />
          <input className="input" value={doneMeans} onChange={e => setDoneMeans(e.target.value)} placeholder="完成标准（必填，如：完成前 3 期发布与复盘）" />
          <div className="field-row">
            <select className="select select-sm" value={workspaceId} onChange={e => setWorkspaceId(e.target.value)}>
              <option value="">不限定空间 / 工作区</option>
              {props.workspaces.map(w => (
                <option key={w.id} value={w.id}>{w.kind === 'space' ? `[空间] ${w.id}` : w.id}</option>
              ))}
            </select>
            <input className="input mono" value={ttlDays} onChange={e => setTtlDays(e.target.value)} placeholder="有效天数（默认 14）" />
            <button type="button" className="btn btn-primary btn-xs" disabled={busyId === 'create'} onClick={() => void handleCreate()}>保存</button>
          </div>
        </div>
      )}

      {openMatters.map(m => {
        const meta = STATUS_META[m.status] ?? { label: m.status, cls: '' }
        const latestNote = m.notes?.at(-1)
        const watchCount = m.watchIds?.length ?? 0
        return (
          <div key={m.id} className="delivery-receipt">
            <div className="delivery-receipt-head matter-card-head">
              <div className="gov-row-main">
                <span className="topbar-group">
                  <span className={`pill ${meta.cls}`}>{meta.label}</span>
                  <strong>#{m.number} {m.title}</strong>
                  {m.workspaceId && <span className="pill">{m.workspaceId}</span>}
                </span>
              </div>
              <span className="topbar-group matter-card-actions">
                <button type="button" className="btn btn-ghost btn-xs" disabled={busyId === m.id} title="标记结项" aria-label="标记结项" onClick={() => void handleClose(m.id, false)}>
                  <Check size={12} />
                </button>
                <button type="button" className="btn btn-ghost btn-xs" disabled={busyId === m.id} title="取消事项" aria-label="取消事项" onClick={() => void handleClose(m.id, true)}>
                  <Trash2 size={12} />
                </button>
              </span>
            </div>
            {(m.doneMeans || watchCount > 0 || latestNote) && (
              <div className="delivery-receipt-lead">
                {m.doneMeans && <div>目标：{m.doneMeans}</div>}
                {(watchCount > 0 || latestNote) && (
                  <div className="muted">
                    {watchCount > 0 ? `挂载追踪 ${watchCount} 项` : ''}
                    {watchCount > 0 && latestNote ? ' · ' : ''}
                    {latestNote ? `最近进展：${latestNote.text}` : ''}
                  </div>
                )}
              </div>
            )}
          </div>
        )
      })}
    </div>
  )
}
