/** 工作区管理子面板：增删 Git 工作区、原地切换 editMode、配置 S2 编码并发上限（1–4）与清理过期 Worktree。 */
import { FolderPlus, Save, Trash2 } from 'lucide-react'
import { useEffect, useState } from 'react'
import { api } from '../../lib/api'
import { govApi } from '../../lib/api-gov'
import type { WorkspaceDef } from '../../types'
import { SegmentedControl, type SegmentedOption } from './SegmentedControl'

const EDIT_MODE_OPTIONS: readonly SegmentedOption<'worktree' | 'in-place'>[] = [
  { value: 'worktree', label: 'worktree' }, { value: 'in-place', label: 'in-place' },
]
const CONC_OPTIONS: readonly SegmentedOption<'1' | '2' | '3' | '4'>[] = [
  { value: '1', label: '1' }, { value: '2', label: '2' }, { value: '3', label: '3' }, { value: '4', label: '4' },
]
const ISOLATION_OPTIONS: readonly SegmentedOption<'I1' | 'I2' | 'I3' | 'I4' | 'I5'>[] = [
  { value: 'I1', label: 'I1' }, { value: 'I2', label: 'I2' }, { value: 'I3', label: 'I3' },
  { value: 'I4', label: 'I4' }, { value: 'I5', label: 'I5' },
]
const APPROVAL_OPTIONS: readonly SegmentedOption<'' | 'always-ask' | 'smart-auto' | 'full-trust'>[] = [
  { value: '', label: '跟随全局', title: '跟随全局审批档位' },
  { value: 'smart-auto', label: '智能审批', title: 'smart-auto（风险动作触发）' },
  { value: 'always-ask', label: '逐次确认', title: 'always-ask（写/命令每次审批）' },
  { value: 'full-trust', label: '全自动', title: 'full-trust（仅硬红线拦截）' },
]

function parseListInput(raw: string, byLineOnly: boolean): string[] {
  const re = byLineOnly ? /\r?\n/ : /[\r\n,]+/
  return raw.split(re).map(s => s.trim()).filter(Boolean)
}

function WorkspaceAdvancedEditor(props: {
  readonly ws: WorkspaceDef
  readonly busy: boolean
  readonly onSave: (patch: Partial<WorkspaceDef>) => Promise<void>
}) {
  const [verifyText, setVerifyText] = useState((props.ws.verifyCommands ?? []).join('\n'))
  const [branchPrefix, setBranchPrefix] = useState(props.ws.branchPrefix ?? 'sec/')
  const [isolation, setIsolation] = useState<'I1' | 'I2' | 'I3' | 'I4' | 'I5'>(props.ws.isolation ?? 'I2')
  const [approvalMode, setApprovalMode] = useState<'' | 'always-ask' | 'smart-auto' | 'full-trust'>(props.ws.approvalMode ?? '')
  const [prepare, setPrepare] = useState(props.ws.prepare ?? '')
  const [cowText, setCowText] = useState((props.ws.cowPaths ?? []).join(', '))

  useEffect(() => {
    setVerifyText((props.ws.verifyCommands ?? []).join('\n'))
    setBranchPrefix(props.ws.branchPrefix ?? 'sec/')
    setIsolation(props.ws.isolation ?? 'I2')
    setApprovalMode(props.ws.approvalMode ?? '')
    setPrepare(props.ws.prepare ?? '')
    setCowText((props.ws.cowPaths ?? []).join(', '))
  }, [props.ws])

  const submit = () => void props.onSave({
    verifyCommands: parseListInput(verifyText, true),
    branchPrefix: branchPrefix.trim() || 'sec/',
    isolation,
    approvalMode: approvalMode || undefined,
    prepare: prepare.trim() || undefined,
    cowPaths: parseListInput(cowText, false),
  })

  return (
    <details className="gov-details" data-testid={`ws-advanced-${props.ws.id}`}>
      <summary>高级配置（验证命令 · 分支前缀 · 隔离与单仓审批）</summary>
      <div className="gov-details-body">
        <div className="field-row">
          <label className="field">
            <span className="field-label">分支前缀（branchPrefix）</span>
            <input className="input mono" value={branchPrefix} onChange={e => setBranchPrefix(e.target.value)} placeholder="sec/" />
          </label>
          <div className="field">
            <span className="field-label">隔离等级（isolation）</span>
            <SegmentedControl size="xs" testId={`ws-isolation-${props.ws.id}`} ariaLabel={`${props.ws.id} 隔离等级`}
              options={ISOLATION_OPTIONS} value={isolation} onChange={setIsolation} />
          </div>
        </div>
        <div className="field-row">
          <div className="field">
            <span className="field-label">单仓审批档位（approvalMode）</span>
            <SegmentedControl size="xs" testId={`ws-approval-${props.ws.id}`} ariaLabel={`${props.ws.id} 单仓审批档位`}
              options={APPROVAL_OPTIONS} value={approvalMode} onChange={setApprovalMode} />
          </div>
          <label className="field">
            <span className="field-label">准备命令（prepare）</span>
            <input className="input mono" value={prepare} onChange={e => setPrepare(e.target.value)} placeholder="如：pnpm install --frozen-lockfile" />
          </label>
        </div>
        <label className="field">
          <span className="field-label">验证命令（verifyCommands，每行一条）</span>
          <textarea className="gov-textarea mono" rows={3} value={verifyText} onChange={e => setVerifyText(e.target.value)} placeholder="pnpm typecheck&#10;pnpm test" />
        </label>
        <label className="field">
          <span className="field-label">CoW 共享路径（cowPaths，逗号或换行分隔）</span>
          <textarea className="gov-textarea mono" rows={2} value={cowText} onChange={e => setCowText(e.target.value)} placeholder="node_modules, .cache" />
        </label>
        <div className="topbar-group">
          <button type="button" className="btn btn-primary btn-xs" disabled={props.busy} onClick={submit}>
            <Save size={12} /> 保存高级配置
          </button>
        </div>
      </div>
    </details>
  )
}

