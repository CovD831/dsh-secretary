/** 桌面单一可折叠左栏（宽屏默认 256px，收起时原位收缩为 52px AppRail；消除双左栏与重复入口）。 */
import {
  Activity, Archive, ArrowDownUp, Bell, Bot, ChevronDown, ChevronRight, FolderGit2,
  History, Laptop, LogOut, Moon, PanelLeftClose, Plus, Search, Settings as SettingsIcon, Smartphone, Sun, Trash2, Users, Zap,
} from 'lucide-react'
import { memo, useEffect, useMemo, useRef, useState } from 'react'
import { usePersistentChoice } from '../../hooks/usePersistentFlag'
import type { ConnState } from '../../lib/sse'
import { isThreadPendingReview } from '../../lib/thread-review-state'
import type { ThreadRecord, WorkspaceDef } from '../../types'
import { AppRail } from '../AppRail'
import type { DockTabId } from '../dock/DiffDock'
import type { GovTabId } from '../governance/GovernanceModal'
import { HarnessIcon } from '../HarnessIcon'
import { dotClass, FILTER_OPTIONS, matchesThreadFilter, SORT_MODES, sortThreadsByPriority, statusPillSpec, type ThreadFilterMode } from './thread-sidebar-model'

interface ThreadSidebarProps {
  readonly collapsed: boolean; readonly activeId: string; readonly appPage?: 'workspace' | 'observability'; readonly settingsOpen?: boolean
  readonly dockOpen: boolean; readonly dockTab: DockTabId; readonly theme: 'light' | 'dark'; readonly advancedMode?: boolean
  readonly conn: ConnState; readonly fleetLabel: string; readonly fleetCount: number; readonly threads: readonly ThreadRecord[]
  readonly reviewedThreads?: Readonly<Record<string, string>>; readonly workspaces: readonly WorkspaceDef[]
  readonly pendingRulingsCount: number; readonly focusBadgeCount: number; readonly attentionTasksCount: number
  readonly activeSwarmsCount: number; readonly activeAgentsCount?: number; readonly secretaryBusy: boolean; readonly creatingThread?: boolean
  readonly onOpenFleet: () => void; readonly onSelect: (id: string) => void; readonly onSelectObservability?: () => void
  readonly onToggleCollapse?: () => void; readonly onOpenFocus: () => void; readonly onOpenNew: (workspaceId?: string) => void
  readonly onOpenCustomNew?: (workspaceId?: string) => void; readonly onOpenRace: () => void; readonly onOpenSwarm: () => void
  readonly onOpenImport: () => void; readonly onOpenGov: (tab: GovTabId) => void; readonly onOpenCmdK: () => void
  readonly onToggleTheme: () => void; readonly onArchive: (id: string) => void; readonly onDelete: (id: string) => void
  readonly onRename?: (id: string, title: string) => void; readonly isLoopback?: boolean
  readonly onOpenMobilePair?: () => void; readonly onMobileLogout?: () => void
}

