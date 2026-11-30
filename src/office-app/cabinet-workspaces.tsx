/** 《机要文件柜 · 工作区标签页》：本机访达/系统文件夹选择器、Git 状态自动嗅探、安全一键初始化与渐进式高级配置。 */
import { type CSSProperties, type FormEvent, useState } from 'react'
import type { ApiResponse } from '../app/api.ts'
import type { DirectoryProbeResult } from '../app/system-dialog.ts'
import type { IsolationTier } from '../judgement/types.ts'
import type { ApprovalMode } from '../policy.ts'
import { OFFICE_THEME, officeCall } from './office-api.tsx'
import { DIEGETIC_DARK_INPUT, DIEGETIC_WALNUT_CARD, PIXEL_MONO_FONT, nineSliceButtonStyle } from './ui-skin.tsx'

type WorkspaceItem = NonNullable<ApiResponse<'GET settings'>['blocks']['workspaces']['value']>[number]
const ISOLATIONS: readonly { id: IsolationTier; hint: string }[] = [
  { id: 'I1', hint: 'I1 · 同仓轻量隔离' },
  { id: 'I2', hint: 'I2 · 标准 Git Worktree（推荐）' },
  { id: 'I3', hint: 'I3 · 严格工作区隔离' },
  { id: 'I4', hint: 'I4 · 独立副本隔离' },
  { id: 'I5', hint: 'I5 · 最严隔离' },
]
const APPROVAL_LABELS: readonly { id: '' | ApprovalMode; label: string }[] = [
  { id: '', label: '继承全局策略' },
  { id: 'smart-auto', label: '智能放行（推荐）' },
  { id: 'always-ask', label: '每次写前询问' },
  { id: 'full-trust', label: '完全信任免确认' },
]

const boxStyle: CSSProperties = { ...DIEGETIC_WALNUT_CARD, padding: 10 }
const inputStyle: CSSProperties = DIEGETIC_DARK_INPUT

export interface CabinetWorkspacesTabProps {
  readonly settings: ApiResponse<'GET settings'> | null
  readonly wsList: readonly WorkspaceItem[]
  readonly probes: Readonly<Record<string, DirectoryProbeResult>>
  readonly wsDirty: boolean
  readonly busy: boolean
  readonly onUpdateList: (updater: (prev: WorkspaceItem[]) => WorkspaceItem[], markDirty?: boolean) => void
  readonly onRecordProbe: (path: string, probe: DirectoryProbeResult) => void
  readonly onBusy: (busy: boolean) => void
  readonly onNotice: (msg: string) => void
  readonly onSaved: () => Promise<void>
}