export function SettingsWorkspacesPanel(props: {
  readonly workspaces: readonly WorkspaceDef[]
  readonly onMessage: (msg: string) => void
  readonly onRefresh: () => void
}) {
  const [wsId, setWsId] = useState('')
  const [wsRepo, setWsRepo] = useState('')
  const [wsBranch, setWsBranch] = useState('main')
  const [wsEditMode, setWsEditMode] = useState<'worktree' | 'in-place'>('worktree')
  const [wsMaxConc, setWsMaxConc] = useState(1)
  const [confirmRemoveId, setConfirmRemoveId] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const persistList = async (next: readonly WorkspaceDef[], okText: string) => {
    setBusy(true)
    try {
      await govApi.putWorkspaces(next)
      props.onMessage(okText)
      props.onRefresh()
    } catch (e) { props.onMessage(e instanceof Error ? e.message : String(e)) }
    finally { setBusy(false) }
  }

  const addWorkspace = async () => {
    const id = wsId.trim(), repository = wsRepo.trim()
    if (!id || !repository) { props.onMessage('请填写工作区别名和仓库绝对路径'); return }
    const next: WorkspaceDef[] = [
      ...props.workspaces,
      { id, repository, baseBranch: wsBranch.trim() || 'main', editMode: wsEditMode, maxConcurrentCoding: wsMaxConc },
    ]
    await persistList(next, `已保存工作区 ${id}`)
    setWsId(''); setWsRepo('')
  }

  const pickRepoDir = async () => {
    try {
      const r = await api.pickDirectory()
      if (r.cancelled) return
      if (!r.supported || r.busy) { props.onMessage(r.reason ?? '当前环境不支持原生选目录弹窗'); return }
      const p = r.probe
      if (p?.path) {
        setWsRepo(p.path)
        if (!wsId && p.suggestedId) setWsId(p.suggestedId)
        if (p.currentBranch) setWsBranch(p.currentBranch)
        if (p.suggestedEditMode) setWsEditMode(p.suggestedEditMode)
        if (p.error) props.onMessage(p.error)
      } else if (r.reason) {
        props.onMessage(r.reason)
      }
    } catch (e) { props.onMessage(e instanceof Error ? e.message : String(e)) }
  }

  const runGc = async () => {
    setBusy(true)
    try {
      const res = await govApi.gcWorkspaces()
      props.onMessage(`Worktree 清理完成（清理 ${res.removed ?? res.pruned ?? 0} 项）`)
    } catch (e) { props.onMessage(e instanceof Error ? e.message : String(e)) }
    finally { setBusy(false) }
  }

  return (
    <div className="gov-section">
      <div className="gov-section-head">
        <h3 className="gov-section-title">工作区与并发上限（{props.workspaces.length}）</h3>
        <button type="button" className="btn btn-ghost btn-xs" disabled={busy} onClick={() => void runGc()}>清理过期 Worktree</button>
      </div>

      <div className="field">
        <div className="field-row">
          <input className="input mono" value={wsId} onChange={e => setWsId(e.target.value)} placeholder="工作区别名（小写字母/数字/连字符）" />
          <input className="input mono" value={wsBranch} onChange={e => setWsBranch(e.target.value)} placeholder="基线分支（默认 main）" />
        </div>
        <div className="topbar-group">
          <input className="input mono" value={wsRepo} onChange={e => setWsRepo(e.target.value)} placeholder="仓库绝对路径" />
          <button type="button" className="btn btn-sm" onClick={() => void pickRepoDir()}>选目录</button>
          <SegmentedControl size="xs" testId="ws-add-editmode" ariaLabel="新建工作区编辑模式"
            options={EDIT_MODE_OPTIONS} value={wsEditMode} onChange={setWsEditMode} />
          <div className="gov-seg-labeled" title="编码并发槽上限">
            <span className="gov-seg-label">并发</span>
            <SegmentedControl size="xs" testId="ws-add-conc" ariaLabel="新建工作区并发上限"
              options={CONC_OPTIONS} value={String(wsMaxConc) as '1' | '2' | '3' | '4'}
              onChange={v => setWsMaxConc(Number(v))} />
          </div>
          <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={() => void addWorkspace()}>
            <FolderPlus size={13} /> 添加
          </button>
        </div>
      </div>

      <div className="gov-list" data-setting-id="workspaces-advanced">
        {props.workspaces.length === 0 ? (
          <div className="muted">尚未注册工作区。</div>
        ) : props.workspaces.map(w => (
          <div key={w.id} className="gov-card">
            <div className="gov-card-head">
              <div className="gov-row-main">
                <span className="gov-row-title">{w.id} <span className="pill mono">{w.baseBranch}</span></span>
                <span className="gov-row-sub mono">{w.repository}</span>
              </div>
              <div className="topbar-group">
                <SegmentedControl size="xs" testId={`ws-editmode-${w.id}`} ariaLabel={`${w.id} 编辑模式`}
                  options={EDIT_MODE_OPTIONS} value={w.editMode ?? 'worktree'} disabled={busy}
                  onChange={nextMode => void persistList(props.workspaces.map(x => x.id === w.id ? { ...x, editMode: nextMode } : x), `已切换 ${w.id} 为 ${nextMode}`)} />
                <div className="gov-seg-labeled">
                  <span className="gov-seg-label">并发</span>
                  <SegmentedControl size="xs" testId={`ws-conc-${w.id}`} ariaLabel={`${w.id} 编码并发上限`}
                    options={CONC_OPTIONS} value={String(w.maxConcurrentCoding ?? 1) as '1' | '2' | '3' | '4'} disabled={busy}
                    onChange={v => {
                      const nextMax = Number(v)
                      void persistList(props.workspaces.map(x => x.id === w.id ? { ...x, maxConcurrentCoding: nextMax } : x), `已更新 ${w.id} 编码并发上限为 ${nextMax}`)
                    }} />
                </div>
                {confirmRemoveId === w.id ? (
                  <>
                    <button
                      type="button"
                      className="btn btn-danger btn-xs"
                      onClick={() => {
                        setConfirmRemoveId(null)
                        void persistList(props.workspaces.filter(x => x.id !== w.id), `已移除工作区 ${w.id}`)
                      }}
                    >
                      确认移除
                    </button>
                    <button type="button" className="btn btn-ghost btn-xs" onClick={() => setConfirmRemoveId(null)}>取消</button>
                  </>
                ) : (
                  <button type="button" className="btn btn-ghost btn-xs" title="移除工作区" onClick={() => setConfirmRemoveId(w.id)}>
                    <Trash2 size={12} />
                  </button>
                )}
              </div>
            </div>
            {w.verifyCommands && w.verifyCommands.length > 0 && (
              <div className="gov-row-sub mono">验证命令：{w.verifyCommands.join(' && ')}</div>
            )}
            <WorkspaceAdvancedEditor
              ws={w}
              busy={busy}
              onSave={patch => persistList(
                props.workspaces.map(x => {
                  if (x.id !== w.id) return x
                  const merged: WorkspaceDef = { ...x, ...patch }
                  if (patch.approvalMode === undefined) delete (merged as { approvalMode?: unknown }).approvalMode
                  if (patch.prepare === undefined) delete (merged as { prepare?: unknown }).prepare
                  return merged
                }),
                `已保存 ${w.id} 高级配置`,
              )}
            />
          </div>
        ))}
      </div>
    </div>
  )
}
