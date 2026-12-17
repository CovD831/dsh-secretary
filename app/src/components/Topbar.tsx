/** 极简 Orca 42px 会话顶栏：左栏开关与标题分支、居中四段式工位视图切换、右侧分屏对比/外部打开/更多菜单。 */
import { BookmarkPlus, Columns2, GitBranch, Monitor, MoreHorizontal, PanelLeft, Repeat, Users, Zap } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type { ThreadRecord } from '../types'
import type { DesktopSessionView } from './DesktopSessionStage'
import type { DockTabId } from './dock/DiffDock'
import { ExternalOpenMenu } from './dock/ExternalOpenMenu'
import { HarnessIcon } from './HarnessIcon'

interface TopbarProps {
  readonly activeThread?: ThreadRecord
  readonly toast: string
  readonly desktopView: DesktopSessionView
  readonly dockOpen: boolean
  readonly dockTab: DockTabId
  readonly onToggleViewport: () => void
  readonly onToggleSidebar: () => void
  readonly onChangeDesktopView: (view: DesktopSessionView) => void
  readonly onToggleInspector: () => void
  readonly onOpenSwarms: () => void
  readonly onOpenRace: () => void
  readonly onOpenPersist?: () => void
  readonly onPrecipitateThread?: () => void
  readonly onToast: (msg: string) => void
}

function formatTokensTelemetry(th: ThreadRecord): string {
  const total = th.tokens?.total ?? 0
  const tokStr = total >= 1000 ? `${(total / 1000).toFixed(1)}k tok` : `${total} tok`
  if (typeof th.costTotal === 'number' && th.costTotal > 0) return `${tokStr} · $${th.costTotal.toFixed(2)}`
  return tokStr
}

