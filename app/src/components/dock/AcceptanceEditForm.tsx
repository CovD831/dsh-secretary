/** 就地「修改验收单并重跑」表单：编辑验收标准 / 命令 / 受保护路径，保存即重新冻结并在同一 Worktree 重验。 */
import { Play, Plus, X } from 'lucide-react'
import { useState } from 'react'
import { api } from '../../lib/api'
import type { AcceptanceItem, WorkItemRecord } from '../../types'

const toLines = (v: string): string[] => v.split('\n').map(x => x.trim()).filter(Boolean)

export function AcceptanceEditForm(props: {
  readonly workItem: WorkItemRecord
  readonly taskId: string
  readonly onSaved: (msg: string) => void
  readonly onCancel: () => void
  readonly onToast: (msg: string) => void
}) {
  const c = props.workItem.acceptance
  const [doneMeans, setDoneMeans] = useState(props.workItem.doneMeans ?? '')
  const [items, setItems] = useState<AcceptanceItem[]>(() => (c?.items ?? []).map(i => ({ ...i })))
  const [commands, setCommands] = useState((c?.commands ?? []).join('\n'))
  const [protectedPaths, setProtectedPaths] = useState((c?.protectedPaths ?? []).join('\n'))
  const [maxRounds, setMaxRounds] = useState(String(c?.maxReworkRounds ?? 2))
  const [busy, setBusy] = useState(false)

  const patchItem = (idx: number, p: Partial<AcceptanceItem>) => setItems(prev => prev.map((it, i) => (i === idx ? { ...it, ...p } : it)))
  const addItem = () => setItems(prev => [...prev, { id: `ac-${Date.now().toString(36)}-${prev.length}`, criterion: '', required: true }])

  const save = async () => {
    const cleaned = items
      .map(it => {
        const bUrl = it.browserCheck?.url.trim()
        return {
          ...it,
          criterion: it.criterion.trim(),
          command: it.command?.trim() || undefined,
          browserCheck: bUrl ? { ...(it.browserCheck ?? {}), url: bUrl, captureScreenshot: it.browserCheck?.captureScreenshot ?? true } : undefined,
        }
      })
      .filter(it => it.criterion)
    const cmds = toLines(commands)
    if (cleaned.length === 0 && cmds.length === 0) { props.onToast('请至少保留一条验收标准或命令'); return }
    setBusy(true)
    try {
      const res = await api.updateWorkItemAcceptance(props.workItem.id, {
        ...(doneMeans.trim() ? { doneMeans: doneMeans.trim() } : {}),
        items: cleaned,
        commands: cmds,
        protectedPaths: toLines(protectedPaths),
        maxReworkRounds: Math.min(6, Math.max(1, Number(maxRounds) || 2)),
        rerunTaskId: props.taskId,
      })
      props.onSaved(res.task ? '验收单已重新冻结，已在同一 Worktree 发起重验' : '验收单已重新冻结')
    } catch (e) { props.onToast(e instanceof Error ? e.message : String(e)) }
    finally { setBusy(false) }
  }

  return (
    <div className="acc-edit">
      <div className="banner-info">保存会重新冻结验收单（重算受保护文件哈希与基线红测），并立即在同一 Worktree 重验。</div>
      <label className="field">
        <span className="field-label">完成标准（doneMeans）</span>
        <input className="input" value={doneMeans} onChange={e => setDoneMeans(e.target.value)} placeholder="一句话说清做到什么算完成" />
      </label>
      <div className="field">
        <span className="field-label">逐条验收标准</span>
        {items.map((it, idx) => (
          <div key={it.id} className="acc-edit-item">
            <input className="input" value={it.criterion} onChange={e => patchItem(idx, { criterion: e.target.value })} placeholder="验收标准（自然语言，交独立模型核验）" />
            <input
              className="input mono"
              value={it.browserCheck?.url ?? ''}
              onChange={e => {
                const url = e.target.value
                patchItem(idx, { browserCheck: url ? { ...(it.browserCheck ?? {}), url, captureScreenshot: it.browserCheck?.captureScreenshot ?? true } : undefined })
              }}
              placeholder="可选：本机前端验收 URL（如 http://127.0.0.1:4330/）"
            />
            <div className="acc-edit-item-row">
              <input className="input mono" value={it.command ?? ''} onChange={e => patchItem(idx, { command: e.target.value })} placeholder="可选：确定性验证命令（退出码 0 即通过）" />
              <label className="check-label">
                <input type="checkbox" checked={it.required} onChange={e => patchItem(idx, { required: e.target.checked })} /> 必过
              </label>
              <button type="button" className="btn btn-ghost btn-xs" title="删除此条" onClick={() => setItems(prev => prev.filter((_, i) => i !== idx))}>
                <X size={12} />
              </button>
            </div>
          </div>
        ))}
        <button type="button" className="btn btn-ghost btn-xs acc-edit-add" onClick={addItem}><Plus size={12} /> 新增一条验收标准</button>
      </div>
      <label className="field">
        <span className="field-label">全局确定性命令（每行一条）</span>
        <textarea className="wf-json-editor mono" rows={3} value={commands} onChange={e => setCommands(e.target.value)} placeholder="pnpm typecheck" />
      </label>
      <label className="field">
        <span className="field-label">受保护路径（每行一条，Worker 改动即判篡改）</span>
        <textarea className="wf-json-editor mono" rows={3} value={protectedPaths} onChange={e => setProtectedPaths(e.target.value)} placeholder="tests/" />
      </label>
      <label className="field">
        <span className="field-label">最大返工轮数</span>
        <input className="input input-sm mono acc-edit-rounds" value={maxRounds} onChange={e => setMaxRounds(e.target.value)} inputMode="numeric" />
      </label>
      <div className="topbar-group">
        <button type="button" className="btn btn-primary btn-xs" disabled={busy} onClick={() => void save()}>
          <Play size={12} /> {busy ? '重验中…' : '保存并重跑'}
        </button>
        <button type="button" className="btn btn-ghost btn-xs" disabled={busy} onClick={props.onCancel}>取消</button>
      </div>
    </div>
  )
}
