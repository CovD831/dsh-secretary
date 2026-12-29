/** 桌面端主舞台：在对话流、全宽 Diff 变更审阅、两栏文件浏览器与持续验收之间无缝切换。 */
import { RefreshCw } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { api } from '../lib/api'
import type {
  AppSettings, ApprovalGrantScope, ConnectorPromptMeta, DoctorReport, DoctorTier, FeedEntry, HarnessProbe,
  MemoryAttentionView, MergePreflight, ProviderSummary, PublicConnectorView, RulingItem, StructuredDiff,
  TaskDetailTab, TaskRecord, ThreadRecord, ThreadTimelineItem, WorkflowRecipe,
} from '../types'
import { RichComposer } from './composer/RichComposer'
import type { ComposerCapabilitiesProps, ComposerContextProps, ComposerSendPayload, SecretaryBrainMode } from './composer/types'
import { BrowserCheckBar } from './dock/BrowserCheckBar'
import { DiffDockThreadPane } from './dock/DiffDockThreadPane'
import { ThreadPersistentBar } from './dock/ThreadPersistentBar'
import { DoctorHealthStrip } from './timeline/DoctorHealthStrip'
import { LiveActivityBar } from './timeline/LiveActivityBar'
import { MemoryConflictBanner } from './timeline/MemoryConflictBanner'
import { ThreadErrorRescueBar } from './timeline/ThreadErrorRescueBar'
import { TimelineList } from './timeline/TimelineList'
import { WorkflowDraftBanner } from './timeline/WorkflowDraftBanner'
import type { LivePulseItem } from '../hooks/useLiveActivityPulse'
import { WorkspaceFilesPane } from './WorkspaceFilesPane'

export type DesktopSessionView = 'chat' | 'changes' | 'files' | 'persist'

interface DesktopSessionStageProps {
  readonly desktopView: DesktopSessionView
  readonly hideInlineDoctor?: boolean
  readonly activeThread?: ThreadRecord
  readonly threads: readonly ThreadRecord[]
  readonly timeline: readonly ThreadTimelineItem[]
  readonly feed: readonly FeedEntry[]
  readonly tasks: readonly TaskRecord[]
  readonly secBusy: boolean
  readonly secStream: string
  readonly secTools: ReadonlyArray<{ readonly toolName: string; readonly phase: string }>
  readonly hasMore: boolean
  readonly rulings: readonly RulingItem[]
  readonly workflows: readonly WorkflowRecipe[]
  readonly connectors: readonly PublicConnectorView[]
  readonly harnesses?: readonly HarnessProbe[]
  readonly providers?: readonly ProviderSummary[]
  readonly settings?: AppSettings
  readonly draftValue: string
  readonly secretaryMode?: SecretaryBrainMode
  readonly suppressRulingDock?: boolean
  readonly onSecretaryModeChange?: (mode: SecretaryBrainMode) => void
  readonly composerContext?: ComposerContextProps
  readonly capabilities?: ComposerCapabilitiesProps
  readonly onDraftChange: (v: string) => void
  readonly onLoadMore: () => void
  readonly onSend: (payload: ComposerSendPayload) => Promise<void>
  readonly onAbort: () => Promise<void>
  readonly onPromoteQueue: (qid: string) => Promise<void>
  readonly onRemoveQueue: (qid: string) => Promise<void>
  readonly onSlashAction: (cmd: string, arg: string) => Promise<boolean>
  readonly onHashSwitch: (target: string) => Promise<void>
  readonly onResolveRuling: (id: string, decision: 'approve' | 'reject', falseBlock?: boolean, grantScope?: ApprovalGrantScope, selectedOptionId?: string, note?: string) => Promise<void>
  readonly onOpenTask: (taskId?: string, tab?: TaskDetailTab) => void
  readonly onOpenThread: (id: string, view?: DesktopSessionView) => void
  readonly onOpenFocus: () => void
  readonly onConnectPrompt: (meta: ConnectorPromptMeta) => void
  readonly onTaskUpdated?: () => void
  readonly onThreadUpdated: (th?: ThreadRecord) => void
  readonly onOpenSettings?: () => void
  readonly onOpenObservability?: () => void
  readonly onInsertFileRef: (path: string) => void
  readonly onOpenMemory?: () => void
  readonly onTombstoneMemory?: (id: string) => Promise<void>
  readonly onPinMemory?: (id: string) => Promise<void>
  readonly memoryAttention?: readonly MemoryAttentionView[]
  readonly onResolveMemoryAttention?: (id: string, action: 'approve' | 'dismiss') => Promise<void>
  readonly livePulseItems?: readonly LivePulseItem[]
  readonly doctor?: DoctorReport | null
  readonly onRefreshDoctor?: (tier?: DoctorTier) => Promise<void>
  readonly onWorkflowUpdated?: (recipe: WorkflowRecipe) => void
  readonly onOpenWorkflowRecipe?: (recipe: WorkflowRecipe) => void
  readonly onToast: (msg: string) => void
}

