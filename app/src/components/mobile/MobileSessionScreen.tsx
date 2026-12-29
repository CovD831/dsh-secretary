import { Archive, ArrowLeft, Infinity as InfinityIcon, MoreHorizontal, RefreshCw, RotateCcw, SlidersHorizontal, X, Zap } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { api } from '../../lib/api'
import type {
  ApprovalGrantScope, ConnectorPromptMeta, FeedEntry, HarnessProbe, ProviderSummary, PublicConnectorView,
  RulingItem, TaskDetailTab, TaskRecord, ThreadRecord, ThreadTimelineItem, WorkerHarnessId, WorkflowRecipe,
} from '../../types'
import { ThreadPersistentBar } from '../dock/ThreadPersistentBar'
import type { ComposerContextProps, ComposerSendPayload, SecretaryBrainMode } from '../composer/types'
import type { LivePulseItem } from '../../hooks/useLiveActivityPulse'
import { LiveActivityBar } from '../timeline/LiveActivityBar'
import { TimelineList } from '../timeline/TimelineList'
import { WorkflowDraftBanner } from '../timeline/WorkflowDraftBanner'
import { MobileComposer } from './MobileComposer'
import { MobileModelSheet } from './MobileComposerSheets'
import { MobileFilesSheet } from './MobileFilesSheet'
import { MobileSourceSheet } from './MobileSourceSheet'

const HANDOFF_HARNESSES: readonly WorkerHarnessId[] = ['pi', 'claude', 'codex', 'mcode', 'omp', 'opencode', 'gemini']

interface MobileSessionScreenProps {
  readonly activeThread?: ThreadRecord
  readonly threads?: readonly ThreadRecord[]
  readonly timeline: readonly ThreadTimelineItem[]
  readonly feed: readonly FeedEntry[]
  readonly tasks: readonly TaskRecord[]
  readonly connectors: readonly PublicConnectorView[]
  readonly harnesses: readonly HarnessProbe[]
  readonly providers: readonly ProviderSummary[]
  readonly workflows: readonly WorkflowRecipe[]
  readonly pendingRulings: readonly RulingItem[]
  readonly attentionCount: number
  readonly advancedMode?: boolean
  readonly secBusy: boolean
  readonly secStream: string
  readonly secTools: ReadonlyArray<{ toolName: string; phase: string }>
  readonly hasMore: boolean
  readonly defaultWorkspaceId?: string
  readonly composerContext?: ComposerContextProps
  readonly draftValue: string
  readonly secretaryMode?: SecretaryBrainMode
  readonly onSecretaryModeChange?: (mode: SecretaryBrainMode) => void
  readonly onDraftChange: (v: string) => void
  readonly onBack: () => void
  readonly onLoadMore: () => void
  readonly onOpenTask: (taskId?: string, tab?: TaskDetailTab) => void
  readonly onOpenThread: (threadId: string) => void
  readonly onOpenFocus: () => void
  readonly onConnectPrompt: (meta: ConnectorPromptMeta) => void
  readonly onSend: (payload: ComposerSendPayload) => Promise<void>
  readonly onAbort: () => Promise<void>
  readonly onSlashAction: (cmd: string, arg: string) => Promise<boolean>
  readonly onResolveRuling: (id: string, decision: 'approve' | 'reject', falseBlock?: boolean, grantScope?: ApprovalGrantScope) => Promise<void>
  readonly onTaskUpdated?: () => void
  readonly onThreadUpdated: (th?: ThreadRecord) => void
  readonly onOpenRace: () => void
  readonly onArchiveThread: (id: string) => void
  readonly livePulseItems?: readonly LivePulseItem[]
  readonly onWorkflowUpdated?: (recipe: WorkflowRecipe) => void
  readonly onOpenWorkflowRecipe?: (recipe: WorkflowRecipe) => void
  readonly onToast: (msg: string) => void
}

