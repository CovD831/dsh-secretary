/** 墙角《机要文件柜》：4 正交分段标签页（工作区 / 模型与接口 / 安全与熔断 / 通道与形象），保存即热生效。 */
import { useCallback, useEffect, useState } from 'react'
import type { ApiResponse } from '../app/api.ts'
import type { AvatarPackSummary } from '../app/avatar-pipeline.ts'
import type { DirectoryProbeResult } from '../app/system-dialog.ts'
import type { ApprovalMode } from '../policy.ts'
import { CabinetModelsTab } from './cabinet-models.tsx'
import { CabinetExtensionsTab, CabinetSafetyTab } from './cabinet-safety-ext.tsx'
import { CabinetWorkspacesTab } from './cabinet-workspaces.tsx'
import { DiegeticModal, OFFICE_THEME, officeCall } from './office-api.tsx'
import { DS, segmentedTabBarStyle, segmentedTabStyle, statusBannerStyle } from './ui-skin.tsx'

export type CabinetTab = 'workspaces' | 'models' | 'safety' | 'extensions'
type WorkspaceItem = NonNullable<ApiResponse<'GET settings'>['blocks']['workspaces']['value']>[number]

export function PropCabinet({
  open, initialTab = 'workspaces', onClose, onChanged,
}: {
  open: boolean; initialTab?: CabinetTab; onClose: () => void; onChanged?: () => void
}) {
  const [tab, setTab] = useState<CabinetTab>(initialTab)
  const [settings, setSettings] = useState<ApiResponse<'GET settings'> | null>(null)
  const [models, setModels] = useState<ApiResponse<'GET models'> | null>(null)
  const [providersView, setProvidersView] = useState<ApiResponse<'GET providers'> | null>(null)
  const [paused, setPaused] = useState(false)
  const [avatars, setAvatars] = useState<{ activeId: string; items: AvatarPackSummary[] }>({ activeId: '', items: [] })
  const [wsList, setWsList] = useState<WorkspaceItem[]>([])
  const [probes, setProbes] = useState<Record<string, DirectoryProbeResult>>({})
  const [execDraft, setExecDraft] = useState({ approvalMode: '' as '' | ApprovalMode, maxWorkers: '3', maxTurns: '', maxStallTurns: '', maxTokens: '' })
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  const [wsDirty, setWsDirty] = useState(false)
  const [execDirty, setExecDirty] = useState(false)

  useEffect(() => { if (open) setTab(initialTab) }, [open, initialTab])

  const load = useCallback(async () => {
    try {
      const [st, md, pv, av, proj] = await Promise.all([
        officeCall('GET settings'), officeCall('GET models'), officeCall('GET providers').catch(() => null),
        officeCall('GET avatars'), officeCall('GET projection/state'),
      ])
      setSettings(st); setModels(md); setProvidersView(pv); setAvatars(av); setPaused(proj.avatar.paused)
      setWsList(st.blocks.workspaces.value ?? [])
      setWsDirty(false); setExecDirty(false)
      const ex = st.blocks.executor.value
      setExecDraft({
        approvalMode: ex.approvalMode ?? '', maxWorkers: String(ex.maxWorkers),
        maxTurns: ex.maxTurns !== undefined ? String(ex.maxTurns) : '',
        maxStallTurns: ex.maxStallTurns !== undefined ? String(ex.maxStallTurns) : '',
        maxTokens: ex.maxTokens !== undefined ? String(ex.maxTokens) : '',
      })
    } catch (err) { setNotice(err instanceof Error ? err.message : String(err)) }
  }, [])

  useEffect(() => { if (open) void load() }, [open, load])
  const afterSaved = async () => { await load(); onChanged?.() }
  const togglePause = async () => {
    setBusy(true); setNotice('')
    try {
      const res = await officeCall('POST executor/pause', { body: { paused: !paused } })
      setPaused(res.paused); setNotice(res.paused ? '全局执行器已暂停' : '全局执行器已恢复'); onChanged?.()
    } catch (err) { setNotice(err instanceof Error ? err.message : String(err)) } finally { setBusy(false) }
  }
  const switchTab = (next: CabinetTab) => { setTab(next); setNotice('') }

  return (
    <DiegeticModal open={open} title="机要文件柜" subtitle="本地工作区、BYOK 模型、安全熔断与形象定制" variant="walnut" width={920} onClose={onClose}>
      <div style={{ marginBottom: DS.space.lg }}>
        <div role="tablist" aria-label="机要文件柜分页" style={segmentedTabBarStyle}>
          <button type="button" role="tab" aria-selected={tab === 'workspaces'} className="dsh-tab" style={segmentedTabStyle(tab === 'workspaces')} onClick={() => switchTab('workspaces')}>工作区{wsDirty ? ' ●' : ''}</button>
          <button type="button" role="tab" aria-selected={tab === 'models'} className="dsh-tab" style={segmentedTabStyle(tab === 'models')} onClick={() => switchTab('models')}>
            <span>模型与接口</span>
            {providersView?.needsSetup && <span style={{ color: OFFICE_THEME.stuck, fontWeight: 700 }}>!</span>}
          </button>
          <button type="button" role="tab" aria-selected={tab === 'safety'} className="dsh-tab" style={segmentedTabStyle(tab === 'safety')} onClick={() => switchTab('safety')}>安全与熔断{execDirty ? ' ●' : ''}</button>
          <button type="button" role="tab" aria-selected={tab === 'extensions'} className="dsh-tab" style={segmentedTabStyle(tab === 'extensions')} onClick={() => switchTab('extensions')}>通道与形象</button>
        </div>
      </div>
      {notice && <p style={{ ...statusBannerStyle('info'), margin: '0 0 14px' }}>{notice}</p>}

      {tab === 'workspaces' && (
        <CabinetWorkspacesTab settings={settings} wsList={wsList} probes={probes} wsDirty={wsDirty} busy={busy}
          onUpdateList={(fn, dirty) => { setWsList(fn); if (dirty !== undefined) setWsDirty(dirty) }}
          onRecordProbe={(path, probe) => setProbes(p => ({ ...p, [path]: probe }))}
          onBusy={setBusy} onNotice={setNotice} onSaved={afterSaved} />
      )}
      {tab === 'models' && (
        <CabinetModelsTab settings={settings} models={models} providersView={providersView} busy={busy}
          onBusy={setBusy} onNotice={setNotice} onSaved={afterSaved} />
      )}
      {tab === 'safety' && (
        <CabinetSafetyTab settings={settings} paused={paused} execDraft={execDraft} execDirty={execDirty} busy={busy}
          onEditExec={patch => { setExecDirty(true); setExecDraft(d => ({ ...d, ...patch })) }}
          onTogglePause={togglePause} onBusy={setBusy} onNotice={setNotice} onSaved={afterSaved} />
      )}
      {tab === 'extensions' && (
        <CabinetExtensionsTab settings={settings} avatars={avatars} busy={busy}
          onBusy={setBusy} onNotice={setNotice} onSaved={afterSaved} />
      )}
    </DiegeticModal>
  )
}