export function Topbar(props: TopbarProps) {
  const [moreOpen, setMoreOpen] = useState(false)
  const moreRef = useRef<HTMLDivElement | null>(null)
  const th = props.activeThread

  useEffect(() => {
    setMoreOpen(false)
  }, [th?.id])

  useEffect(() => {
    if (!moreOpen) return
    const onDoc = (e: MouseEvent) => {
      if (moreRef.current && !moreRef.current.contains(e.target as Node)) setMoreOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMoreOpen(false)
    }
    document.addEventListener('mousedown', onDoc)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDoc)
      document.removeEventListener('keydown', onKey)
    }
  }, [moreOpen])

  const shortBranch = th?.branch ? th.branch.replace(/^sec\//, '') : ''
  const hasDiff = Boolean(th?.diffStat && (th.diffStat.additions > 0 || th.diffStat.deletions > 0))
  const showPersistTab = Boolean(th && (th.persistent?.enabled || th.status === 'resting' || props.desktopView === 'persist'))
  const viewportActive = props.dockOpen && (props.dockTab === 'studio' || props.dockTab === 'screen')
  const inspectorActive = props.dockOpen && (th ? props.dockTab === 'diff' : props.dockTab === 'focus')

  return (
    <header className="topbar">
      <div className="topbar-left">
        <button type="button" className="btn btn-ghost btn-sm" onClick={props.onToggleSidebar} title="展开/收起左栏 (⌘B)">
          <PanelLeft size={15} />
        </button>
        {th && <HarnessIcon harness={th.harness} size={13} />}
        <span className="topbar-title" title={th ? th.title : '总秘'}>
          {th ? th.title : '总秘'}
        </span>
        {shortBranch && (
          <span className="pill pill-slate mono topbar-branch" title={th?.branch}>
            <GitBranch size={11} /> {shortBranch}
          </span>
        )}
        {th && props.toast && <span className="pill pill-brass topbar-toast">{props.toast}</span>}
      </div>

      <div className="topbar-center">
        {th ? (
          <nav className="session-view-tabs" aria-label="工位视图切换">
            <button
              type="button"
              className={`session-view-tab${props.desktopView === 'chat' ? ' is-active' : ''}`}
              onClick={() => props.onChangeDesktopView('chat')}
            >
              对话
            </button>
            <button
              type="button"
              className={`session-view-tab${props.desktopView === 'changes' ? ' is-active' : ''}`}
              onClick={() => props.onChangeDesktopView('changes')}
            >
              变更
              {hasDiff && th.diffStat && (
                <span className="diff-stat-chip mono">
                  <span className="diff-stat-add">+{th.diffStat.additions}</span>
                  <span className="diff-stat-del">-{th.diffStat.deletions}</span>
                </span>
              )}
            </button>
            <button
              type="button"
              className={`session-view-tab${props.desktopView === 'files' ? ' is-active' : ''}`}
              onClick={() => props.onChangeDesktopView('files')}
            >
              文件
            </button>
            {showPersistTab && (
              <button
                type="button"
                className={`session-view-tab${props.desktopView === 'persist' ? ' is-active' : ''}`}
                onClick={() => props.onChangeDesktopView('persist')}
              >
                持续验收
                {th.status === 'resting' ? (
                  <span className="pill pill-slate">休眠</span>
                ) : th.persistent?.enabled ? (
                  <span className="pill pill-brass mono tabular">
                    ∞ {th.persistent.round}/{th.persistent.maxRounds}
                  </span>
                ) : null}
              </button>
            )}
          </nav>
        ) : props.toast ? (
          <div className="topbar-sec-center">
            <span className="pill pill-brass topbar-toast">{props.toast}</span>
          </div>
        ) : null}
      </div>

      <div className="topbar-right">
        <button
          type="button"
          className={`btn btn-ghost btn-sm${viewportActive ? ' is-active' : ''}`}
          onClick={props.onToggleViewport}
          aria-pressed={viewportActive}
          title="展开/收起实景视口（工作室 / 远程屏幕）"
          aria-label="展开/收起实景视口（工作室 / 远程屏幕）"
        >
          <Monitor size={15} />
        </button>
        <button
          type="button"
          className={`btn btn-ghost btn-sm${inspectorActive ? ' is-active' : ''}`}
          onClick={props.onToggleInspector}
          title={th ? '并排切换 Live Diff 面板 (⌘⇧D)' : '切换待办与审批面板'}
          aria-label={th ? '并排切换 Diff 面板' : '切换待办面板'}
        >
          <Columns2 size={15} />
        </button>

        {th && (
          <ExternalOpenMenu threadId={th.id} workspaceId={th.workspaceId} onToast={props.onToast} />
        )}

        {th && (
          <div ref={moreRef} className="menu-wrap">
            <button
              type="button"
              className={`btn btn-ghost btn-sm${moreOpen ? ' is-active' : ''}`}
              aria-label="更多操作"
              aria-expanded={moreOpen}
              onClick={() => setMoreOpen(v => !v)}
              title="工位更多操作与用量统计"
            >
              <MoreHorizontal size={15} />
            </button>
            {moreOpen && (
              <div className="dropdown-menu">
                {props.onPrecipitateThread && (
                  <button
                    type="button"
                    className="dropdown-item"
                    onClick={() => { setMoreOpen(false); props.onPrecipitateThread?.() }}
                  >
                    <span>沉淀为工作流配方</span>
                    <BookmarkPlus size={13} />
                  </button>
                )}
                <button
                  type="button"
                  className="dropdown-item"
                  onClick={() => { setMoreOpen(false); props.onOpenRace() }}
                >
                  <span>发起多路赛马</span>
                  <Zap size={13} />
                </button>
                <button
                  type="button"
                  className="dropdown-item"
                  onClick={() => { setMoreOpen(false); props.onOpenSwarms() }}
                >
                  <span>查看蜂群看板</span>
                  <Users size={13} />
                </button>
                {props.onOpenPersist && (
                  <button
                    type="button"
                    className="dropdown-item"
                    onClick={() => { setMoreOpen(false); props.onOpenPersist?.() }}
                  >
                    <span>配置持续验收</span>
                    <Repeat size={13} />
                  </button>
                )}
                <div className="dropdown-divider" />
                <div className="dropdown-meta mono tabular" title="当前工位累计用量">
                  <span>累计用量</span>
                  <span>{formatTokensTelemetry(th)}</span>
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </header>
  )
}
