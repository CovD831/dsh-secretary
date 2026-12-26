/** Orca 风格 256px 极简左栏：单行设备与 Split 新建、双行核心收件箱、可折叠工作区线程、单行底部工具坞。 */
import {
  Archive, ArrowDownUp, Bell, BookOpen, Bot, ChevronDown, ChevronRight, FolderGit2,
  History, Laptop, LogOut, Moon, Plus, Search, Settings as SettingsIcon, Smartphone, Sun, Trash2, Users, Zap,
} from 'lucide-react'
import { memo, useEffect, useMemo, useRef, useState } from 'react'
import { usePersistentChoice } from '../../hooks/usePersistentFlag'
import type { ConnState } from '../../lib/sse'
import { isThreadPendingReview } from '../../lib/thread-review-state'
import type { ThreadRecord, WorkspaceDef } from '../../types'
import type { DockTabId } from '../dock/DiffDock'
import type { GovTabId } from '../governance/GovernanceModal'
import { HarnessIcon } from '../HarnessIcon'

interface ThreadSidebarProps {
  readonly collapsed: boolean
  readonly activeId: string
  readonly dockOpen: boolean
  readonly dockTab: DockTabId
  readonly theme: 'light' | 'dark'
  readonly advancedMode?: boolean
  readonly conn: ConnState
  readonly fleetLabel: string
  readonly fleetCount: number
  readonly threads: readonly ThreadRecord[]
  readonly reviewedThreads?: Readonly<Record<string, string>>
  readonly workspaces: readonly WorkspaceDef[]
  readonly pendingRulingsCount: number
  readonly focusBadgeCount: number
  readonly attentionTasksCount: number
  readonly activeSwarmsCount: number
  readonly secretaryBusy: boolean
  readonly creatingThread?: boolean
  readonly onOpenFleet: () => void
  readonly onSelect: (id: string) => void
  readonly onOpenFocus: () => void
  readonly onOpenNew: (workspaceId?: string) => void
  readonly onOpenCustomNew?: (workspaceId?: string) => void
  readonly onOpenRace: () => void
  readonly onOpenSwarm: () => void
  readonly onOpenImport: () => void
  readonly onOpenGov: (tab: GovTabId) => void
  readonly onOpenCmdK: () => void
  readonly onToggleTheme: () => void
  readonly onArchive: (id: string) => void
  readonly onDelete: (id: string) => void
  readonly onRename?: (id: string, title: string) => void
  readonly isLoopback?: boolean
  readonly onOpenMobilePair?: () => void
  readonly onMobileLogout?: () => void
}

const SORT_MODES = ['recent', 'workspace'] as const

function sortThreadsByPriority(threads: readonly ThreadRecord[], reviewedThreads?: Readonly<Record<string, string>>): ThreadRecord[] {
  const rank = (th: ThreadRecord) =>
    th.status === 'waiting_approval' || th.lastReport?.needsBoss || th.status === 'error' ? 0
      : th.status === 'running' ? 1
      : isThreadPendingReview(th, reviewedThreads) ? 2
      : th.status === 'resting' ? 3 : 4
  return [...threads].sort((a, b) => rank(a) - rank(b) || b.updatedAt.localeCompare(a.updatedAt))
}

function dotClass(status: ThreadRecord['status'], pendingReview = false): string {
  if (status === 'running') return 'pulse-dot is-running'
  if (status === 'waiting_approval') return 'pulse-dot is-approval'
  if (status === 'resting') return 'pulse-dot is-resting'
  if (status === 'error') return 'pulse-dot is-error'
  return pendingReview ? 'pulse-dot is-review' : 'pulse-dot is-idle'
}

function renderStatusPill(th: ThreadRecord) {
  if (th.status === 'error') return <span className="pill pill-rust">异常</span>
  if (th.status === 'waiting_approval') return <span className="pill pill-rust">待审批</span>
  if (th.lastReport?.needsBoss) return <span className="pill pill-rust">待拍板</span>
  if (th.status === 'resting') return <span className="pill pill-slate">休眠</span>
  if (th.persistent?.enabled) return <span className="pill pill-brass mono tabular">∞ {th.persistent.round}/{th.persistent.maxRounds}</span>
  if (th.swarm) return <span className="pill pill-brass" title={`蜂群角色: ${th.swarm.role}`}>@{th.swarm.memberName}</span>
  if (th.race) {
    const tone = th.race.outcome === 'winner' ? 'pill-sage' : th.race.outcome === 'discarded' ? 'pill-rust' : 'pill-brass'
    const label = th.race.outcome === 'winner' ? '胜出' : th.race.outcome === 'discarded' ? '已淘汰' : '赛马'
    return <span className={`pill ${tone}`}>{label}</span>
  }
  if ((th.queuedMessages?.length ?? 0) > 0) return <span className="pill pill-slate tabular">排队 {th.queuedMessages!.length}</span>
  return null
}