export function MobileSessionScreen(props: MobileSessionScreenProps) {
  const [attachedFiles, setAttachedFiles] = useState<string[]>([])
  const [sessionTab, setSessionTab] = useState<'chat' | 'changes' | 'files'>('chat')
  const [sheet, setSheet] = useState<'menu' | 'model' | 'persist' | null>(null)
  const [armedReset, setArmedReset] = useState(false)
  const [showHandoff, setShowHandoff] = useState(false)
  const [scrollNonce, setScrollNonce] = useState(0)
  const timelineWrapRef = useRef<HTMLDivElement | null>(null)

  const th = props.activeThread
  const wsId = th?.workspaceId ?? props.defaultWorkspaceId
  const diffAdd = th?.diffStat?.additions ?? 0
  const diffDel = th?.diffStat?.deletions ?? 0
  const busy = th ? (th.status === 'running' || th.status === 'waiting_approval') : props.secBusy

  useEffect(() => {
    setSessionTab('chat')
  }, [th?.id])

  useEffect(() => {
    if (th && sessionTab !== 'chat') return
    const scrollLatest = () => {
      const vp = timelineWrapRef.current?.querySelector('.timeline-viewport')
      if (vp instanceof HTMLElement) vp.scrollTop = vp.scrollHeight
    }
    const raf = requestAnimationFrame(scrollLatest)
    const timer = window.setTimeout(scrollLatest, 80)
    return () => {
      cancelAnimationFrame(raf)
      window.clearTimeout(timer)
    }
  }, [th?.id, sessionTab])

  const handleSlash = async (cmd: string, arg: string): Promise<boolean> => {
    if (cmd === '/diff' && th) { setSessionTab('changes'); return true }
    if (cmd === '/persist' && th) { setSheet('persist'); return true }
    return props.onSlashAction(cmd, arg)
  }

  const handleSend: MobileSessionScreenProps['onSend'] = async payload => {
    setScrollNonce(n => n + 1)
    await props.onSend(payload)
  }

  const handleRetryError = async () => {
    const lastUser = [...props.timeline].reverse().find(it => it.kind === 'user_message')
    const text = lastUser && lastUser.kind === 'user_message' ? lastUser.text : '请重试上一轮任务并继续完成。'
    const files = lastUser && lastUser.kind === 'user_message' && lastUser.files ? [...lastUser.files] : []
    await handleSend({ text, delivery: 'auto', files, attachmentIds: [] })
  }

  const handleResetSecretary = async () => {
    if (!armedReset) { setArmedReset(true); return }
    setArmedReset(false)
    try { await api.resetSecretaryChat(); props.onToast('总秘会话已重置') }
    catch (e) { props.onToast(e instanceof Error ? e.message : String(e)) }
  }

  const handleHandoff = async (target: WorkerHarnessId) => {
    if (!th) return
    try {
      const updated = await api.handoffThread(th.id, target)
      props.onThreadUpdated(updated)
      props.onToast(`已交接给 ${target}`)
      setShowHandoff(false); setSheet(null)
    } catch (e) { props.onToast(e instanceof Error ? e.message : String(e)) }
  }

  return (
    <div className="mob-session">
      <header className="mob-session-head">
        <button type="button" className="btn btn-ghost mob-head-icon-btn mob-back-btn" aria-label="返回会话列表" onClick={props.onBack}>
          <ArrowLeft size={19} />
          {props.attentionCount > 0 && <span className="mob-back-badge tabular">{props.attentionCount}</span>}
        </button>

        <div className="mob-head-stack mob-session-title-wrap">
          <strong className="mob-head-title">{th ? th.title : '总秘频道'}</strong>
          <span className="mob-head-sub mono">
            {th ? `${th.workspaceId ?? '工作区'} · ${th.branch?.replace(/^sec\//, '') || th.editMode}` : '统筹拆单与跨仓协调'}
          </span>
        </div>

        <div className="mob-head-actions">
          {th ? (
            <button type="button" className="btn btn-ghost mob-head-icon-btn" aria-label="更多操作" onClick={() => { setShowHandoff(false); setSheet('menu') }}>
              <MoreHorizontal size={18} />
            </button>
          ) : (
            <button
              type="button" className={`btn btn-sm ${armedReset ? 'btn-danger' : 'btn-ghost'}`}
              onClick={() => void handleResetSecretary()} onBlur={() => setArmedReset(false)}
            >
              <RotateCcw size={13} /> {armedReset ? '确认重置?' : '重置会话'}
            </button>
          )}
        </div>
      </header>

      {th && (
        <div className="mob-session-seg-wrap">
          <div className="mob-seg" role="tablist" aria-label="会话视图">
            <button type="button" role="tab" aria-selected={sessionTab === 'chat'} className={`mob-seg-btn${sessionTab === 'chat' ? ' is-active' : ''}`} onClick={() => setSessionTab('chat')}>
              对话
            </button>
            <button type="button" role="tab" aria-selected={sessionTab === 'changes'} className={`mob-seg-btn tabular${sessionTab === 'changes' ? ' is-active' : ''}`} onClick={() => setSessionTab('changes')}>
              <span>变更</span>
              {(diffAdd > 0 || diffDel > 0) && (
                <span className="diff-stat-chip mono tabular">
                  <span className="diff-stat-add">+{diffAdd}</span>
                  <span className="diff-stat-del">-{diffDel}</span>
                </span>
              )}
            </button>
            <button type="button" role="tab" aria-selected={sessionTab === 'files'} className={`mob-seg-btn${sessionTab === 'files' ? ' is-active' : ''}`} onClick={() => setSessionTab('files')}>
              文件
            </button>
          </div>
        </div>
      )}

      {(!th || sessionTab === 'chat') && (
        <>
          <div ref={timelineWrapRef} className="mob-session-timeline">
            <TimelineList
              mode={th ? 'thread' : 'secretary'} thread={th} sessionKey={th ? th.id : 'secretary'} scrollNonce={scrollNonce}
              items={props.timeline} feed={props.feed} tasks={props.tasks}
              threads={props.threads} secretaryStreamText={props.secStream} secretaryTools={props.secTools} hasMore={props.hasMore}
              onLoadMore={props.onLoadMore} onStarterPick={props.onDraftChange} onStarterSend={text => handleSend({ text, delivery: 'auto', files: [], attachmentIds: [] })}
              onOpenTask={props.onOpenTask} onOpenThread={props.onOpenThread} onOpenFocus={props.onOpenFocus}
              onSendPlanFeedback={text => handleSend({ text, delivery: 'auto', files: [], attachmentIds: [] })}
              connectors={props.connectors} onConnectPrompt={props.onConnectPrompt}
              onTaskUpdated={props.onTaskUpdated} onThreadUpdated={() => props.onThreadUpdated()} livePulseItems={props.livePulseItems} rulings={props.pendingRulings} onToast={props.onToast}
            />
          </div>

          {!th && <WorkflowDraftBanner workflows={props.workflows} onEnabled={props.onWorkflowUpdated} onOpenRecipe={props.onOpenWorkflowRecipe} onToast={props.onToast} />}
          {!th && <LiveActivityBar items={props.livePulseItems ?? []} onOpenTask={props.onOpenTask} onOpenThread={props.onOpenThread} />}

          {th?.status === 'error' && (
            <div className="mob-error-rescue">
              <span>当前模型或渠道异常</span>
              <div className="topbar-group">
                <button type="button" className="btn btn-xs" onClick={() => setSheet('model')}><SlidersHorizontal size={12} /> 换个模型</button>
                <button type="button" className="btn btn-primary btn-xs" onClick={() => void handleRetryError()}><RefreshCw size={12} /> 重试上一轮</button>
              </div>
            </div>
          )}

          <MobileComposer
            mode={th ? 'thread' : 'secretary'} thread={th} workspaceId={wsId} composerContext={props.composerContext}
            secretaryMode={props.secretaryMode} onSecretaryModeChange={props.onSecretaryModeChange}
            harnesses={props.harnesses} providers={props.providers} workflows={props.workflows}
            busy={busy} canSteer={th ? th.canSteer : true}
            queuedMessages={th?.queuedMessages ?? []} pendingRulings={props.pendingRulings}
            draftValue={props.draftValue} attachedFiles={attachedFiles}
            onAttachedFilesChange={setAttachedFiles} onDraftChange={props.onDraftChange}
            onSend={handleSend} onAbort={props.onAbort}
            onPromoteQueue={qid => (th ? api.promoteQueued(th.id, qid).then(() => undefined) : Promise.resolve())}
            onRemoveQueue={qid => (th ? api.removeQueued(th.id, qid).then(() => undefined) : Promise.resolve())}
            onSlashAction={handleSlash} onResolveRuling={props.onResolveRuling}
            onThreadUpdated={updated => props.onThreadUpdated(updated)} onToast={props.onToast}
          />
        </>
      )}

      {th && sessionTab === 'changes' && (
        <MobileSourceSheet inline={true} thread={th} onClose={() => setSessionTab('chat')} onThreadUpdated={() => props.onThreadUpdated()} onToast={props.onToast} />
      )}

      {th && sessionTab === 'files' && (
        wsId ? (
          <MobileFilesSheet
            inline={true} workspaceId={wsId} threadId={th.id} onClose={() => setSessionTab('chat')}
            onInsertFileRef={f => { setAttachedFiles(p => (p.includes(f) ? p : [...p, f])); setSessionTab('chat') }}
            onToast={props.onToast}
          />
        ) : (
          <div className="mob-scroll"><div className="mob-empty-card">当前工位未绑定工作区目录</div></div>
        )
      )}
      {sheet === 'model' && th && (
        <MobileModelSheet thread={th} harnesses={props.harnesses} providers={props.providers} onClose={() => setSheet(null)} onApplied={u => props.onThreadUpdated(u)} onToast={props.onToast} />
      )}
      {sheet === 'persist' && th && (
        <div className="mob-sheet-backdrop" onClick={() => setSheet(null)}>
          <div className="mob-sheet mob-sheet-tall" role="dialog" aria-modal="true" aria-label="持续验收配置" onClick={e => e.stopPropagation()}>
            <div className="mob-sheet-head"><strong className="mob-sheet-title">∞ 持续验收</strong><button type="button" className="btn btn-ghost mob-head-icon-btn" onClick={() => setSheet(null)}><X size={16} /></button></div>
            <div className="mob-sheet-scroll">
              <ThreadPersistentBar thread={th} onThreadUpdated={() => props.onThreadUpdated()} onRefreshDiff={() => Promise.resolve()} onBanner={props.onToast} onToast={props.onToast} />
            </div>
          </div>
        </div>
      )}
      {sheet === 'menu' && th && (
        <div className="mob-sheet-backdrop" onClick={() => setSheet(null)}>
          <div className="mob-sheet" role="dialog" aria-modal="true" aria-label="会话操作" onClick={e => e.stopPropagation()}>
            <div className="mob-sheet-head"><strong className="mob-sheet-title">工位菜单</strong><button type="button" className="btn btn-ghost mob-head-icon-btn" onClick={() => setSheet(null)}><X size={16} /></button></div>
            <div className="mob-sheet-body">
              <button type="button" className="mob-action-row" onClick={() => setSheet('model')}><SlidersHorizontal size={16} /> 切换模型与推理强度</button>
              <button type="button" className="mob-action-row" onClick={() => setSheet('persist')}><InfinityIcon size={16} /> 配置 ∞ 持续验收</button>
              <button type="button" className="mob-action-row" onClick={() => setShowHandoff(v => !v)}><RefreshCw size={16} /> 交接给其他执行器 (/handoff)</button>
              {showHandoff && (
                <div className="mob-chip-wrap">
                  {HANDOFF_HARNESSES.map(h => (
                    <button key={h} type="button" className={`mob-chip mono${th.harness === h ? ' is-active' : ''}`} onClick={() => void handleHandoff(h)}>{h}</button>
                  ))}
                </div>
              )}
              {props.advancedMode && (
                <button type="button" className="mob-action-row" onClick={() => { setSheet(null); props.onOpenRace() }}><Zap size={16} /> 发起多路赛马</button>
              )}
              <button type="button" className="mob-action-row is-danger" onClick={() => { setSheet(null); props.onArchiveThread(th.id); props.onBack() }}><Archive size={16} /> 归档此工位</button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
