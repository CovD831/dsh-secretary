/** 极简 44px 顶栏：默认简洁模式（≤4 控件）、工位三段视图切换、工坊/主题/设置直达。 */
import { ArrowLeft, Bell, BookmarkPlus, Columns2, GitBranch, Monitor, Moon, MoreHorizontal, PanelLeft, Repeat, Settings, Sun, Users, Zap } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { buildTopbarIslandModel, type IslandImSignalLike, type IslandPulseLike } from '../lib/topbar-island'
import type { ResolveRulingFn, RulingItem, TaskRecord, ThreadRecord, WorkflowRunRecord } from '../types'
import type { SecretaryBrainMode } from './composer/types'
import type { DesktopSessionView } from './DesktopSessionStage'
import type { DockTabId } from './dock/DiffDock'
import { ExternalOpenMenu } from './dock/ExternalOpenMenu'
import type { GovTabId } from './governance/GovernanceModal'
import { HarnessIcon } from './HarnessIcon'
import { PlanTopicStrip } from './PlanTopicStrip'
import { TopbarFocusPopover } from './TopbarFocusPopover'

interface TopbarProps {
  readonly activeThread?: ThreadRecord; readonly toast: string; readonly desktopView: DesktopSessionView
  readonly dockOpen: boolean; readonly dockTab: DockTabId; readonly theme: 'light' | 'dark'
  readonly focusBadgeCount: number; readonly advancedMode: boolean; readonly sidebarCollapsed?: boolean; readonly hideRailActions?: boolean
  readonly secretaryMode?: SecretaryBrainMode; readonly planTopic?: string; readonly pendingReviewCount?: number
  readonly rulings?: readonly RulingItem[]; readonly threads?: readonly ThreadRecord[]; readonly tasks?: readonly TaskRecord[]
  readonly workflowRuns?: readonly WorkflowRunRecord[]; readonly livePulseItems?: readonly IslandPulseLike[]
  readonly imSignals?: readonly IslandImSignalLike[]
  readonly onToggleViewport: () => void; readonly onToggleSidebar: () => void
  readonly onChangeDesktopView: (view: DesktopSessionView) => void; readonly onToggleInspector: () => void
  readonly onOpenSwarms: () => void; readonly onOpenRace: () => void; readonly onOpenPersist?: () => void
  readonly onOpenObservability?: () => void; readonly onOpenReviewDiff?: () => void
  readonly onDispatchPlan?: () => void; readonly onExitPlan?: () => void
  readonly onToggleTheme: () => void; readonly onOpenGov: (tab: GovTabId) => void
  readonly onBackToSecretary: () => void; readonly onPrecipitateThread?: () => void
  readonly onResolveRuling?: ResolveRulingFn; readonly onOpenFocusDock?: () => void
  readonly onOpenThread?: (id: string) => void; readonly onOpenTask?: (id: string) => void
  readonly onOpenWorkflows?: () => void; readonly onWorkflowRefresh?: () => void; readonly onFocusRefresh?: () => void
  readonly onToast: (msg: string) => void
}

function formatTokensTelemetry(th: ThreadRecord): string {
  const total = th.tokens?.total ?? 0
  const tokStr = total >= 1000 ? `${(total / 1000).toFixed(1)}k tok` : `${total} tok`
  return typeof th.costTotal === 'number' && th.costTotal > 0 ? `${tokStr} · $${th.costTotal.toFixed(2)}` : tokStr
}