export const ThreadSidebar = memo(function ThreadSidebar(props: ThreadSidebarProps) {
  const [armedDelete, setArmedDelete] = useState<string | null>(null)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [draftTitle, setDraftTitle] = useState('')
  const [newMenuOpen, setNewMenuOpen] = useState(false)
  const [collapsedWs, setCollapsedWs] = useState<Record<string, boolean>>({})
  const [sortMode, setSortMode] = usePersistentChoice<'recent' | 'workspace'>('dsh.sidebar.sort', SORT_MODES, 'recent')
  const splitRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    if (!newMenuOpen) return
    const onDoc = (e: MouseEvent) => { if (splitRef.current && !splitRef.current.contains(e.target as Node)) setNewMenuOpen(false) }
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setNewMenuOpen(false) }
    document.addEventListener('mousedown', onDoc)
    document.addEventListener('keydown', onKey)
    return () => { document.removeEventListener('mousedown', onDoc); document.removeEventListener('keydown', onKey) }
  }, [newMenuOpen])

  const sortedThreads = useMemo(() => sortThreadsByPriority(props.threads, props.reviewedThreads), [props.threads, props.reviewedThreads])
  const grouped = useMemo(() => {
    const map = new Map<string, ThreadRecord[]>()
    for (const ws of props.workspaces) map.set(ws.id, [])
    for (const th of sortedThreads) {
      const key = th.workspaceId ?? '__unassigned__'
      const bucket = map.get(key) ?? []
      bucket.push(th)
      map.set(key, bucket)
    }
    return map
  }, [props.workspaces, sortedThreads])

  const showTopFleet = props.fleetCount > 1 || props.isLoopback === false
  const inboxCount = props.focusBadgeCount + props.attentionTasksCount
  const inboxActive = props.dockOpen && props.dockTab === 'focus'
  const connTone = props.conn === 'open' ? 'is-open' : props.conn === 'connecting' ? 'is-warn' : 'is-err'

  const renderThreadRow = (th: ThreadRecord) => {
    const isArmed = armedDelete === th.id
    const isUrgent = Boolean(th.lastReport?.needsBoss || th.status === 'error' || th.status === 'waiting_approval')
    const pendingReview = isThreadPendingReview(th, props.reviewedThreads)
    const hasDiff = Boolean(th.diffStat && (th.diffStat.additions > 0 || th.diffStat.deletions > 0))
    const statusPill = isUrgent || !hasDiff ? renderStatusPill(th) : null
    const tip = `${th.title} · ${th.harness}${th.branch ? ` · ${th.branch}` : ''}${pendingReview ? ' · 待验收' : ''}`
    return (
      <div key={th.id} className={`nav-row nav-row-compact${props.activeId === th.id ? ' is-active' : ''}`}>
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
          {!isArmed && (isUrgent && statusPill ? <span className="nav-row-diff">{statusPill}</span> : hasDiff && th.diffStat ? (
            <span className="nav-row-diff topbar-group">
              {pendingReview && <span className="pill pill-brass">待验收</span>}
              <span className="diff-stat-chip mono"><span className="diff-stat-add">+{th.diffStat.additions}</span><span className="diff-stat-del">-{th.diffStat.deletions}</span></span>
            </span>
          ) : statusPill ? <span className="nav-row-diff">{statusPill}</span> : null)}
          <span className={`nav-row-actions${isArmed ? ' is-visible' : ''}`}>
            <button type="button" className="btn btn-ghost btn-xs" title="归档" aria-label="归档" onClick={() => props.onArchive(th.id)}><Archive size={12} /></button>
            <button type="button" className={`btn btn-xs ${isArmed ? 'btn-danger' : 'btn-ghost'}`} title={isArmed ? '再次点击确认删除' : '删除线程'} aria-label={isArmed ? '再次点击确认删除' : '删除线程'} onClick={() => { if (isArmed) { setArmedDelete(null); props.onDelete(th.id) } else setArmedDelete(th.id) }} onBlur={() => { if (isArmed) setArmedDelete(null) }}>{isArmed ? '确认?' : <Trash2 size={12} />}</button>
          </span>
        </div>
      </div>
    )
  }

  return (
    <aside className={`sidebar${props.collapsed ? ' is-collapsed' : ''}`} aria-label="工作台导航与直连工位">
      <div className="sidebar-actions">
        {showTopFleet && (
          <button type="button" className="btn btn-ghost btn-xs fleet-pill-btn" aria-label="切换操控设备" title="切换或添加远程设备" onClick={props.onOpenFleet}>
            <span className={`conn-dot ${connTone}`} /><Laptop size={13} /><span className="fleet-pill-name">{props.fleetLabel}</span>
            {props.fleetCount > 1 && <span className="pill pill-brass tabular">{props.fleetCount}</span>}<ChevronDown size={11} />
          </button>
        )}
        <div ref={splitRef} className="menu-wrap split-btn">
          <button type="button" className="btn btn-xs split-btn-main" disabled={props.creatingThread} title="一键新建空白会话（首条消息自动命名）" onClick={() => props.onOpenNew()}>{props.creatingThread ? '准备中…' : <><Plus size={13} /> 新建</>}</button>
          <button type="button" className="btn btn-xs split-btn-caret" aria-label="更多新建方式" aria-expanded={newMenuOpen} onClick={() => setNewMenuOpen(v => !v)}><ChevronDown size={12} /></button>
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
      </div>

      <div className="sidebar-scroll">
        <div className="sidebar-section">
          <button type="button" className={`nav-row${props.activeId === 'secretary' ? ' is-active' : ''}`} onClick={() => props.onSelect('secretary')}>
            <div className="nav-row-top">
              <span className="nav-row-title"><span className={`pulse-dot ${props.secretaryBusy ? 'is-running' : 'is-idle'}`} /><Bot size={14} /> 总秘</span>
              {props.pendingRulingsCount > 0 && <span className="pill pill-rust tabular">待裁 {props.pendingRulingsCount}</span>}
            </div>
          </button>

          <button type="button" className="nav-row" aria-pressed={inboxActive} onClick={props.onOpenFocus}>
            <div className="nav-row-top">
              <span className="nav-row-title"><Bell size={14} /> 待处理</span>
              {inboxCount > 0 && <span className="pill pill-rust tabular">{inboxCount}</span>}
            </div>
          </button>
        </div>

        <div className="sidebar-divider" />

        <div className="sidebar-list-head">
          <span className="sidebar-list-label">工位</span>
          <button type="button" className="btn btn-ghost btn-xs sidebar-sort-btn" onClick={() => setSortMode(m => (m === 'recent' ? 'workspace' : 'recent'))} title={sortMode === 'recent' ? '当前按最近活跃排序，点击切换按仓库分组' : '当前按仓库分组，点击切换按最近活跃'}>
            <ArrowDownUp size={11} /><span>{sortMode === 'recent' ? '最近' : '按仓库'}</span>
          </button>
        </div>

        {sortMode === 'recent' ? (
          <div className="sidebar-section">{sortedThreads.map(renderThreadRow)}</div>
        ) : (
          [...grouped.entries()].map(([wsKey, list]) => {
            if (wsKey === '__unassigned__' && list.length === 0) return null
            const label = wsKey === '__unassigned__' ? '其他目录' : wsKey
            const isWsCollapsed = collapsedWs[wsKey] ?? (list.length === 0)
            return (
              <div key={wsKey} className="sidebar-section">
                <div className="sidebar-group-label">
                  <button type="button" className="sidebar-group-toggle" onClick={() => setCollapsedWs(prev => ({ ...prev, [wsKey]: !(prev[wsKey] ?? (list.length === 0)) }))}>
                    {isWsCollapsed ? <ChevronRight size={12} /> : <ChevronDown size={12} />}<FolderGit2 size={12} />
                    <span className="sidebar-group-name">{label}</span><span className="mono">{list.length}</span>
                  </button>
                  {wsKey !== '__unassigned__' && <button type="button" className="btn btn-ghost btn-xs sidebar-group-add" title={`在 ${label} 中新建工位`} onClick={() => props.onOpenNew(wsKey)}><Plus size={12} /></button>}
                </div>
                {!isWsCollapsed && list.map(renderThreadRow)}
              </div>
            )
          })
        )}
      </div>

      <footer className="sidebar-footer">
        <button type="button" className="btn btn-ghost btn-xs btn-grow sidebar-cmdk-btn" onClick={props.onOpenCmdK} title="快速搜索与跳转 (⌘K)">
          <span className="topbar-group"><Search size={12} /> 搜索</span><span className="mono muted">⌘K</span>
        </button>
        {!showTopFleet && <button type="button" className="btn btn-ghost btn-xs" onClick={props.onOpenFleet} title={`设备连接 (${props.fleetLabel})`} aria-label="设备连接与配对"><span className={`conn-dot ${connTone}`} /></button>}
        <button type="button" className="btn btn-ghost btn-xs" onClick={() => props.onOpenGov('memory')} title="记忆与规则" aria-label="记忆与规则"><BookOpen size={13} /></button>
        <button type="button" className="btn btn-ghost btn-xs" onClick={() => props.onOpenGov('settings')} title="设置与模型" aria-label="设置"><SettingsIcon size={13} /></button>
        <button type="button" className="btn btn-ghost btn-xs" onClick={props.onToggleTheme} title="切换日间/夜灯主题" aria-label="切换主题">{props.theme === 'dark' ? <Sun size={13} /> : <Moon size={13} />}</button>
      </footer>
    </aside>
  )
})
