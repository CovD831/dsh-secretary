/** 工作区与命名通用空间管理子面板：支持添加 Git 仓或创建非 Git 事务空间、编辑高级配置与清理过期 Worktree。 */
import { FolderPlus, Trash2 } from 'lucide-react'
import { useEffect, useState } from 'react'
import { api } from '../../lib/api'
import { govApi } from '../../lib/api-gov'
import { fetchMediaState, runMediaGc, type MediaStatsView } from '../../lib/api-media-muse'
import { requestGovSection, type GovSectionId } from '../../lib/gov-deep-link'
import type { WorkspaceDef } from '../../types'
import { SegmentedControl, type SegmentedOption } from './SegmentedControl'
import { WorkspaceAdvancedEditor } from './WorkspaceAdvancedEditor'

const CREATE_KIND_OPTIONS: readonly SegmentedOption<'git' | 'space'>[] = [
  { value: 'git', label: 'Git 仓库' },
  { value: 'space', label: '通用空间' },
]

export function SettingsWorkspacesPanel(props: {
  readonly workspaces: readonly WorkspaceDef[]
  readonly onNavigate?: (section: GovSectionId, highlightSettingId?: string) => void
  readonly onMessage: (msg: string) => void
  readonly onRefresh: () => void
}) {
  const [createKind, setCreateKind] = useState<'git' | 'space'>('git')
  const [wsId, setWsId] = useState('')
  const [wsRepo, setWsRepo] = useState('')
  const [wsBranch, setWsBranch] = useState('main')
  const [wsEditMode, setWsEditMode] = useState<'worktree' | 'in-place'>('worktree')
  const [spaceId, setSpaceId] = useState('')
  const [spaceDesc, setSpaceDesc] = useState('')
  const [confirmRemoveId, setConfirmRemoveId] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [mediaStats, setMediaStats] = useState<MediaStatsView | null>(null)

  useEffect(() => {
    void fetchMediaState().then(res => { if (res.stats) setMediaStats(res.stats) }).catch(() => undefined)
  }, [])

  const jumpToSubagents = () => {
    if (props.onNavigate) props.onNavigate('routing', 'routing-subagents')
    else requestGovSection('routing', 'routing-subagents')
  }

  const persistList = async (next: readonly WorkspaceDef[], okText: string) => {
    setBusy(true)
    try {
      await govApi.putWorkspaces(next)
      props.onMessage(okText)
      props.onRefresh()
      return true
    } catch (e) { props.onMessage(e instanceof Error ? e.message : String(e)); return false }
    finally { setBusy(false) }
  }

  const addWorkspace = async () => {
    const id = wsId.trim(), repository = wsRepo.trim()
    if (!id || !repository) { props.onMessage('请填写工作区别名和仓库绝对路径'); return }
    const next: WorkspaceDef[] = [
      ...props.workspaces,
      { id, repository, baseBranch: wsBranch.trim() || 'main', editMode: wsEditMode },
    ]
    const ok = await persistList(next, `已保存工作区 ${id}`)
    if (ok) { setWsId(''); setWsRepo(''); setWsEditMode('worktree') }
  }

  const addNamedSpace = async () => {
    const id = spaceId.trim()
    if (!id) { props.onMessage('请填写空间英文短标识（如 douyin-ops）'); return }
    setBusy(true)
    try {
      await govApi.createSpace({ id, ...(spaceDesc.trim() ? { description: spaceDesc.trim() } : {}) })
      props.onMessage(`已创建通用空间 ${id}`)
      setSpaceId(''); setSpaceDesc('')
      props.onRefresh()
    } catch (e) { props.onMessage(e instanceof Error ? e.message : String(e)) }
    finally { setBusy(false) }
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
        <h3 className="gov-section-title">工作区（{props.workspaces.length}）</h3>
        <div className="topbar-group">
          <button type="button" className="btn btn-ghost btn-xs" data-testid="ws-jump-subagents" onClick={jumpToSubagents}>
            子代理并发与递归在「模型与生成」页设置
          </button>
          <button type="button" className="btn btn-ghost btn-xs" disabled={busy} onClick={() => void runGc()}>清理过期 Worktree</button>
        </div>
      </div>

      <div className="field">
        <SegmentedControl size="xs" testId="ws-create-kind" ariaLabel="新建类型" options={CREATE_KIND_OPTIONS} value={createKind} onChange={setCreateKind} />
        {createKind === 'git' ? (
          <>
            <div className="field-row">
              <input className="input mono" value={wsId} onChange={e => setWsId(e.target.value)} placeholder="工作区别名（小写字母/数字/连字符）" />
              <input className="input mono" value={wsBranch} onChange={e => setWsBranch(e.target.value)} placeholder="基线分支（默认 main）" />
            </div>
            <div className="topbar-group">
              <input className="input mono" value={wsRepo} onChange={e => setWsRepo(e.target.value)} placeholder="仓库绝对路径" />
              <button type="button" className="btn btn-sm" onClick={() => void pickRepoDir()}>选目录</button>
              <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={() => void addWorkspace()}>
                <FolderPlus size={13} /> 添加
              </button>
            </div>
          </>
        ) : (
          <div className="topbar-group">
            <input className="input mono" data-testid="space-create-id" value={spaceId} onChange={e => setSpaceId(e.target.value)} placeholder="空间标识（如 douyin-ops）" />
            <input className="input" data-testid="space-create-desc" value={spaceDesc} onChange={e => setSpaceDesc(e.target.value)} placeholder="用途说明（可选）" maxLength={200} />
            <button type="button" className="btn btn-primary btn-sm" data-testid="space-create-submit" disabled={busy} onClick={() => void addNamedSpace()}>
              <FolderPlus size={13} /> 创建空间
            </button>
          </div>
        )}
      </div>

      <div className="gov-list" data-setting-id="workspaces-advanced">
        {props.workspaces.length === 0 ? (
          <div className="muted">尚未注册工作区或通用空间。</div>
        ) : props.workspaces.map(w => (
          <div key={w.id} className="gov-card">
            <div className="gov-card-head">
              <div className="gov-row-main">
                <span className="gov-row-title">
                  {w.id}
                  {w.kind === 'space' ? (
                    <span className="pill pill-sage">通用空间</span>
                  ) : (
                    <>
                      <span className="pill mono">{w.baseBranch}</span>
                      {w.editMode === 'in-place' && <span className="pill">原地互斥</span>}
                    </>
                  )}
                </span>
                <span className="gov-row-sub mono">
                  {w.kind === 'space' && w.description ? `${w.description} · ${w.repository}` : w.repository}
                </span>
              </div>
              <div className="topbar-group">
                {confirmRemoveId === w.id ? (
                  <>
                    <button
                      type="button"
                      className="btn btn-danger btn-xs"
                      onClick={() => {
                        setConfirmRemoveId(null)
                        void persistList(props.workspaces.filter(x => x.id !== w.id), `已移除 ${w.id}`)
                      }}
                    >
                      确认移除
                    </button>
                    <button type="button" className="btn btn-ghost btn-xs" onClick={() => setConfirmRemoveId(null)}>取消</button>
                  </>
                ) : (
                  <button type="button" className="btn btn-ghost btn-xs" title="移除" onClick={() => setConfirmRemoveId(w.id)}>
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
              onSave={async patch => {
                await persistList(
                  props.workspaces.map(x => {
                    if (x.id !== w.id) return x
                    const merged: WorkspaceDef = { ...x, ...patch }
                    if (patch.approvalMode === undefined) delete (merged as { approvalMode?: unknown }).approvalMode
                    if (patch.prepare === undefined) delete (merged as { prepare?: unknown }).prepare
                    if (patch.description === undefined) delete (merged as { description?: unknown }).description
                    return merged
                  }),
                  `已保存 ${w.id} 高级配置`,
                )
              }}
            />
          </div>
        ))}
      </div>

      <section className="gov-section" data-setting-id="media-library">
        <div className="gov-section-head">
          <h3 className="gov-section-title">素材库路径与安全回收</h3>
          <div className="topbar-group">
            <button type="button" className="btn btn-ghost btn-xs" disabled={busy} onClick={() => {
              setBusy(true)
              void Promise.all([govApi.scanStorage(), runMediaGc({ dryRun: true })])
                .then(([r, mgc]) => {
                  if (mgc.stats) setMediaStats(mgc.stats)
                  props.onMessage(`扫描完成：工作区可回收 ${Math.round(r.reclaimableBytes / 1024)} KB；素材库待清理 ${mgc.removedArtifactIds.length} 项 / 孤儿 ${mgc.removedOrphanFiles.length} 个 (${Math.round(mgc.reclaimedBytes / 1024)} KB)`)
                })
                .catch(e => props.onMessage(e instanceof Error ? e.message : String(e)))
                .finally(() => setBusy(false))
            }}>预演回收</button>
            <button type="button" className="btn btn-xs" disabled={busy} onClick={() => {
              setBusy(true)
              void runMediaGc({ dryRun: false })
                .then(mgc => {
                  if (mgc.stats) setMediaStats(mgc.stats)
                  props.onMessage(`已安全回收 ${mgc.removedArtifactIds.length} 项过期未引用素材与 ${mgc.removedOrphanFiles.length} 个孤儿文件，释放 ${Math.round(mgc.reclaimedBytes / 1024)} KB（保留置顶与活跃引用 ${mgc.keptArtifactIds.length} 项）`)
                })
                .catch(e => props.onMessage(e instanceof Error ? e.message : String(e)))
                .finally(() => setBusy(false))
            }}>执行安全回收</button>
          </div>
        </div>
        <div className="gov-card">
          <div className="gov-row-sub mono">
            存放路径：{mediaStats?.mediaDir ?? '<stateDir>/media-blobs/'}（按 SHA-256 存盘，不入记忆 Git 仓，仅对工位开放只读 @引用）
          </div>
          {mediaStats && (
            <div className="gov-row-sub mono">
              当前索引 {mediaStats.artifactCount} 项（置顶 {mediaStats.pinnedCount}）· 物理文件 {mediaStats.blobFileCount} 个 · 占用 {Math.round(mediaStats.totalBytes / 1024)} KB
            </div>
          )}
        </div>
      </section>
    </div>
  )
}
