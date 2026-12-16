/** 极简上下文顶栏（44px）：左栏开关、实时连接点、多机切换胶囊、当前上下文标题与视图操作。 */
import { Bell, BookmarkPlus, GitCompare, Inbox, Laptop, PanelLeft, Users, Workflow } from 'lucide-react'
import type { ConnState } from '../lib/sse'
import type { ThreadRecord } from '../types'
import type { DockTabId } from './dock/DiffDock'
import { ExternalOpenMenu } from './dock/ExternalOpenMenu'

export function Topbar(props: {
  readonly conn: ConnState
  readonly activeThread?: ThreadRecord
  readonly toast: string
  readonly dockOpen: boolean
  readonly dockTab: DockTabId
  readonly attentionTasksCount: number
  readonly runningTasksCount: number
  readonly queuedTasksCount: number
  readonly totalTasksCount: number
  readonly focusBadgeCount: number
  readonly activeWorkflowsCount: number
  readonly activeSwarmsCount: number
  readonly fleetLabel: string
  readonly fleetCount: number
  readonly onOpenFleet: () => void
  readonly onToggleSidebar: () => void
  readonly onOpenDock: (tab: DockTabId) => void
  readonly onPrecipitateThread?: () => void
  readonly onToast: (msg: string) => void
}) {
  const badgeCount = props.attentionTasksCount > 0 ? props.attentionTasksCount : props.runningTasksCount
  const badgeTone = props.attentionTasksCount > 0 ? 'pill-rust' : 'pill-brass'

  return (
    <header className="topbar">
      <div className="topbar-group">
        <button type="button" className="btn btn-ghost btn-sm" onClick={props.onToggleSidebar} title="展开/收起左栏 (⌘B)">
          <PanelLeft size={15} />
        </button>
        <span
          className={`conn-dot ${props.conn === 'open' ? 'is-open' : props.conn === 'connecting' ? 'is-warn' : 'is-err'}`}
          title={`实时流: ${props.conn}`}
        />
        <button
          type="button"
          className="btn btn-ghost btn-xs fleet-pill"
          aria-label="切换操控设备"
          title="切换或添加远程电脑"
          onClick={props.onOpenFleet}
        >
          <Laptop size={13} />
          <span className="fleet-pill-name">{props.fleetLabel}</span>
          {props.fleetCount > 1 && <span className="pill pill-brass tabular">{props.fleetCount}</span>}
        </button>
        <div className="topbar-title-wrap">
          <span className="topbar-title">{props.activeThread ? props.activeThread.title : '总秘频道'}</span>
          {props.activeThread && (
            <span className="pill mono">
              {props.activeThread.harness}{props.activeThread.model ? ` · ${props.activeThread.model}` : ''}
            </span>
          )}
          {props.activeThread?.branch && <span className="pill pill-slate mono">{props.activeThread.branch}</span>}
          {props.activeThread?.diffStat && (props.activeThread.diffStat.additions > 0 || props.activeThread.diffStat.deletions > 0) && (
            <span className="diff-stat-chip mono">
              <span className="diff-stat-add">+{props.activeThread.diffStat.additions}</span>
              <span className="diff-stat-del">-{props.activeThread.diffStat.deletions}</span>
            </span>
          )}
          {props.activeThread?.tokens && props.activeThread.tokens.total > 0 && (
            <span className="pill mono tabular">
              {props.activeThread.tokens.total >= 1000
                ? `${(props.activeThread.tokens.total / 1000).toFixed(1)}k`
                : props.activeThread.tokens.total} tok
              {typeof props.activeThread.costTotal === 'number' && props.activeThread.costTotal > 0
                ? ` · $${props.activeThread.costTotal.toFixed(2)}`
                : ''}
            </span>
          )}
          {props.toast && <span className="pill pill-brass">{props.toast}</span>}
        </div>
      </div>

      <div className="topbar-group">
        {props.activeThread && (
          <ExternalOpenMenu threadId={props.activeThread.id} workspaceId={props.activeThread.workspaceId} onToast={props.onToast} />
        )}
        {props.activeThread && props.onPrecipitateThread && (
          <button type="button" className="btn btn-ghost btn-sm" onClick={props.onPrecipitateThread} title="把当前工位流程沉淀为可复用 /xxx 工作流配方">
            <BookmarkPlus size={14} /> 沉淀
          </button>
        )}
        {props.activeThread && (
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => props.onOpenDock('diff')}
            title="配置或查看持续交付与自动验收 (/persist)"
          >
            {props.activeThread.status === 'resting' ? (
              <span className="pill pill-slate">休眠中</span>
            ) : props.activeThread.persistent?.enabled ? (
              <span className="pill pill-brass mono tabular">
                ∞ {props.activeThread.persistent.round}/{props.activeThread.persistent.maxRounds}
              </span>
            ) : (
              '∞ 持续'
            )}
          </button>
        )}
        {props.activeThread && (
          <button
            type="button"
            className={`btn btn-ghost btn-sm${props.dockOpen && props.dockTab === 'diff' ? ' is-active' : ''}`}
            onClick={() => props.onOpenDock('diff')}
            title="Live Diff 审阅 (⌘⇧D)"
          >
            <GitCompare size={14} /> 审 Diff
          </button>
        )}
        <button
          type="button"
          className={`btn btn-ghost btn-sm${props.dockOpen && props.dockTab === 'focus' ? ' is-active' : ''}`}
          onClick={() => props.onOpenDock('focus')}
          title="查看待拍板审批、追踪事项与待处理子会话"
        >
          <Bell size={14} /> 需我关注
          {props.focusBadgeCount > 0 && <span className="pill pill-rust tabular">{props.focusBadgeCount}</span>}
        </button>
        <button
          type="button"
          className={`btn btn-ghost btn-sm${props.dockOpen && props.dockTab === 'swarms' ? ' is-active' : ''}`}
          onClick={() => props.onOpenDock('swarms')}
          title="查看原生蜂群共享看板与成员花名册"
        >
          <Users size={14} /> 蜂群
          {props.activeSwarmsCount > 0 && <span className="pill pill-brass tabular">{props.activeSwarmsCount}</span>}
        </button>
        <button
          type="button"
          className={`btn btn-ghost btn-sm${props.dockOpen && props.dockTab === 'workflows' ? ' is-active' : ''}`}
          onClick={() => props.onOpenDock('workflows')}
          title="查看多 AI 协同工作流进度与 Gate 拍板"
        >
          <Workflow size={14} /> 流水线
          {props.activeWorkflowsCount > 0 && <span className="pill pill-brass tabular">{props.activeWorkflowsCount}</span>}
        </button>
        <button
          type="button"
          className={`btn btn-ghost btn-sm${props.dockOpen && props.dockTab === 'tasks' ? ' is-active' : ''}`}
          onClick={() => props.onOpenDock('tasks')}
          title="查看后台任务简报、报告与无损轨迹"
        >
          <Inbox size={14} /> 后台工作
          {badgeCount > 0 ? (
            <span className={`pill ${badgeTone} tabular`}>{badgeCount}</span>
          ) : props.queuedTasksCount === 0 && props.totalTasksCount > 0 ? (
            <span className="muted mono">{props.totalTasksCount}</span>
          ) : null}
          {props.queuedTasksCount > 0 && <span className="pill pill-slate tabular">排队 {props.queuedTasksCount}</span>}
        </button>
      </div>
    </header>
  )
}