export function CabinetWorkspacesTab({
  settings, wsList, probes, wsDirty, busy,
  onUpdateList, onRecordProbe, onBusy, onNotice, onSaved,
}: CabinetWorkspacesTabProps) {
  const [confirmDelIdx, setConfirmDelIdx] = useState<number | null>(null)
  const [expandedAdvanced, setExpandedAdvanced] = useState<Record<number, boolean>>({})

  const applyProbe = (idx: number | null, probe: DirectoryProbeResult) => {
    onRecordProbe(probe.path, probe)
    const nextItem: WorkspaceItem = {
      id: probe.suggestedId,
      repository: probe.gitRoot || probe.path,
      baseBranch: probe.baseBranch || 'main',
      branchPrefix: 'agent/',
      isolation: 'I2',
      ...(probe.suggestedVerifyCommands.length ? { verifyCommands: [...probe.suggestedVerifyCommands] } : {}),
      ...(probe.suggestedCowPaths.length ? { cowPaths: [...probe.suggestedCowPaths] } : {}),
    }
    if (idx === null) {
      onUpdateList(prev => [...prev, nextItem], true)
      onNotice(probe.isGitRepo ? `已选中目录并自动识别分支 ${probe.baseBranch}，请点「保存工作区档案」生效` : '已选中目录（未初始化 Git），可点卡片内「一键初始化 Git」后保存')
    } else {
      onUpdateList(prev => prev.map((x, i) => i === idx ? {
        ...x, repository: probe.path, baseBranch: probe.baseBranch || x.baseBranch,
        ...(!x.verifyCommands?.length && probe.suggestedVerifyCommands.length ? { verifyCommands: [...probe.suggestedVerifyCommands] } : {}),
      } : x), true)
    }
  }

  const pickDirectory = async (idx: number | null) => {
    if (busy) return
    onBusy(true); onNotice('')
    try {
      const curPath = idx !== null ? wsList[idx]?.repository : undefined
      const res = await officeCall('POST system/pick-directory', {
        body: { prompt: '选择本地代码仓库或项目文件夹（可在左下角新建文件夹）', ...(curPath ? { defaultPath: curPath } : {}) },
      })
      if (res.cancelled) { onNotice('已取消文件夹选择'); return }
      if (!res.supported || res.busy) { onNotice(res.reason || '当前环境不支持系统目录弹窗，可点「手动填路径」'); return }
      if (res.probe) applyProbe(idx, res.probe)
    } catch (err) {
      onNotice(err instanceof Error ? err.message : String(err))
    } finally { onBusy(false) }
  }

  const probePath = async (path: string, idx: number) => {
    if (!path.trim() || busy) return
    onBusy(true); onNotice('')
    try {
      const probe = await officeCall('POST system/probe-directory', { body: { path: path.trim() } })
      applyProbe(idx, probe)
    } catch (err) { onNotice(err instanceof Error ? err.message : String(err)) } finally { onBusy(false) }
  }

  const initGit = async (path: string, idx: number) => {
    if (!path.trim() || busy) return
    onBusy(true); onNotice('')
    try {
      const probe = await officeCall('POST system/init-git-repo', { body: { path: path.trim() } })
      applyProbe(idx, probe)
      onNotice(`已完成 Git 初始化并建立初始分支 ${probe.baseBranch}`)
    } catch (err) { onNotice(err instanceof Error ? err.message : String(err)) } finally { onBusy(false) }
  }

  const saveWorkspaces = async (e: FormEvent) => {
    e.preventDefault()
    if (!settings || busy) return
    onBusy(true); onNotice('')
    try {
      await officeCall('PUT settings/:block', { block: 'workspaces', body: { value: [...wsList], revision: settings.blocks.workspaces.revision } })
      setConfirmDelIdx(null); onNotice('工作区档案已保存并即时生效'); await onSaved()
    } catch (err) { onNotice(err instanceof Error ? err.message : String(err)) } finally { onBusy(false) }
  }

  return (
    <form onSubmit={e => { void saveWorkspaces(e) }} style={{ display: 'grid', gap: 10 }}>
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
        <button type="button" className="dsh-px-btn" disabled={busy} style={nineSliceButtonStyle(false, busy, 'gold')} onClick={() => { void pickDirectory(null) }}>选择文件夹并新增…</button>
        <button type="button" className="dsh-px-btn" disabled={busy} style={nineSliceButtonStyle(false, busy)} onClick={() => {
          setConfirmDelIdx(null)
          onUpdateList(prev => [...prev, { id: `ws-${prev.length + 1}`, repository: settings?.environment.root ?? '', baseBranch: 'main', branchPrefix: 'agent/', isolation: 'I2' }], true)
        }}>手动填路径</button>
        <button type="submit" className="dsh-px-btn" disabled={busy} style={nineSliceButtonStyle(false, busy, wsDirty ? 'approve' : 'wood')}>
          {wsDirty ? '保存工作区档案 ● 未保存' : '保存工作区档案'}
        </button>
      </div>

      {wsList.length === 0 && (
        <div style={{ ...boxStyle, fontSize: 12, opacity: 0.85 }}>
          暂未绑定外部项目目录（目前仅默认总台）。点上方「选择文件夹并新增…」即可从访达/系统窗口挑目录，支持新建空白目录后一键初始化 Git。
        </div>
      )}

      {wsList.map((ws, idx) => {
        const probe = ws.repository ? probes[ws.repository] : undefined
        const advOpen = Boolean(expandedAdvanced[idx])
        const editItem = (patch: Partial<WorkspaceItem>) => onUpdateList(p => p.map((x, i) => i === idx ? { ...x, ...patch } : x), true)
        return (
          <div key={idx} style={{ ...boxStyle, display: 'grid', gap: 8 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <strong style={{ color: OFFICE_THEME.borderGold }}>#{idx + 1} {ws.id || '未命名'}</strong>
                {probe && probe.isDirectory && probe.isGitRepo && probe.hasCommits && (
                  <span style={{ fontSize: 11, padding: '1px 6px', border: `1px solid ${OFFICE_THEME.done}`, color: OFFICE_THEME.done }}>Git 就绪 · {probe.baseBranch}</span>
                )}
                {probe && probe.isDirectory && (!probe.isGitRepo || !probe.hasCommits) && (
                  <span style={{ fontSize: 11, padding: '1px 6px', border: `1px solid ${OFFICE_THEME.stuck}`, color: OFFICE_THEME.stuck }}>
                    {probe.isGitRepo ? 'Git 尚无提交' : '非 Git 目录'}
                  </span>
                )}
                {probe && !probe.isDirectory && (
                  <span style={{ fontSize: 11, padding: '1px 6px', border: `1px solid ${OFFICE_THEME.needsDecision}`, color: OFFICE_THEME.needsDecision }}>目录不存在</span>
                )}
              </div>
              {confirmDelIdx === idx ? (
                <span style={{ display: 'flex', gap: 6 }}>
                  <button type="button" className="dsh-px-btn" onClick={() => { onUpdateList(prev => prev.filter((_, i) => i !== idx), true); setConfirmDelIdx(null) }} style={nineSliceButtonStyle(false, false, 'danger')}>确认删除？</button>
                  <button type="button" className="dsh-px-btn" onClick={() => setConfirmDelIdx(null)} style={nineSliceButtonStyle(false)}>取消</button>
                </span>
              ) : (
                <button type="button" className="dsh-px-btn" onClick={() => setConfirmDelIdx(idx)} style={nineSliceButtonStyle(false, false, 'danger')}>删除</button>
              )}
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: '140px 1fr auto auto', gap: 6, alignItems: 'center' }}>
              <input aria-label={`工作区ID-${idx}`} style={inputStyle} value={ws.id} onChange={e => editItem({ id: e.target.value })} placeholder="工作区英文短名" />
              <input aria-label={`仓库路径-${idx}`} style={{ ...inputStyle, fontFamily: PIXEL_MONO_FONT }} value={ws.repository} onChange={e => editItem({ repository: e.target.value })} placeholder="/abs/repo" />
              <button type="button" className="dsh-px-btn" disabled={busy} style={nineSliceButtonStyle(false, busy)} onClick={() => { void pickDirectory(idx) }}>更换目录…</button>
              <button type="button" className="dsh-px-btn" disabled={busy || !ws.repository.trim()} style={nineSliceButtonStyle(false, busy)} onClick={() => { void probePath(ws.repository, idx) }}>检测</button>
            </div>

            {probe && probe.isDirectory && (!probe.isGitRepo || !probe.hasCommits) && probe.canInitGit && (
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, padding: '6px 8px', background: OFFICE_THEME.bgDeep, border: `1px solid ${OFFICE_THEME.stuck}` }}>
                <span style={{ fontSize: 11, color: OFFICE_THEME.parchment }}>工作树派单需要至少一个 Git 提交（仅建立空基线提交，不会上传或提交现有文件）。</span>
                <button type="button" className="dsh-px-btn" disabled={busy} style={nineSliceButtonStyle(false, busy, 'warn')} onClick={() => { void initGit(ws.repository, idx) }}>一键初始化 Git</button>
              </div>
            )}

            {probe?.gitRoot && probe.gitRoot !== probe.path && (
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, padding: '5px 8px', background: OFFICE_THEME.bgDeep, border: `1px solid ${OFFICE_THEME.borderGold}` }}>
                <span style={{ fontSize: 11 }}>所选路径位于仓库子目录，建议绑定仓库根目录：<code style={{ fontFamily: PIXEL_MONO_FONT }}>{probe.gitRoot}</code></span>
                <button type="button" className="dsh-px-btn" style={nineSliceButtonStyle(false)} onClick={() => editItem({ repository: probe.gitRoot! })}>改用仓库根目录</button>
              </div>
            )}

            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11 }}>
                <span>审批策略</span>
                <select aria-label={`审批模式-${idx}`} style={{ ...inputStyle, width: 170 }} value={ws.approvalMode ?? ''} onChange={e => editItem({ approvalMode: (e.target.value || undefined) as ApprovalMode | undefined })}>
                  {APPROVAL_LABELS.map(m => <option key={m.id || 'inherit'} value={m.id}>{m.label}</option>)}
                </select>
              </label>
              <button type="button" className="dsh-px-btn" style={nineSliceButtonStyle(advOpen)} onClick={() => setExpandedAdvanced(p => ({ ...p, [idx]: !advOpen }))}>
                {advOpen ? '收起高级选项 ▾' : '高级选项（分支 / 隔离 / 验证命令）▸'}
              </button>
            </div>

            {advOpen && (
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 180px', gap: 6, paddingTop: 4, borderTop: `1px solid ${OFFICE_THEME.borderWood}` }}>
                <label style={{ fontSize: 11 }}>基础分支
                  <input aria-label={`基础分支-${idx}`} style={inputStyle} value={ws.baseBranch} onChange={e => editItem({ baseBranch: e.target.value })} placeholder="main" />
                </label>
                <label style={{ fontSize: 11 }}>分支前缀
                  <input aria-label={`分支前缀-${idx}`} style={inputStyle} value={ws.branchPrefix} onChange={e => editItem({ branchPrefix: e.target.value })} placeholder="agent/" />
                </label>
                <label style={{ fontSize: 11 }}>隔离等级
                  <select aria-label={`隔离等级-${idx}`} style={inputStyle} value={ws.isolation} onChange={e => editItem({ isolation: e.target.value as IsolationTier })}>
                    {ISOLATIONS.map(t => <option key={t.id} value={t.id}>{t.hint}</option>)}
                  </select>
                </label>
                <label style={{ fontSize: 11 }}>验证命令 (分号分隔)
                  <input aria-label={`验证命令-${idx}`} style={inputStyle} value={(ws.verifyCommands ?? []).join('; ')} onChange={e => editItem({ verifyCommands: e.target.value.split(';').map(s => s.trim()).filter(Boolean) })} placeholder="pnpm test" />
                </label>
                <label style={{ fontSize: 11 }}>CoW 依赖目录 (空格分隔)
                  <input aria-label={`CoW路径-${idx}`} style={inputStyle} value={(ws.cowPaths ?? []).join(' ')} onChange={e => editItem({ cowPaths: e.target.value.split(/[\s,]+/).filter(Boolean) })} placeholder="node_modules" />
                </label>
                <label style={{ fontSize: 11 }}>准备命令 prepare
                  <input aria-label={`准备命令-${idx}`} style={inputStyle} value={ws.prepare ?? ''} onChange={e => editItem({ prepare: e.target.value || undefined })} placeholder="可选环境命令" />
                </label>
              </div>
            )}
          </div>
        )
      })}
    </form>
  )
}
