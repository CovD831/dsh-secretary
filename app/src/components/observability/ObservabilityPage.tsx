/** 全屏「态势与自动化」页：4 活页签（状态墙 / 蜂群看板 / 素材与交付 / 用量与预算）+ 右上「状态墙 | 列表」。 */
import { ArrowLeft } from 'lucide-react'
import { useMemo } from 'react'
import { usePersistentChoice } from '../../hooks/usePersistentFlag'
import { usePhase4LiveState } from '../../hooks/usePhase4LiveState'
import type {
  AppSettings, ApprovalGrantScope, ConnectorPromptMeta, HarnessProbe, ProviderSummary, RulingItem,
  SwarmPostView, SwarmSummaryView, TaskRecord, ThreadRecord, WatchItem,
} from '../../types'
import type { DesktopSessionView } from '../DesktopSessionStage'
import { SwarmBoardPanel } from '../dock/SwarmBoardPanel'
import type { GovTabId } from '../governance/GovernanceModal'
import { SegmentedControl, type SegmentedOption } from '../governance/SegmentedControl'
import { ArtifactsDeliveryTab } from './ArtifactsDeliveryTab'
import { projectToStatusWall } from './status-wall-model'
import { StatusWallBoard } from './StatusWallBoard'
import { StatusWallList } from './StatusWallList'
import { UsageBudgetTab } from './UsageBudgetTab'
import '../../styles/observability.css'

const OBS_TABS = ['wall', 'swarms', 'artifacts', 'usage'] as const
type ObsTab = (typeof OBS_TABS)[number]
const OBS_VIEW_MODES = ['wall', 'list'] as const
type ObsViewMode = (typeof OBS_VIEW_MODES)[number]
const OBS_MODE_OPTIONS: readonly SegmentedOption<ObsViewMode>[] = [
  { value: 'wall', label: '状态墙' },
  { value: 'list', label: '列表' },
]

export interface ObservabilityPageProps {
  readonly theme: 'light' | 'dark'
  readonly threads: readonly ThreadRecord[]
  readonly reviewedThreads?: Readonly<Record<string, string>>
  readonly tasks: readonly TaskRecord[]
  readonly rulings: readonly RulingItem[]
  readonly watches?: readonly WatchItem[]
  readonly swarms?: readonly SwarmSummaryView[]
  readonly recentSwarmPosts?: readonly SwarmPostView[]
  readonly selectedSwarmId?: string | null
  readonly harnesses?: readonly HarnessProbe[]
  readonly providers?: readonly ProviderSummary[]
  readonly settings?: AppSettings
  readonly secBusy: boolean
  readonly focusBadgeCount: number
  readonly dreamerRunning?: boolean
  readonly onSelectSwarm?: (id: string) => void
  readonly onSwarmUpdated?: (swarm: SwarmSummaryView) => void
  readonly onOpenNewSwarm?: () => void
  readonly onInsertFileRef?: (path: string) => void
  readonly onConnectPrompt?: (meta: ConnectorPromptMeta) => void
  readonly onOpenThread: (id: string, view?: DesktopSessionView) => void
  readonly onOpenTask?: (taskId?: string) => void
  readonly onOpenFocus: () => void
  readonly onResolveRuling?: (id: string, decision: 'approve' | 'reject', falseBlock?: boolean, grantScope?: ApprovalGrantScope, selectedOptionId?: string) => Promise<void>
  readonly onThreadUpdated?: () => void
  readonly onBackToWorkspace: () => void
  readonly onOpenSettings: (tab: GovTabId) => void
  readonly onToast?: (msg: string) => void
}

