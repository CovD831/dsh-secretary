/** 桌面端主舞台：在对话流、全宽 Diff 变更审阅、两栏文件浏览器与持续验收之间无缝切换。 */
import { RefreshCw } from 'lucide-react'
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react'
import { api } from '../lib/api'
import type {
  ApprovalGrantScope, ConnectorPromptMeta, FeedEntry, MergePreflight, PublicConnectorView,
  RulingItem, StructuredDiff, TaskRecord, ThreadRecord, ThreadTimelineItem, WorkflowRecipe,
} from '../types'
import { RichComposer } from './composer/RichComposer'
import { DiffDockThreadPane } from './dock/DiffDockThreadPane'
import { ThreadPersistentBar } from './dock/ThreadPersistentBar'
import { TimelineList } from './timeline/TimelineList'
import { WorkspaceFilesPane } from './WorkspaceFilesPane'

const PixelStudioPane = lazy(() => import('./studio/PixelStudioPane'))

export type DesktopSessionView = 'chat' | 'changes' | 'files' | 'persist'

interface DesktopSessionStageProps {
  readonly desktopView: DesktopSessionView
  readonly activeThread?: ThreadRecord
  readonly threads: readonly ThreadRecord[]
  readonly theme: 'light' | 'dark'
  readonly studioOpen: boolean
  readonly onCloseStudio: () => void
  readonly timeline: readonly ThreadTimelineItem[]
  readonly feed: readonly FeedEntry[]
  readonly tasks: readonly TaskRecord[]
  readonly secBusy: boolean
  readonly secStream: string
  readonly secTools: ReadonlyArray<{ readonly toolName: string; readonly phase: string }>
  readonly hasMore: boolean
  readonly focusBadgeCount: number
  readonly dreamerRunning?: boolean
  readonly rulings: readonly RulingItem[]
  readonly workflows: readonly WorkflowRecipe[]
  readonly connectors: readonly PublicConnectorView[]
  readonly draftValue: string
  readonly onDraftChange: (v: string) => void
  readonly onLoadMore: () => void
  readonly onSend: (payload: { text: string; delivery: 'auto' | 'steer' | 'queue' | 'interrupt'; files: string[]; attachmentIds: string[] }) => Promise<void>
  readonly onAbort: () => Promise<void>
  readonly onPromoteQueue: (qid: string) => Promise<void>
  readonly onRemoveQueue: (qid: string) => Promise<void>
  readonly onSlashAction: (cmd: string, arg: string) => Promise<boolean>
  readonly onHashSwitch: (target: string) => Promise<void>
  readonly onResolveRuling: (id: string, decision: 'approve' | 'reject', falseBlock?: boolean, grantScope?: ApprovalGrantScope) => Promise<void>
  readonly onOpenTask: (taskId?: string) => void
  readonly onOpenThread: (id: string) => void
  readonly onOpenFocus: () => void
  readonly onConnectPrompt: (meta: ConnectorPromptMeta) => void
  readonly onThreadUpdated: () => void
  readonly onInsertFileRef: (path: string) => void
  readonly onOpenMemory?: () => void
  readonly onTombstoneMemory?: (id: string) => Promise<void>
  readonly onToast: (msg: string) => void
}

export function DesktopSessionStage(props: DesktopSessionStageProps) {
  const [diff, setDiff] = useState<StructuredDiff | null>(null)
  const [preflight, setPreflight] = useState<MergePreflight | null>(null)
  const [selectedPath, setSelectedPath] = useState('')
  const [diffLoading, setDiffLoading] = useState(false)
  const [diffBanner, setDiffBanner] = useState('')
  const [persistBanner, setPersistBanner] = useState('')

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

  return (
    <main className="main-stage">
      {view === 'chat' && (
        <>
          {!th && props.studioOpen && (
            <Suspense fallback={null}>
              <PixelStudioPane
                theme={props.theme}
                threads={props.threads}
                rulings={props.rulings}
                secBusy={props.secBusy}
                focusBadgeCount={props.focusBadgeCount}
                dreamerRunning={props.dreamerRunning}
                onOpenThread={props.onOpenThread}
                onOpenFocus={props.onOpenFocus}
                onClose={props.onCloseStudio}
              />
            </Suspense>
          )}
          <TimelineList
            mode={th ? 'thread' : 'secretary'}
            items={props.timeline}
            feed={props.feed}
            tasks={props.tasks}
            threads={props.threads}
            secretaryStreamText={props.secStream}
            secretaryTools={props.secTools}
            hasMore={props.hasMore}
            onLoadMore={props.onLoadMore}
            onStarterPick={props.onDraftChange}
            onOpenTask={props.onOpenTask}
            onOpenThread={props.onOpenThread}
            onOpenFocus={props.onOpenFocus}
            onSendPlanFeedback={text => props.onSend({ text, delivery: 'auto', files: [], attachmentIds: [] })}
            connectors={props.connectors}
            onConnectPrompt={props.onConnectPrompt}
            onOpenMemory={props.onOpenMemory}
            onTombstoneMemory={props.onTombstoneMemory}
          />
          <RichComposer
            mode={th ? 'thread' : 'secretary'}
            threadId={th?.id}
            workspaceId={wsId}
            harnessId={th?.harness}
            harnessLabel={th ? `${th.harness} · ${th.editMode}` : '总秘 (零执行)'}
            busy={th ? (th.status === 'running' || th.status === 'waiting_approval') : props.secBusy}
            canSteer={th ? th.canSteer : true}
            queuedMessages={th?.queuedMessages ?? []}
            queueHeld={th?.queueHeld}
            pendingRulings={props.rulings}
            workflows={props.workflows}
            draftValue={props.draftValue}
            onDraftChange={props.onDraftChange}
            onSend={props.onSend}
            onAbort={props.onAbort}
            onPromoteQueue={props.onPromoteQueue}
            onRemoveQueue={props.onRemoveQueue}
            onSlashAction={props.onSlashAction}
            onHashSwitch={props.onHashSwitch}
            onResolveRuling={props.onResolveRuling}
          />
        </>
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
            <DiffDockThreadPane
              thread={th}
              threads={props.threads}
              diff={diff}
              preflight={preflight}
              loading={diffLoading}
              selectedPath={selectedPath}
              onSelectPath={setSelectedPath}
              onOpenThread={props.onOpenThread}
              onRefresh={loadDiff}
              onBanner={setDiffBanner}
              onThreadUpdated={props.onThreadUpdated}
              onToast={props.onToast}
            />
          </div>
        </div>
      )}

      {view === 'files' && th && (
        wsId ? (
          <WorkspaceFilesPane
            workspaceId={wsId}
            threadId={th.id}
            onInsertFileRef={props.onInsertFileRef}
            onToast={props.onToast}
          />
        ) : (
          <div className="stage-pane-scroll">
            <div className="stage-pane-narrow">
              <div className="banner-info">当前工位未绑定工作区目录。</div>
            </div>
          </div>
        )
      )}

      {view === 'persist' && th && (
        <div className="stage-pane-scroll">
          <div className="stage-pane-narrow">
            <div className="stage-pane-head">
              <strong className="stage-pane-title">持续交付与自动验收</strong>
              <span className="muted">配置自驱交付目标、确定性验收命令与防篡改路径</span>
            </div>
            {persistBanner && <div className="banner-info">{persistBanner}</div>}
            <ThreadPersistentBar
              thread={th}
              onThreadUpdated={props.onThreadUpdated}
              onRefreshDiff={() => loadDiff(true)}
              onBanner={setPersistBanner}
              onToast={props.onToast}
            />
          </div>
        </div>
      )}
    </main>
  )
}