export const ThreadSidebar = memo(function ThreadSidebar(props: ThreadSidebarProps) {
  const [armedDelete, setArmedDelete] = useState<string | null>(null)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [draftTitle, setDraftTitle] = useState('')
  const [newMenuOpen, setNewMenuOpen] = useState(false)
  const [collapsedWs, setCollapsedWs] = useState<Record<string, boolean>>({})
  const [filterMode, setFilterMode] = useState<ThreadFilterMode>('all')
  const [sortMode, setSortMode] = usePersistentChoice<'recent' | 'workspace'>('dsh.sidebar.sort', SORT_MODES, 'recent')
  const splitRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    if (!newMenuOpen) return
    const onDoc = (e: MouseEvent) => { if (splitRef.current && !splitRef.current.contains(e.target as Node)) setNewMenuOpen(false) }
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setNewMenuOpen(false) }
    document.addEventListener('mousedown', onDoc); document.addEventListener('keydown', onKey)
    return () => { document.removeEventListener('mousedown', onDoc); document.removeEventListener('keydown', onKey) }
  }, [newMenuOpen])

  const appPage = props.appPage ?? 'workspace'
  const sortedThreads = useMemo(() => sortThreadsByPriority(props.threads, props.reviewedThreads), [props.threads, props.reviewedThreads])
  const visibleThreads = useMemo(() => (filterMode === 'all' ? sortedThreads : sortedThreads.filter(th => matchesThreadFilter(th, filterMode, props.reviewedThreads))), [sortedThreads, filterMode, props.reviewedThreads])
  const grouped = useMemo(() => {
    const map = new Map<string, ThreadRecord[]>()
    for (const ws of props.workspaces) map.set(ws.id, [])
    for (const th of visibleThreads) { const k = th.workspaceId ?? '__unassigned__'; const b = map.get(k) ?? []; b.push(th); map.set(k, b) }
    return map
  }, [props.workspaces, visibleThreads])

  const inboxCount = props.focusBadgeCount + props.attentionTasksCount
  const inboxActive = props.dockOpen && props.dockTab === 'focus'
  const activeAgents = props.activeAgentsCount ?? props.threads.filter(t => t.status === 'running' || t.status === 'waiting_approval').length
  const connTone = props.conn === 'open' ? 'is-open' : props.conn === 'connecting' ? 'is-warn' : 'is-err'

  if (props.collapsed) {
    return (
      <aside className="sidebar is-collapsed" aria-label="工作台导航与直连工位">
        <AppRail
          appPage={appPage} settingsOpen={Boolean(props.settingsOpen)} focusDockOpen={inboxActive}
          focusBadgeCount={inboxCount} activeAgentsCount={activeAgents} theme={props.theme}
          onSelectWorkspace={() => props.onSelect('secretary')} onSelectObservability={() => props.onSelectObservability?.()}
          onToggleFocus={props.onOpenFocus} onOpenSettings={() => props.onOpenGov('settings')}
          onToggleTheme={props.onToggleTheme} onExpand={props.onToggleCollapse} onNewThread={() => props.onOpenNew()}
        />
      </aside>
    )
  }

  const renderThreadRow = (th: ThreadRecord) => {
    const isArmed = armedDelete === th.id
    const isUrgent = Boolean(th.lastReport?.needsBoss || th.status === 'error' || th.status === 'waiting_approval')
    const pendingReview = isThreadPendingReview(th, props.reviewedThreads)
    const hasDiff = Boolean(th.diffStat && (th.diffStat.additions > 0 || th.diffStat.deletions > 0))
    const spec = statusPillSpec(th)
    const pill = spec ? <span className={spec.cls} title={spec.title}>{spec.label}</span> : null
    const tip = `${th.title} · ${th.harness}${th.branch ? ` · ${th.branch}` : ''}${pendingReview ? ' · 待验收' : ''}`
    return (
      <div key={th.id} className={`nav-row nav-row-compact${appPage === 'workspace' && props.activeId === th.id ? ' is-active' : ''}`}>
        <div className="nav-row-top">
          {editingId === th.id ? (
            <input
              className="nav-rename-input" autoFocus value={draftTitle} onChange={e => setDraftTitle(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Enter') { e.preventDefault(); const n = draftTitle.trim(); if (n && n !== th.title) props.onRename?.(th.id, n); setEditingId(null) }
                else if (e.key === 'Escape') { e.preventDefault(); setEditingId(null) }
              }}
              onBlur={() => setEditingId(null)}
            />
          ) : (
            <button type="button" className="nav-row-main" title={tip} onClick={() => props.onSelect(th.id)} onDoubleClick={() => { setEditingId(th.id); setDraftTitle(th.title) }}>
              <span className={dotClass(th.status, pendingReview)} /><HarnessIcon harness={th.harness} size={13} /><span className="nav-row-title-text">{th.title}</span>
            </button>
          )}
          {!isArmed && (isUrgent && pill ? <span className="nav-row-diff">{pill}</span> : hasDiff && th.diffStat ? (
            <span className="nav-row-diff topbar-group">
              {pendingReview && <span className="pill pill-brass">待验收</span>}
              <span className="diff-stat-chip mono"><span className="diff-stat-add">+{th.diffStat.additions}</span><span className="diff-stat-del">-{th.diffStat.deletions}</span></span>
            </span>
          ) : pill ? <span className="nav-row-diff">{pill}</span> : null)}
          <span className={`nav-row-actions${isArmed ? ' is-visible' : ''}`}>
            <button type="button" className="btn btn-ghost btn-xs" title="归档" aria-label="归档" onClick={() => props.onArchive(th.id)}><Archive size={12} /></button>
            <button type="button" className={`btn btn-xs ${isArmed ? 'btn-danger' : 'btn-ghost'}`} title={isArmed ? '再次点击确认删除' : '删除线程'} aria-label={isArmed ? '再次点击确认删除' : '删除线程'} onClick={() => { if (isArmed) { setArmedDelete(null); props.onDelete(th.id) } else setArmedDelete(th.id) }} onBlur={() => { if (isArmed) setArmedDelete(null) }}>{isArmed ? '确认?' : <Trash2 size={12} />}</button>
          </span>
        </div>
      </div>
    )
  }

  return (
    <aside className="sidebar" aria-label="工作台导航与直连工位">
      <div className="sidebar-actions">
        <div ref={splitRef} className="menu-wrap split-btn">
          <button type="button" className="btn btn-xs split-btn-main sidebar-new-main" disabled={props.creatingThread} title="一键新建空白会话（首条消息自动命名）" onClick={() => props.onOpenNew()}>{props.creatingThread ? '准备中…' : <><Plus size={13} /> 新建对话</>}</button>
          <button type="button" className="btn btn-xs split-btn-caret sidebar-new-caret" aria-label="更多新建方式" aria-expanded={newMenuOpen} onClick={() => setNewMenuOpen(v => !v)}><ChevronDown size={12} /></button>
          {newMenuOpen && (
            <div className="dropdown-menu">
              {props.onOpenCustomNew && <button type="button" className="dropdown-item" onClick={() => { setNewMenuOpen(false); props.onOpenCustomNew?.() }}><span>自定义新建…</span><Plus size={13} /></button>}
              {props.advancedMode && <>
                <button type="button" className="dropdown-item" onClick={() => { setNewMenuOpen(false); props.onOpenRace() }}><span>多路赛马</span><Zap size={13} /></button>
                <button type="button" className="dropdown-item" onClick={() => { setNewMenuOpen(false); props.onOpenSwarm() }}><span>组建蜂群</span><Users size={13} /></button>
              </>}
              <button type="button" className="dropdown-item" onClick={() => { setNewMenuOpen(false); props.onOpenImport() }}><span>导入历史会话</span><History size={13} /></button>
              {props.isLoopback !== false && props.onOpenMobilePair ? <button type="button" className="dropdown-item" onClick={() => { setNewMenuOpen(false); props.onOpenMobilePair?.() }}><span>手机扫码配对</span><Smartphone size={13} /></button>
                : props.onMobileLogout ? <button type="button" className="dropdown-item" onClick={() => { setNewMenuOpen(false); props.onMobileLogout?.() }}><span>断开此手机</span><LogOut size={13} /></button> : null}
            </div>
          )}
        </div>
        {props.onToggleCollapse && (
          <button type="button" className="btn btn-ghost btn-sm" data-testid="sidebar-collapse-btn" title="收起为图标轨 (⌘B)" aria-label="收起侧栏 (⌘B)" onClick={props.onToggleCollapse}><PanelLeftClose size={15} /></button>
        )}
      </div>

      <div className="sidebar-search-row">
        <button type="button" className="btn btn-xs sidebar-cmdk-btn sidebar-search-btn" onClick={props.onOpenCmdK} title="快速搜索与跳转 (⌘K)">
          <span className="topbar-group"><Search size={12} /> 搜索对话</span><span className="mono muted">⌘K</span>
        </button>
      </div>

      <div className="sidebar-scroll">
        <div className="sidebar-section">
          <button type="button" className={`nav-row${appPage === 'workspace' && props.activeId === 'secretary' ? ' is-active' : ''}`} data-testid="nav-workspace" onClick={() => props.onSelect('secretary')}>
            <div className="nav-row-top">
              <span className="nav-row-title"><span className={`pulse-dot ${props.secretaryBusy ? 'is-running' : 'is-idle'}`} /><Bot size={14} /> 总秘</span>
              {props.pendingRulingsCount > 0 && <span className="pill pill-rust tabular">待裁 {props.pendingRulingsCount}</span>}
            </div>
          </button>
          {props.onSelectObservability && (
            <button type="button" className={`nav-row${appPage === 'observability' ? ' is-active' : ''}`} data-testid="nav-observability" onClick={props.onSelectObservability}>
              <div className="nav-row-top">
                <span className="nav-row-title"><Activity size={14} /> 态势与用量</span>
                {activeAgents > 0 && <span className="pill pill-sage tabular">{activeAgents} 活跃</span>}
              </div>
            </button>
          )}
          <button type="button" className="nav-row" data-testid="nav-focus" aria-pressed={inboxActive} onClick={props.onOpenFocus}>
            <div className="nav-row-top">
              <span className="nav-row-title"><Bell size={14} /> 待处理</span>
              {inboxCount > 0 && <span className="pill pill-rust tabular">{inboxCount}</span>}
            </div>
          </button>
        </div>

        {props.threads.length > 0 && (
          <>
            <div className="sidebar-divider" />
            <div className="sidebar-list-head">
              <span className="sidebar-list-label">工位</span>
              <button type="button" className="btn btn-ghost btn-xs sidebar-sort-btn" onClick={() => setSortMode(m => (m === 'recent' ? 'workspace' : 'recent'))} title={sortMode === 'recent' ? '按最近活跃排序' : '按仓库分组'}>
                <ArrowDownUp size={11} /><span>{sortMode === 'recent' ? '最近' : '按仓库'}</span>
              </button>
            </div>
            {(props.threads.length >= 2 || filterMode !== 'all') && (
              <div className="sidebar-filter-bar" role="group" aria-label="过滤工位">
                {FILTER_OPTIONS.map(f => (
                  <button key={f.id} type="button" className={`sidebar-filter-pill${filterMode === f.id ? ' is-active' : ''}`} aria-pressed={filterMode === f.id} onClick={() => setFilterMode(f.id)}>{f.label}</button>
                ))}
              </div>
            )}

            {sortMode === 'recent' ? (
              <div className="sidebar-section">{visibleThreads.length > 0 ? visibleThreads.map(renderThreadRow) : <div className="sidebar-empty-hint">无匹配工位</div>}</div>
            ) : (
              [...grouped.entries()].map(([wsKey, list]) => {
                if (wsKey === '__unassigned__' && list.length === 0) return null
                const label = wsKey === '__unassigned__' ? '其他目录' : wsKey
                const isWsCollapsed = collapsedWs[wsKey] ?? (list.length === 0)
                return (
                  <div key={wsKey} className="sidebar-section">
                    <div className="sidebar-group-label">
                      <button type="button" className="sidebar-group-toggle" onClick={() => setCollapsedWs(prev => ({ ...prev, [wsKey]: !(prev[wsKey] ?? (list.length === 0)) }))}>
                        {isWsCollapsed ? <ChevronRight size={12} /> : <ChevronDown size={12} />}<FolderGit2 size={12} /><span className="sidebar-group-name">{label}</span><span className="mono">{list.length}</span>
                      </button>
                      {wsKey !== '__unassigned__' && <button type="button" className="btn btn-ghost btn-xs sidebar-group-add" title={`在 ${label} 中新建工位`} onClick={() => props.onOpenNew(wsKey)}><Plus size={12} /></button>}
                    </div>
                    {!isWsCollapsed && list.map(renderThreadRow)}
                  </div>
                )
              })
            )}
          </>
        )}
      </div>

      <footer className="sidebar-footer">
        <button type="button" className="btn btn-ghost btn-xs fleet-pill-btn" onClick={props.onOpenFleet} title={`切换运行主机 (${props.fleetLabel})`} aria-label="切换或配对运行主机">
          <span className={`conn-dot ${connTone}`} /><Laptop size={13} /><span className="fleet-pill-name">{props.fleetLabel}</span>
          {props.fleetCount > 1 && <span className="pill pill-brass tabular">{props.fleetCount}</span>}
        </button>
        <button type="button" className="btn btn-ghost btn-xs" data-testid="sidebar-theme" onClick={props.onToggleTheme} title={props.theme === 'dark' ? '切换浅色外观' : '切换深色外观'} aria-label="切换主题">{props.theme === 'dark' ? <Sun size={13} /> : <Moon size={13} />}</button>
        <button type="button" className="btn btn-ghost btn-xs" data-testid="sidebar-settings" onClick={() => props.onOpenGov('settings')} title="设置 (⌘,)" aria-label="设置"><SettingsIcon size={13} /></button>
      </footer>
    </aside>
  )
})