export function Topbar(props: TopbarProps) {
  const [moreOpen, setMoreOpen] = useState(false)
  const [focusOpen, setFocusOpen] = useState(false)
  const moreRef = useRef<HTMLDivElement | null>(null); const focusRef = useRef<HTMLDivElement | null>(null)
  const th = props.activeThread

  const island = useMemo(() => buildTopbarIslandModel({
    rulings: props.rulings ?? [], threads: props.threads ?? [], tasks: props.tasks ?? [],
    workflowRuns: props.workflowRuns, livePulseItems: props.livePulseItems, imSignals: props.imSignals,
    focusBadgeCount: props.focusBadgeCount,
  }), [props.rulings, props.threads, props.tasks, props.workflowRuns, props.livePulseItems, props.imSignals, props.focusBadgeCount])

  useEffect(() => { setMoreOpen(false); setFocusOpen(false) }, [th?.id])
  useEffect(() => { if (props.dockOpen && props.dockTab === 'focus') setFocusOpen(false) }, [props.dockOpen, props.dockTab])
  useEffect(() => { if (island.totalQuickCount === 0) setFocusOpen(false) }, [island.totalQuickCount])

  useEffect(() => {
    if (!moreOpen && !focusOpen) return
    const onDoc = (e: MouseEvent) => {
      const target = e.target as Node
      if (moreOpen && moreRef.current && !moreRef.current.contains(target)) setMoreOpen(false)
      if (focusOpen && focusRef.current && !focusRef.current.contains(target)) setFocusOpen(false)
    }
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); setMoreOpen(false); setFocusOpen(false) } }
    document.addEventListener('mousedown', onDoc); document.addEventListener('keydown', onKey, true)
    return () => { document.removeEventListener('mousedown', onDoc); document.removeEventListener('keydown', onKey, true) }
  }, [moreOpen, focusOpen])

  const shortBranch = th?.branch ? th.branch.replace(/^sec\//, '') : ''
  const hasDiff = Boolean(th?.diffStat && (th.diffStat.additions > 0 || th.diffStat.deletions > 0))
  const showPersistTab = Boolean(th && (th.persistent?.enabled || th.status === 'resting' || props.desktopView === 'persist'))
  const viewportActive = props.dockOpen && props.dockTab === 'screen'
  const focusDockOpen = props.dockOpen && props.dockTab === 'focus'
  const inspectorActive = props.dockOpen && (th ? props.dockTab === 'diff' : props.dockTab === 'focus')
  const canQuickPopover = !focusDockOpen && island.totalQuickCount > 0 && Boolean(props.onResolveRuling)
  const handleBellClick = () => {
    if (canQuickPopover) setFocusOpen(v => !v)
    else { setFocusOpen(false); (th ? props.onOpenFocusDock ?? props.onToggleInspector : props.onToggleInspector)() }
  }
  const bellBadge = props.focusBadgeCount > 0
    ? <span className="pill pill-rust tabular topbar-count">{props.focusBadgeCount}</span>
    : island.stalledCount > 0 ? <span className="pill pill-brass tabular topbar-count" data-testid="topbar-stalled-count">慢 {island.stalledCount}</span> : null
  const focusPopover = focusOpen && props.onResolveRuling ? (
    <TopbarFocusPopover
      rulings={island.rulings} gates={island.gates} attentionRows={island.attentionRows} activeThreadId={th?.id}
      hiddenCount={island.hiddenCount} extraInboxCount={island.extraInboxCount} onResolveRuling={props.onResolveRuling}
      onOpenThread={props.onOpenThread} onOpenTask={props.onOpenTask} onOpenWorkflows={props.onOpenWorkflows}
      onWorkflowRefresh={props.onWorkflowRefresh} onFocusRefresh={props.onFocusRefresh}
      onOpenFocusDock={props.onOpenFocusDock ?? props.onToggleInspector} onClose={() => setFocusOpen(false)} onToast={props.onToast}
    />
  ) : null

  return (
    <header className={`topbar${th ? '' : ' is-calm'}`}>
      <div className="topbar-left">
        {!props.hideRailActions && <button type="button" className="btn btn-ghost btn-sm" onClick={props.onToggleSidebar} title="展开/收起会话列表 (⌘B)" aria-label="展开/收起左栏 (⌘B)"><PanelLeft size={15} /></button>}
        {th && <button type="button" className="btn btn-ghost btn-sm topbar-back-btn" onClick={props.onBackToSecretary} title="返回总秘主入口"><ArrowLeft size={14} /><span>总秘</span></button>}
        {th && <HarnessIcon harness={th.harness} size={13} />}
        {(th || !props.hideRailActions) && <span className="topbar-title" title={th ? th.title : '总秘'}>{th ? th.title : '总秘'}</span>}
        {shortBranch && <span className="pill pill-slate mono topbar-branch" title={th?.branch}><GitBranch size={11} /> {shortBranch}</span>}
        {th && props.toast && <span className="pill pill-brass topbar-toast">{props.toast}</span>}
      </div>

      <div className="topbar-center">
        {th ? (
          <nav className="session-view-tabs" aria-label="工位视图切换">
            <button type="button" className={`session-view-tab${props.desktopView === 'chat' ? ' is-active' : ''}`} onClick={() => props.onChangeDesktopView('chat')}>对话</button>
            <button type="button" className={`session-view-tab${props.desktopView === 'changes' ? ' is-active' : ''}`} onClick={() => props.onChangeDesktopView('changes')}>
              变更
              {hasDiff && th.diffStat && (
                <span className="diff-stat-chip mono"><span className="diff-stat-add">+{th.diffStat.additions}</span><span className="diff-stat-del">-{th.diffStat.deletions}</span></span>
              )}
            </button>
            <button type="button" className={`session-view-tab${props.desktopView === 'files' ? ' is-active' : ''}`} onClick={() => props.onChangeDesktopView('files')}>文件</button>
            {showPersistTab && (
              <button type="button" className={`session-view-tab${props.desktopView === 'persist' ? ' is-active' : ''}`} onClick={() => props.onChangeDesktopView('persist')}>
                持续验收
                {th.status === 'resting' ? <span className="pill pill-slate">休眠</span>
                  : th.persistent?.enabled ? <span className="pill pill-brass mono tabular">∞ {th.persistent.round}/{th.persistent.maxRounds}</span> : null}
              </button>
            )}
          </nav>
        ) : props.toast ? (
          <div className="topbar-sec-center"><span className="pill pill-brass topbar-toast">{props.toast}</span></div>
        ) : props.secretaryMode === 'plan' && props.onDispatchPlan && props.onExitPlan ? (
          <PlanTopicStrip topic={props.planTopic} onDispatchPlan={props.onDispatchPlan} onExitPlan={props.onExitPlan} />
        ) : null}
      </div>

      <div className="topbar-right">
        {!th && (props.pendingReviewCount ?? 0) > 0 && props.onOpenReviewDiff && (
          <button type="button" className="btn btn-ghost btn-xs" data-testid="topbar-review-diff-btn" onClick={props.onOpenReviewDiff}>
            审阅 Diff ({props.pendingReviewCount})
          </button>
        )}
        {!th && props.onOpenObservability && (
          <button type="button" className="btn btn-ghost btn-xs" data-testid="topbar-status-wall-btn" onClick={props.onOpenObservability}>
            状态墙
          </button>
        )}
        {(!props.hideRailActions || props.advancedMode) && (
          <button
            type="button" className={`btn btn-ghost btn-sm${viewportActive ? ' is-active' : ''}`}
            onClick={props.onToggleViewport} aria-pressed={viewportActive}
            title="展开/收起网页速览与远程屏幕" aria-label="展开/收起网页速览与远程屏幕"
          >
            <Monitor size={15} />
          </button>
        )}
        {th && (
          <button
            type="button" className={`btn btn-ghost btn-sm topbar-badge-btn${inspectorActive ? ' is-active' : ''}`}
            onClick={props.onToggleInspector} title="并排切换 Live Diff 面板 (⌘⇧D)" aria-label="并排切换 Diff 面板"
          >
            <Columns2 size={15} />
          </button>
        )}
        {((!th && !props.hideRailActions) || props.focusBadgeCount > 0 || island.totalQuickCount > 0) && (
          <div ref={focusRef} className="menu-wrap">
            <button
              type="button" className={`btn btn-ghost btn-sm topbar-badge-btn${focusDockOpen || focusOpen ? ' is-active' : ''}`}
              data-testid={th ? 'topbar-thread-focus-btn' : undefined} onClick={handleBellClick}
              title={th ? '待你拍板速批' : '切换待你处理与审批'} aria-label={th ? '待你拍板速批' : '切换待办面板'} aria-expanded={focusOpen}
            >
              <Bell size={15} />{bellBadge}
            </button>
            {focusPopover}
          </div>
        )}

        {!props.hideRailActions && !th && props.sidebarCollapsed !== false && (
          <>
            <button type="button" className="btn btn-ghost btn-sm" onClick={props.onToggleTheme} title={props.theme === 'dark' ? '切换日光宣纸浅色' : '切换深夜胡桃暗色'} aria-label="切换主题">
              {props.theme === 'dark' ? <Sun size={15} /> : <Moon size={15} />}
            </button>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => props.onOpenGov('settings')} title="偏好、安全卡与高级工具箱" aria-label="设置与治理">
              <Settings size={15} />
            </button>
          </>
        )}

        {th && <ExternalOpenMenu threadId={th.id} workspaceId={th.workspaceId} onToast={props.onToast} />}

        {th && (
          <div ref={moreRef} className="menu-wrap">
            <button type="button" className={`btn btn-ghost btn-sm${moreOpen ? ' is-active' : ''}`} aria-label="更多操作" aria-expanded={moreOpen} onClick={() => setMoreOpen(v => !v)} title="工位更多操作与用量统计">
              <MoreHorizontal size={15} />
            </button>
            {moreOpen && (
              <div className="dropdown-menu">
                {props.advancedMode && props.onPrecipitateThread && (
                  <button type="button" className="dropdown-item" onClick={() => { setMoreOpen(false); props.onPrecipitateThread?.() }}>
                    <span>沉淀为工作流配方</span><BookmarkPlus size={13} />
                  </button>
                )}
                {props.advancedMode && (
                  <>
                    <button type="button" className="dropdown-item" onClick={() => { setMoreOpen(false); props.onOpenRace() }}><span>发起多路赛马</span><Zap size={13} /></button>
                    <button type="button" className="dropdown-item" onClick={() => { setMoreOpen(false); props.onOpenSwarms() }}><span>查看蜂群看板</span><Users size={13} /></button>
                  </>
                )}
                {props.onOpenPersist && (
                  <button type="button" className="dropdown-item" onClick={() => { setMoreOpen(false); props.onOpenPersist?.() }}><span>配置持续验收</span><Repeat size={13} /></button>
                )}
                <div className="dropdown-divider" />
                <div className="dropdown-meta mono tabular" title="当前工位累计用量">
                  <span>累计用量</span><span>{formatTokensTelemetry(th)}</span>
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </header>
  )
}