export function DesktopSessionStage(props: DesktopSessionStageProps) {
  const [diff, setDiff] = useState<StructuredDiff | null>(null)
  const [preflight, setPreflight] = useState<MergePreflight | null>(null)
  const [selectedPath, setSelectedPath] = useState('')
  const [diffLoading, setDiffLoading] = useState(false)
  const [diffBanner, setDiffBanner] = useState('')
  const [persistBanner, setPersistBanner] = useState('')
  const [scrollNonce, setScrollNonce] = useState(0)

  const threadRef = useRef(props.activeThread)
  threadRef.current = props.activeThread
  const prevStatusRef = useRef<{ id?: string; status?: ThreadRecord['status'] }>({})
  const diffStatKey = props.activeThread?.diffStat
    ? `${props.activeThread.diffStat.files}:${props.activeThread.diffStat.additions}:${props.activeThread.diffStat.deletions}`
    : ''
  const prevDiffKeyRef = useRef<{ id?: string; key: string }>({ key: '' })

  const loadDiff = useCallback(async (preserveBanner = false) => {
    const th = threadRef.current
    if (!th) { setDiff(null); setPreflight(null); return }
    setDiffLoading(true)
    if (!preserveBanner) setDiffBanner('')
    try {
      const d = await api.getThreadDiff(th.id)
      setDiff(d)
      setSelectedPath(prev => (d.files.some(f => f.path === prev) ? prev : (d.files[0]?.path ?? '')))
      if (th.editMode === 'worktree' && th.branch && !th.worktreeMergedAt && !th.worktreeCleanedAt) {
        const pf = await api.getThreadPreflight(th.id).catch(() => null)
        setPreflight(pf)
      } else {
        setPreflight(null)
      }
    } catch (e) {
      setDiffBanner(e instanceof Error ? e.message : String(e))
    } finally {
      setDiffLoading(false)
    }
  }, [])

  useEffect(() => {
    setDiffBanner('')
    setPersistBanner('')
  }, [props.activeThread?.id, props.desktopView])

  useEffect(() => {
    if (props.desktopView === 'changes' && props.activeThread) void loadDiff(false)
  }, [props.desktopView, props.activeThread?.id, loadDiff])

  useEffect(() => {
    const curId = props.activeThread?.id
    const curStatus = props.activeThread?.status
    const prev = prevStatusRef.current
    const prevDiff = prevDiffKeyRef.current
    prevStatusRef.current = { id: curId, status: curStatus }
    prevDiffKeyRef.current = { id: curId, key: diffStatKey }
    if (props.desktopView !== 'changes' || !curId || prev.id !== curId) return
    const settled = prev.status === 'running' && (curStatus === 'idle' || curStatus === 'resting' || curStatus === 'error')
    const diffStatChanged = prevDiff.id === curId && prevDiff.key !== diffStatKey
    if (settled || diffStatChanged) void loadDiff(true)
  }, [props.desktopView, props.activeThread?.id, props.activeThread?.status, diffStatKey, loadDiff])

  const th = props.activeThread
  const view = th ? props.desktopView : 'chat'
  const wsId = th?.workspaceId
  const isHomeEmpty = view === 'chat' && (th ? props.timeline.length === 0 : (props.feed.length === 0 && !props.secStream))
  const nonChatPulseItems = useMemo(() => {
    const items = props.livePulseItems ?? []
    if (!th || items.length <= 1) return items
    return [...items].sort((a, b) => Number(b.kind === 'thread' && b.targetId === th.id) - Number(a.kind === 'thread' && a.targetId === th.id))
  }, [props.livePulseItems, th])
  const onSendRef = useRef(props.onSend)
  onSendRef.current = props.onSend
  const handleSend = useCallback<DesktopSessionStageProps['onSend']>(async payload => {
    setScrollNonce(n => n + 1)
    await onSendRef.current(payload)
  }, [])
  const handleStarterSend = useCallback((text: string) => handleSend({ text, delivery: 'auto', files: [], attachmentIds: [] }), [handleSend])
  const lastUserPrompt = useMemo(() => {
    const it = th ? [...props.timeline].reverse().find(x => x.kind === 'user_message') : undefined
    if (it && it.kind === 'user_message') return it.text
    return !th ? [...props.feed].reverse().find(e => e.role === 'boss')?.text : undefined
  }, [th, props.timeline, props.feed])

  return (
    <main className={`main-stage${isHomeEmpty ? ' is-empty-home' : ''}`}>
      {view === 'chat' && (
        <>
          <TimelineList
            mode={th ? 'thread' : 'secretary'} thread={th} sessionKey={th ? th.id : 'secretary'} scrollNonce={scrollNonce}
            items={props.timeline} feed={props.feed} tasks={props.tasks} threads={props.threads}
            secretaryStreamText={props.secStream} secretaryTools={props.secTools} hasMore={props.hasMore}
            onLoadMore={props.onLoadMore} onStarterPick={props.onDraftChange} onStarterSend={handleStarterSend} onOpenTask={props.onOpenTask}
            onOpenThread={props.onOpenThread} onOpenFocus={props.onOpenFocus}
            onSendPlanFeedback={handleStarterSend}
            connectors={props.connectors} onConnectPrompt={props.onConnectPrompt} onOpenMemory={props.onOpenMemory}
            onTombstoneMemory={props.onTombstoneMemory} onPinMemory={props.onPinMemory} onTaskUpdated={props.onTaskUpdated} onThreadUpdated={props.onThreadUpdated} livePulseItems={props.livePulseItems} rulings={props.rulings} onToast={props.onToast}
          />
          {!th && !props.hideInlineDoctor && <DoctorHealthStrip doctor={props.doctor ?? null} onOpenSettings={props.onOpenSettings} onRecheck={props.onRefreshDoctor} />}
          {!th && props.onResolveMemoryAttention && <MemoryConflictBanner items={props.memoryAttention ?? []} secBusy={props.secBusy} onResolve={props.onResolveMemoryAttention} onToast={props.onToast} />}
          {!th && <WorkflowDraftBanner workflows={props.workflows} onEnabled={props.onWorkflowUpdated} onOpenRecipe={props.onOpenWorkflowRecipe} onToast={props.onToast} />}
          {!th && <LiveActivityBar items={props.livePulseItems ?? []} onOpenTask={props.onOpenTask} onOpenThread={props.onOpenThread} />}
          {th && <ThreadErrorRescueBar
            thread={th} timeline={props.timeline} harnesses={props.harnesses} busy={th.status === 'running' || th.status === 'waiting_approval'}
            onRetry={(text, files) => handleSend({ text, delivery: 'auto', files, attachmentIds: [] })}
            onThreadUpdated={props.onThreadUpdated} onOpenSettings={props.onOpenSettings} onToast={props.onToast}
          />}
          <RichComposer
            mode={th ? 'thread' : 'secretary'} threadId={th?.id} workspaceId={wsId} composerContext={props.composerContext} capabilities={props.capabilities}
            harnessId={th?.harness} harnessLabel={th ? `${th.harness} · ${th.editMode}` : '总秘 (零写入)'}
            secretaryMode={props.secretaryMode} onSecretaryModeChange={props.onSecretaryModeChange} suppressRulingDock={props.suppressRulingDock}
            thread={th} timeline={props.timeline} feed={props.feed} hasHistory={props.timeline.length > 0} harnesses={props.harnesses} providers={props.providers} settings={props.settings}
            busy={th ? (th.status === 'running' || th.status === 'waiting_approval') : props.secBusy}
            onThreadUpdated={props.onThreadUpdated} onOpenSettings={props.onOpenSettings} onOpenObservability={props.onOpenObservability} onToast={props.onToast}
            canSteer={th ? th.canSteer : true} queuedMessages={th?.queuedMessages ?? []} queueHeld={th?.queueHeld}
            pendingRulings={props.rulings} workflows={props.workflows} draftValue={props.draftValue} lastUserPrompt={lastUserPrompt}
            onDraftChange={props.onDraftChange} onSend={handleSend} onAbort={props.onAbort}
            onPromoteQueue={props.onPromoteQueue} onRemoveQueue={props.onRemoveQueue}
            onSlashAction={props.onSlashAction} onHashSwitch={props.onHashSwitch} onResolveRuling={props.onResolveRuling}
          />
        </>
      )}

      {th && view !== 'chat' && nonChatPulseItems.length > 0 && (
        <LiveActivityBar items={nonChatPulseItems} onOpenTask={props.onOpenTask} onOpenThread={id => props.onOpenThread(id, 'chat')} />
      )}

      {view === 'changes' && th && (
        <div className="stage-pane-scroll">
          <div className="stage-pane-inner">
            <div className="stage-pane-head">
              <div className="topbar-group">
                <strong className="stage-pane-title">工作区变更审阅</strong>
                {th.branch && <span className="pill pill-slate mono">{th.branch.replace(/^sec\//, '')}</span>}
                {diff && <span className="muted mono tabular">{diff.files.length} 个文件</span>}
              </div>
              <button type="button" className="btn btn-ghost btn-xs" onClick={() => void loadDiff(false)} disabled={diffLoading}>
                <RefreshCw size={13} /> 刷新
              </button>
            </div>
            {diffBanner && <div className="banner-info">{diffBanner}</div>}
            <BrowserCheckBar thread={th} onOpenChat={() => props.onOpenThread(th.id, 'chat')} onThreadUpdated={props.onThreadUpdated} onToast={props.onToast} />
            <DiffDockThreadPane
              thread={th} threads={props.threads} diff={diff} preflight={preflight} loading={diffLoading}
              selectedPath={selectedPath} onSelectPath={setSelectedPath} onOpenThread={props.onOpenThread}
              onRefresh={loadDiff} onBanner={setDiffBanner} onThreadUpdated={props.onThreadUpdated} onToast={props.onToast}
            />
          </div>
        </div>
      )}

      {view === 'files' && th && (wsId ? (
        <WorkspaceFilesPane workspaceId={wsId} threadId={th.id} onInsertFileRef={props.onInsertFileRef} onToast={props.onToast} />
      ) : (
        <div className="stage-pane-scroll"><div className="stage-pane-narrow"><div className="banner-info">当前工位未绑定工作区目录。</div></div></div>
      ))}

      {view === 'persist' && th && (
        <div className="stage-pane-scroll">
          <div className="stage-pane-narrow">
            <div className="stage-pane-head">
              <strong className="stage-pane-title">持续交付与自动验收</strong>
              <span className="muted">配置自驱交付目标、确定性验收命令与防篡改路径</span>
            </div>
            {persistBanner && <div className="banner-info">{persistBanner}</div>}
            <ThreadPersistentBar thread={th} onThreadUpdated={props.onThreadUpdated} onRefreshDiff={() => loadDiff(true)} onBanner={setPersistBanner} onToast={props.onToast} />
          </div>
        </div>
      )}
    </main>
  )
}
