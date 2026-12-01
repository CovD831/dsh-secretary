/** 《机要文件柜 · 工作区标签页》：访达文件夹选择、保存时自动安全初始化 Git、子仓库自动发现与一键导入。 */
import { type CSSProperties, type FormEvent, useState } from 'react'
import type { ApiResponse } from '../app/api.ts'
import type { DirectoryProbeResult, NestedGitRepoInfo } from '../app/system-dialog.ts'
import type { IsolationTier } from '../judgement/types.ts'
import type { ApprovalMode } from '../policy.ts'
import { OFFICE_THEME, officeCall } from './office-api.tsx'
import {
  DIEGETIC_DARK_INPUT, DIEGETIC_WALNUT_CARD, DS, FIELD_LABEL_STYLE, PIXEL_MONO_FONT,
  SECTION_TITLE_STYLE, chipButtonStyle, nineSliceButtonStyle, statusBannerStyle,
} from './ui-skin.tsx'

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

const boxStyle: CSSProperties = { ...DIEGETIC_WALNUT_CARD }
const inputStyle: CSSProperties = DIEGETIC_DARK_INPUT
const badgeStyle = (color: string): CSSProperties => ({
  fontSize: DS.font.caption, padding: '2px 8px', borderRadius: DS.radius.sm, border: `1px solid ${color}`, color, backgroundColor: OFFICE_THEME.bgDeep,
})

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
  const [dirtyPathIndices, setDirtyPathIndices] = useState<Record<number, boolean>>({})

  const recordProbeAll = (probe: DirectoryProbeResult) => {
    onRecordProbe(probe.path, probe)
    if (probe.gitRoot && probe.gitRoot !== probe.path) onRecordProbe(probe.gitRoot, probe)
  }

  const applyProbe = (idx: number | null, probe: DirectoryProbeResult) => {
    recordProbeAll(probe)
    const nextItem: WorkspaceItem = {
      id: probe.suggestedId, repository: probe.gitRoot || probe.path, baseBranch: probe.baseBranch || 'main',
      branchPrefix: 'agent/', isolation: 'I2',
      ...(probe.suggestedVerifyCommands.length ? { verifyCommands: [...probe.suggestedVerifyCommands] } : {}),
      ...(probe.suggestedCowPaths.length ? { cowPaths: [...probe.suggestedCowPaths] } : {}),
    }
    if (idx === null) {
      onUpdateList(prev => [...prev, nextItem], true)
      if (probe.isGitRepo && probe.hasCommits) {
        onNotice(`已选中目录并自动识别分支 ${probe.baseBranch}，请点「保存工作区档案」生效`)
      } else if (probe.canInitGit) {
        onNotice('已选中目录，点「保存工作区档案」时将自动初始化本地 Git 仓库')
      } else if (probe.nestedGitRepos?.length) {
        onNotice(`当前文件夹本身不是 Git 仓库，但发现了 ${probe.nestedGitRepos.length} 个子项目，可在卡片内点选或一键全部导入`)
      } else {
        onNotice(probe.initBlockReason || '所选目录不允许自动初始化 Git，请另选具体项目子目录')
      }
    } else {
      setDirtyPathIndices(d => ({ ...d, [idx]: false }))
      onUpdateList(prev => prev.map((x, i) => i === idx ? {
        ...x, id: probe.isGitRepo ? (probe.suggestedId || x.id) : x.id,
        repository: probe.gitRoot || probe.path, baseBranch: probe.baseBranch || x.baseBranch,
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
    } catch (err) { onNotice(err instanceof Error ? err.message : String(err)) } finally { onBusy(false) }
  }

  const probePath = async (path: string, idx: number) => {
    if (!path.trim() || busy) return
    onBusy(true); onNotice('')
    try { applyProbe(idx, await officeCall('POST system/probe-directory', { body: { path: path.trim() } })) }
    catch (err) { onNotice(err instanceof Error ? err.message : String(err)) } finally { onBusy(false) }
  }

  const importNestedRepos = async (idx: number, repos: readonly NestedGitRepoInfo[]) => {
    if (busy || repos.length === 0) return
    onBusy(true); onNotice('')
    try {
      const existingRepos = new Set(wsList.filter((_, i) => i !== idx).map(w => w.repository.trim()).filter(Boolean))
      const usedIds = new Set(wsList.filter((_, i) => i !== idx).map(w => w.id.toLowerCase()).filter(Boolean))
      const uniqueId = (base: string) => {
        const clean = base.toLowerCase() || 'ws'
        if (!usedIds.has(clean)) { usedIds.add(clean); return clean }
        for (let k = 2; k < 1000; k++) {
          const cand = `${clean}-${k}`
          if (!usedIds.has(cand)) { usedIds.add(cand); return cand }
        }
        return `${clean}-${Date.now()}`
      }
      const imported: WorkspaceItem[] = []
      for (const repo of repos) {
        const probed = await officeCall('POST system/probe-directory', { body: { path: repo.path } })
        recordProbeAll(probed)
        const repoPath = probed.gitRoot || probed.path
        if (existingRepos.has(repoPath)) continue
        existingRepos.add(repoPath)
        imported.push({
          id: uniqueId(probed.suggestedId), repository: repoPath, baseBranch: probed.baseBranch || 'main',
          branchPrefix: 'agent/', isolation: 'I2',
          ...(probed.suggestedVerifyCommands.length ? { verifyCommands: [...probed.suggestedVerifyCommands] } : {}),
          ...(probed.suggestedCowPaths.length ? { cowPaths: [...probed.suggestedCowPaths] } : {}),
        })
      }
      onUpdateList(prev => [...prev.slice(0, idx), ...imported, ...prev.slice(idx + 1)], true)
      setDirtyPathIndices({})
      onNotice(imported.length > 0 ? `已展开导入 ${imported.length} 个子项目工作区，请点「保存工作区档案」生效` : '发现的子项目均已在工作区列表中')
    } catch (err) { onNotice(err instanceof Error ? err.message : String(err)) } finally { onBusy(false) }
  }

  const saveWorkspaces = async (e: FormEvent) => {
    e.preventDefault(); if (!settings || busy) return
    onBusy(true); onNotice('')
    try {
      const prepared: WorkspaceItem[] = []
      let autoInitializedCount = 0
      for (let i = 0; i < wsList.length; i++) {
        let item = wsList[i]!
        const repoPath = item.repository.trim()
        let probe = repoPath ? probes[repoPath] : undefined
        if (!probe && repoPath && dirtyPathIndices[i]) {
          probe = await officeCall('POST system/probe-directory', { body: { path: repoPath } })
          recordProbeAll(probe)
        }
        if (probe) {
          if (!probe.isDirectory) throw new Error(`工作区 ${item.id || `#${i + 1}`} 目录无效：${probe.initBlockReason || '目录不存在'}`)
          if (!probe.isGitRepo || !probe.hasCommits) {
            if (!probe.canInitGit) throw new Error(`工作区 ${item.id || `#${i + 1}`} 无法使用：${probe.initBlockReason || '不允许初始化 Git'}`)
            probe = await officeCall('POST system/init-git-repo', { body: { path: probe.path } })
            recordProbeAll(probe)
            item = { ...item, repository: probe.gitRoot || probe.path, baseBranch: probe.baseBranch || item.baseBranch }
            autoInitializedCount++
          }
        }
        prepared.push(item)
      }
      onUpdateList(() => prepared, false)
      setDirtyPathIndices({})
      await officeCall('PUT settings/:block', { block: 'workspaces', body: { value: prepared, revision: settings.blocks.workspaces.revision } })
      setConfirmDelIdx(null)
      onNotice(autoInitializedCount > 0 ? `已自动初始化 ${autoInitializedCount} 个工作区的 Git 仓库并保存生效` : '工作区档案已保存并即时生效')
      await onSaved()
    } catch (err) { onNotice(err instanceof Error ? err.message : String(err)) } finally { onBusy(false) }
  }

  return (
    <form onSubmit={e => { void saveWorkspaces(e) }} style={{ display: 'grid', gap: DS.space.lg }}>
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 10 }}>
        <button type="button" className="dsh-px-btn" disabled={busy} style={nineSliceButtonStyle(false, busy, 'gold')} onClick={() => { void pickDirectory(null) }}>选择文件夹并新增…</button>
        <button type="button" className="dsh-px-btn dsh-px-ghost" disabled={busy} style={nineSliceButtonStyle(false, busy, 'ghost')} onClick={() => {
          setConfirmDelIdx(null); setDirtyPathIndices(d => ({ ...d, [wsList.length]: true }))
          onUpdateList(prev => [...prev, { id: `ws-${prev.length + 1}`, repository: settings?.environment.root ?? '', baseBranch: 'main', branchPrefix: 'agent/', isolation: 'I2' }], true)
        }}>手动填路径</button>
        <button type="submit" className="dsh-px-btn" disabled={busy} style={{ ...nineSliceButtonStyle(false, busy, wsDirty ? 'approve' : 'wood'), marginLeft: 'auto' }}>
          {wsDirty ? '保存工作区档案 ● 未保存' : '保存工作区档案'}
        </button>
      </div>

      {wsList.length === 0 && (
        <div style={{ ...boxStyle, fontSize: DS.font.body, color: OFFICE_THEME.parchmentSoft }}>
          暂未绑定外部项目目录（目前仅默认总台）。点上方「选择文件夹并新增…」即可从访达/系统窗口挑目录，保存时会自动为新目录完成安全初始化。
        </div>
      )}

      {wsList.map((ws, idx) => {
        const probe = ws.repository ? probes[ws.repository] : undefined
        const advOpen = Boolean(expandedAdvanced[idx])
        const editItem = (patch: Partial<WorkspaceItem>) => {
          if (patch.repository !== undefined) setDirtyPathIndices(d => ({ ...d, [idx]: true }))
          onUpdateList(p => p.map((x, i) => i === idx ? { ...x, ...patch } : x), true)
        }
        const nested = probe?.nestedGitRepos ?? []
        return (
          <div key={idx} style={{ ...boxStyle, display: 'grid', gap: DS.space.md }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <strong style={SECTION_TITLE_STYLE}>#{idx + 1} {ws.id || '未命名'}</strong>
                {probe?.isDirectory && probe.isGitRepo && probe.hasCommits && <span style={badgeStyle(OFFICE_THEME.done)}>Git 就绪 · {probe.baseBranch}</span>}
                {probe?.isDirectory && (!probe.isGitRepo || !probe.hasCommits) && probe.canInitGit && <span style={badgeStyle(OFFICE_THEME.borderGold)}>保存时自动初始化 Git</span>}
                {probe?.isDirectory && (!probe.isGitRepo || !probe.hasCommits) && !probe.canInitGit && (
                  nested.length > 0 ? <span style={badgeStyle(OFFICE_THEME.borderGold)}>检测到 {nested.length} 个子项目</span> : <span style={badgeStyle(OFFICE_THEME.needsDecision)}>不可初始化</span>
                )}
                {probe && !probe.isDirectory && <span style={badgeStyle(OFFICE_THEME.needsDecision)}>目录不存在</span>}
              </div>
              {confirmDelIdx === idx ? (
                <span style={{ display: 'flex', gap: 6 }}>
                  <button type="button" className="dsh-px-btn" onClick={() => { onUpdateList(prev => prev.filter((_, i) => i !== idx), true); setConfirmDelIdx(null) }} style={nineSliceButtonStyle(false, false, 'danger', 'sm')}>确认删除？</button>
                  <button type="button" className="dsh-px-btn dsh-px-ghost" onClick={() => setConfirmDelIdx(null)} style={nineSliceButtonStyle(false, false, 'ghost', 'sm')}>取消</button>
                </span>
              ) : (
                <button type="button" className="dsh-px-btn" onClick={() => setConfirmDelIdx(idx)} style={nineSliceButtonStyle(false, false, 'danger', 'sm')}>删除</button>
              )}
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: '150px 1fr auto auto', gap: 8, alignItems: 'center' }}>
              <input aria-label={`工作区ID-${idx}`} className="dsh-px-input" style={inputStyle} value={ws.id} onChange={e => editItem({ id: e.target.value })} placeholder="工作区英文短名" />
              <input aria-label={`仓库路径-${idx}`} className="dsh-px-input" style={{ ...inputStyle, fontFamily: PIXEL_MONO_FONT, fontSize: DS.font.mono }} value={ws.repository} onChange={e => editItem({ repository: e.target.value })} placeholder="/abs/repo" />
              <button type="button" className="dsh-px-btn" disabled={busy} style={nineSliceButtonStyle(false, busy, 'wood')} onClick={() => { void pickDirectory(idx) }}>更换目录…</button>
              <button type="button" className="dsh-px-btn" disabled={busy || !ws.repository.trim()} style={nineSliceButtonStyle(false, busy || !ws.repository.trim(), 'wood')} onClick={() => { void probePath(ws.repository, idx) }}>检测</button>
            </div>

            {probe?.isDirectory && (!probe.isGitRepo || !probe.hasCommits) && !probe.canInitGit && (
              nested.length > 0 ? (
                <div style={{ ...statusBannerStyle('info'), display: 'grid', gap: 10 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                    <span style={{ color: OFFICE_THEME.inkCream }}>当前文件夹本身不是 Git 仓库，但在其下检测到 {nested.length} 个 Git 项目；点选单个直接替换，或一键全部导入为独立房间：</span>
                    <button type="button" className="dsh-px-btn" disabled={busy} style={nineSliceButtonStyle(false, busy, 'gold', 'sm')} onClick={() => { void importNestedRepos(idx, nested) }}>
                      一键全部导入 ({nested.length} 个房间)
                    </button>
                  </div>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                    {nested.map(repo => (
                      <button key={repo.path} type="button" className="dsh-chip" disabled={busy} style={chipButtonStyle(false, busy)} onClick={() => { void probePath(repo.path, idx) }}>{repo.name}</button>
                    ))}
                  </div>
                </div>
              ) : <div style={statusBannerStyle('error')}>{probe.initBlockReason || '该目录不允许自动初始化 Git 仓库'}</div>
            )}

            {probe?.isDirectory && (!probe.isGitRepo || !probe.hasCommits) && probe.canInitGit && !probe.isEmpty && (
              <div style={statusBannerStyle('info')}>保存时将自动建空基线（不提交现有文件）；工蜂工作树不包含未提交的旧文件</div>
            )}

            {probe?.gitRoot && probe.gitRoot !== probe.path && (
              <div style={{ ...statusBannerStyle('info'), display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
                <span>所选路径位于仓库子目录，建议绑定仓库根目录：<code style={{ fontFamily: PIXEL_MONO_FONT, fontSize: DS.font.mono }}>{probe.gitRoot}</code></span>
                <button type="button" className="dsh-px-btn" style={nineSliceButtonStyle(false, false, 'wood', 'sm')} onClick={() => editItem({ repository: probe.gitRoot! })}>改用仓库根目录</button>
              </div>
            )}

            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
              <label style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: DS.font.caption, color: OFFICE_THEME.parchmentSoft }}>
                <span>审批策略</span>
                <select aria-label={`审批模式-${idx}`} className="dsh-px-input" style={{ ...inputStyle, width: 185 }} value={ws.approvalMode ?? ''} onChange={e => editItem({ approvalMode: (e.target.value || undefined) as ApprovalMode | undefined })}>
                  {APPROVAL_LABELS.map(m => <option key={m.id || 'inherit'} value={m.id}>{m.label}</option>)}
                </select>
              </label>
              <button type="button" className="dsh-px-btn dsh-px-ghost" style={nineSliceButtonStyle(advOpen, false, advOpen ? 'active' : 'ghost', 'sm')} onClick={() => setExpandedAdvanced(p => ({ ...p, [idx]: !advOpen }))}>
                {advOpen ? '收起高级选项 ▾' : '高级选项（分支 / 隔离 / 验证命令）▸'}
              </button>
            </div>

            {advOpen && (
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 200px', gap: 12, paddingTop: 12, borderTop: `1px solid ${OFFICE_THEME.borderWood}` }}>
                <label style={FIELD_LABEL_STYLE}>基础分支<input aria-label={`基础分支-${idx}`} className="dsh-px-input" style={inputStyle} value={ws.baseBranch} onChange={e => editItem({ baseBranch: e.target.value })} placeholder="main" /></label>
                <label style={FIELD_LABEL_STYLE}>分支前缀<input aria-label={`分支前缀-${idx}`} className="dsh-px-input" style={inputStyle} value={ws.branchPrefix} onChange={e => editItem({ branchPrefix: e.target.value })} placeholder="agent/" /></label>
                <label style={FIELD_LABEL_STYLE}>隔离等级<select aria-label={`隔离等级-${idx}`} className="dsh-px-input" style={inputStyle} value={ws.isolation} onChange={e => editItem({ isolation: e.target.value as IsolationTier })}>{ISOLATIONS.map(t => <option key={t.id} value={t.id}>{t.hint}</option>)}</select></label>
                <label style={FIELD_LABEL_STYLE}>验证命令 (分号分隔)<input aria-label={`验证命令-${idx}`} className="dsh-px-input" style={inputStyle} value={(ws.verifyCommands ?? []).join('; ')} onChange={e => editItem({ verifyCommands: e.target.value.split(';').map(s => s.trim()).filter(Boolean) })} placeholder="pnpm test" /></label>
                <label style={FIELD_LABEL_STYLE}>CoW 依赖目录 (空格分隔)<input aria-label={`CoW路径-${idx}`} className="dsh-px-input" style={inputStyle} value={(ws.cowPaths ?? []).join(' ')} onChange={e => editItem({ cowPaths: e.target.value.split(/[\s,]+/).filter(Boolean) })} placeholder="node_modules" /></label>
                <label style={FIELD_LABEL_STYLE}>准备命令 prepare<input aria-label={`准备命令-${idx}`} className="dsh-px-input" style={inputStyle} value={ws.prepare ?? ''} onChange={e => editItem({ prepare: e.target.value || undefined })} placeholder="可选环境命令" /></label>
              </div>
            )}
          </div>
        )
      })}
    </form>
  )
}
