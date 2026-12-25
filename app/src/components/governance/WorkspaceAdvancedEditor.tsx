/** 工作区与通用空间的高级配置展开面板。 */
import { Save } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { WorkspaceDef } from '../../types'
import { SegmentedControl, type SegmentedOption } from './SegmentedControl'

const EDIT_MODE_OPTIONS: readonly SegmentedOption<'worktree' | 'in-place'>[] = [
  { value: 'worktree', label: 'Worktree 隔离' }, { value: 'in-place', label: '原地修改' },
]
const ISOLATION_OPTIONS: readonly SegmentedOption<'I1' | 'I2' | 'I3' | 'I4' | 'I5'>[] = [
  { value: 'I1', label: 'I1' }, { value: 'I2', label: 'I2' }, { value: 'I3', label: 'I3' },
  { value: 'I4', label: 'I4' }, { value: 'I5', label: 'I5' },
]
const APPROVAL_OPTIONS: readonly SegmentedOption<'' | 'always-ask' | 'smart-auto' | 'full-trust'>[] = [
  { value: '', label: '跟随全局', title: '跟随全局审批档位' },
  { value: 'smart-auto', label: '智能审批', title: '智能审批（风险动作触发）' },
  { value: 'always-ask', label: '逐次确认', title: '逐次确认（写/命令每次审批）' },
  { value: 'full-trust', label: '全自动', title: '全自动（仅硬红线拦截）' },
]

function parseListInput(raw: string, byLineOnly: boolean): string[] {
  const re = byLineOnly ? /\r?\n/ : /[\r\n,]+/
  return raw.split(re).map(s => s.trim()).filter(Boolean)
}

export function WorkspaceAdvancedEditor(props: {
  readonly ws: WorkspaceDef
  readonly busy: boolean
  readonly onSave: (patch: Partial<WorkspaceDef>) => Promise<void>
}) {
  const isSpace = props.ws.kind === 'space'
  const [description, setDescription] = useState(props.ws.description ?? '')
  const [editMode, setEditMode] = useState<'worktree' | 'in-place'>(props.ws.editMode ?? 'worktree')
  const [verifyText, setVerifyText] = useState((props.ws.verifyCommands ?? []).join('\n'))
  const [branchPrefix, setBranchPrefix] = useState(props.ws.branchPrefix ?? 'sec/')
  const [isolation, setIsolation] = useState<'I1' | 'I2' | 'I3' | 'I4' | 'I5'>(props.ws.isolation ?? 'I2')
  const [approvalMode, setApprovalMode] = useState<'' | 'always-ask' | 'smart-auto' | 'full-trust'>(props.ws.approvalMode ?? '')
  const [prepare, setPrepare] = useState(props.ws.prepare ?? '')
  const [cowText, setCowText] = useState((props.ws.cowPaths ?? []).join(', '))

  useEffect(() => {
    setDescription(props.ws.description ?? '')
    setEditMode(props.ws.editMode ?? 'worktree')
    setVerifyText((props.ws.verifyCommands ?? []).join('\n'))
    setBranchPrefix(props.ws.branchPrefix ?? 'sec/')
    setIsolation(props.ws.isolation ?? 'I2')
    setApprovalMode(props.ws.approvalMode ?? '')
    setPrepare(props.ws.prepare ?? '')
    setCowText((props.ws.cowPaths ?? []).join(', '))
  }, [props.ws])

  const submit = () => void props.onSave({
    ...(isSpace ? { description: description.trim() || undefined, editMode: 'in-place' } : {
      editMode, branchPrefix: branchPrefix.trim() || 'sec/', cowPaths: parseListInput(cowText, false),
    }),
    verifyCommands: parseListInput(verifyText, true),
    isolation,
    approvalMode: approvalMode || undefined,
    prepare: prepare.trim() || undefined,
  })

  return (
    <details className="gov-details" data-testid={`ws-advanced-${props.ws.id}`}>
      <summary>{isSpace ? '高级配置（用途说明 · 审批与验证命令）' : '高级配置（编辑模式 · 验证命令 · 分支前缀 · 隔离与单仓审批）'}</summary>
      <div className="gov-details-body">
        {isSpace ? (
          <label className="field">
            <span className="field-label">用途说明</span>
            <input className="input" value={description} onChange={e => setDescription(e.target.value)} placeholder="一句话说明这个空间负责的事务" maxLength={200} />
          </label>
        ) : (
          <div className="field">
            <span className="field-label">编辑模式</span>
            <SegmentedControl size="xs" testId={`ws-editmode-${props.ws.id}`} ariaLabel={`${props.ws.id} 编辑模式`}
              options={EDIT_MODE_OPTIONS} value={editMode} onChange={setEditMode} />
            {editMode === 'in-place' && (
              <span className="gov-row-sub">原地修改直接在原目录读写，强制单任务互斥（并发为 1）</span>
            )}
          </div>
        )}
        <div className="field-row">
          {!isSpace && (
            <label className="field">
              <span className="field-label">分支前缀</span>
              <input className="input mono" value={branchPrefix} onChange={e => setBranchPrefix(e.target.value)} placeholder="sec/" />
            </label>
          )}
          <div className="field">
            <span className="field-label">隔离等级</span>
            <SegmentedControl size="xs" testId={`ws-isolation-${props.ws.id}`} ariaLabel={`${props.ws.id} 隔离等级`}
              options={ISOLATION_OPTIONS} value={isolation} onChange={setIsolation} />
          </div>
          <div className="field">
            <span className="field-label">单仓审批档位</span>
            <SegmentedControl size="xs" testId={`ws-approval-${props.ws.id}`} ariaLabel={`${props.ws.id} 单仓审批档位`}
              options={APPROVAL_OPTIONS} value={approvalMode} onChange={setApprovalMode} />
          </div>
        </div>
        <label className="field">
          <span className="field-label">准备命令</span>
          <input className="input mono" value={prepare} onChange={e => setPrepare(e.target.value)} placeholder="如：pnpm install --frozen-lockfile" />
        </label>
        <label className="field">
          <span className="field-label">验证命令（每行一条）</span>
          <textarea className="gov-textarea mono" rows={3} value={verifyText} onChange={e => setVerifyText(e.target.value)} placeholder="pnpm typecheck&#10;pnpm test" />
        </label>
        {!isSpace && (
          <label className="field">
            <span className="field-label">共享路径（逗号或换行分隔）</span>
            <textarea className="gov-textarea mono" rows={2} value={cowText} onChange={e => setCowText(e.target.value)} placeholder="node_modules, .cache" />
          </label>
        )}
        <div className="topbar-group">
          <button type="button" className="btn btn-primary btn-xs" disabled={props.busy} onClick={submit}>
            <Save size={12} /> 保存高级配置
          </button>
        </div>
      </div>
    </details>
  )
}