export function ObservabilityPage(props: ObservabilityPageProps) {
  const [activeTab, setActiveTab] = usePersistentChoice<ObsTab>('dsh.obs.tab', OBS_TABS, 'wall')
  const [viewMode, setViewMode] = usePersistentChoice<ObsViewMode>('dsh.obs.view', OBS_VIEW_MODES, 'wall')
  const phase4 = usePhase4LiveState(true)

  const projection = useMemo(
    () => projectToStatusWall({
      threads: props.threads,
      reviewedThreads: props.reviewedThreads ?? {},
      tasks: props.tasks,
      rulings: props.rulings,
      watches: props.watches,
      mediaJobs: phase4.mediaJobs,
      museTasks: phase4.museTasks,
      secBusy: props.secBusy,
      nowMs: Date.now(),
    }),
    [props.threads, props.reviewedThreads, props.tasks, props.rulings, props.watches, phase4.mediaJobs, phase4.museTasks, props.secBusy],
  )
  const raceThreads = useMemo(() => props.threads.filter(t => Boolean(t.race)), [props.threads])
  const swarms = props.swarms ?? []
  const activeSwarmCount = swarms.filter(s => s.status === 'active').length

  return (
    <div className="obs-page" data-testid="observability-page">
      <div className="obs-inner">
        <header className="obs-head">
          <div className="obs-head-left">
            <button type="button" className="btn btn-ghost btn-sm" data-testid="obs-back-btn" onClick={props.onBackToWorkspace}>
              <ArrowLeft size={14} /><span>返回总秘</span>
            </button>
            <h1 className="obs-title">态势与自动化</h1>
            <span className={`pill tabular${projection.activeCount > 0 ? ' pill-sage' : ''}`}>
              {projection.activeCount > 0 ? `${projection.activeCount} 项运行中` : '安静待命'}
            </span>
            {props.focusBadgeCount > 0 && (
              <button type="button" className="pill pill-rust tabular" data-testid="obs-focus-pill" onClick={props.onOpenFocus}>
                {props.focusBadgeCount} 项待处理
              </button>
            )}
          </div>
          {activeTab === 'wall' && (
            <SegmentedControl
              size="sm" testId="obs-mode-seg" ariaLabel="状态墙视图模式"
              options={OBS_MODE_OPTIONS} value={viewMode} onChange={setViewMode}
            />
          )}
        </header>

        <nav className="obs-tabs" role="tablist" aria-label="态势与自动化页签">
          <button type="button" role="tab" aria-selected={activeTab === 'wall'} data-testid="obs-tab-wall" className={`obs-tab-btn${activeTab === 'wall' ? ' is-active' : ''}`} onClick={() => setActiveTab('wall')}>
            状态墙 {projection.attentionCount > 0 ? `(${projection.attentionCount})` : ''}
          </button>
          <button type="button" role="tab" aria-selected={activeTab === 'swarms'} data-testid="obs-tab-swarms" className={`obs-tab-btn${activeTab === 'swarms' ? ' is-active' : ''}`} onClick={() => setActiveTab('swarms')}>
            蜂群看板 {activeSwarmCount > 0 ? `(${activeSwarmCount})` : ''}
          </button>
          <button type="button" role="tab" aria-selected={activeTab === 'artifacts'} data-testid="obs-tab-artifacts" className={`obs-tab-btn${activeTab === 'artifacts' ? ' is-active' : ''}`} onClick={() => setActiveTab('artifacts')}>
            素材与交付
          </button>
          <button type="button" role="tab" aria-selected={activeTab === 'usage'} data-testid="obs-tab-usage" className={`obs-tab-btn${activeTab === 'usage' ? ' is-active' : ''}`} onClick={() => setActiveTab('usage')}>
            用量与预算
          </button>
        </nav>

        {activeTab === 'wall' && (
          <section className="obs-section" data-testid="obs-live-section">
            {viewMode === 'wall' ? (
              <>
                <StatusWallBoard
                  columns={projection.columns}
                  onOpenThread={props.onOpenThread}
                  onOpenTask={props.onOpenTask}
                  onOpenFocus={props.onOpenFocus}
                  onOpenSettings={props.onOpenSettings}
                  onConnectPrompt={props.onConnectPrompt}
                  onResolveRuling={props.onResolveRuling}
                  onThreadUpdated={props.onThreadUpdated}
                  onToast={props.onToast}
                />
                {projection.feed.length === 0 && props.threads.length === 0 && (
                  <div className="obs-card obs-empty">
                    <span>当前无活跃后台工位，派发任务或发起对话后将在此实时呈现。</span>
                    <button type="button" className="btn btn-primary btn-sm obs-empty-cta" data-testid="obs-empty-cta" onClick={props.onBackToWorkspace}>
                      前往工作台发起任务
                    </button>
                  </div>
                )}
              </>
            ) : projection.feed.length === 0 ? (
              <div className="obs-card obs-empty">
                <span>当前无活跃后台工位，派发任务或发起对话后将在此实时呈现。</span>
                {props.threads.length === 0 && (
                  <button type="button" className="btn btn-primary btn-sm obs-empty-cta" data-testid="obs-empty-cta" onClick={props.onBackToWorkspace}>
                    前往工作台发起任务
                  </button>
                )}
              </div>
            ) : (
              <div className="obs-card">
                <StatusWallList
                  items={projection.feed.slice(0, 30)}
                  onOpenThread={props.onOpenThread}
                  onOpenTask={props.onOpenTask}
                  onOpenFocus={props.onOpenFocus}
                  onResolveRuling={props.onResolveRuling}
                  onThreadUpdated={props.onThreadUpdated}
                  onToast={props.onToast}
                />
              </div>
            )}
          </section>
        )}

        {activeTab === 'swarms' && (
          <section className="obs-section" data-testid="obs-swarms-tab">
            {raceThreads.length > 0 && (
              <div className="obs-card">
                <div className="obs-section-head">
                  <strong className="obs-section-title">并入蜂群的多路赛马 ({raceThreads.length})</strong>
                  <span className="obs-section-note">点击即可进入对应工位或审阅 Diff 择优合入</span>
                </div>
                <div className="wall-list-rows">
                  {raceThreads.map(rt => (
                    <button key={rt.id} type="button" className="wall-list-row" onClick={() => props.onOpenThread(rt.id, 'changes')}>
                      <span className="pill pill-brass">{rt.race?.label || '赛马'}</span>
                      <span className="wall-list-title">{rt.title}</span>
                      <span className="pill">{rt.race?.outcome ?? rt.status}</span>
                    </button>
                  ))}
                </div>
              </div>
            )}
            <div className="obs-card">
              <SwarmBoardPanel
                swarms={swarms}
                recentPosts={props.recentSwarmPosts ?? []}
                selectedSwarmId={props.selectedSwarmId ?? null}
                threads={props.threads}
                harnesses={props.harnesses ?? []}
                providers={props.providers ?? []}
                onSelectSwarm={id => props.onSelectSwarm?.(id)}
                onSwarmUpdated={sw => props.onSwarmUpdated?.(sw)}
                onOpenThread={props.onOpenThread}
                onThreadUpdated={props.onThreadUpdated}
                onOpenNewSwarm={props.onOpenNewSwarm}
                onToast={msg => props.onToast?.(msg)}
              />
            </div>
          </section>
        )}

        {activeTab === 'artifacts' && (
          <ArtifactsDeliveryTab
            threads={props.threads}
            tasks={props.tasks}
            mediaItems={phase4.mediaItems}
            mediaJobs={phase4.mediaJobs}
            mediaLoading={phase4.mediaLoading}
            onRefreshMedia={phase4.refresh}
            onOpenThread={props.onOpenThread}
            onOpenTask={props.onOpenTask}
            onInsertFileRef={props.onInsertFileRef}
            onBackToWorkspace={props.onBackToWorkspace}
            onToast={props.onToast}
          />
        )}

        {activeTab === 'usage' && (
          <UsageBudgetTab
            threads={props.threads}
            settings={props.settings}
            onOpenThread={props.onOpenThread}
            onOpenSettings={props.onOpenSettings}
          />
        )}
      </div>
    </div>
  )
}
