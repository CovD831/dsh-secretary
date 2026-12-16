/** 成熟桌面工作台风格左栏（Linear / Codex / Paseo 一脉相承）：无框降噪行、置顶主频道与后台工作入口、按工作区聚合直连工位、固定底部治理坞。 */
import { Archive, Bell, BookOpen, Bot, Command, FolderGit2, GitBranch, History, Inbox, LogOut, Moon, Plus, Settings as SettingsIcon, Shield, Smartphone, Sun, Trash2, Users } from 'lucide-react'
import { memo, useState } from 'react'
import { stripInlineMarkdown } from '../../lib/summary-cleaner'
import type { ThreadRecord, WorkspaceDef } from '../../types'

import type { DockTabId } from '../dock/DiffDock'
import type { GovTabId } from '../governance/GovernanceModal'

interface ThreadSidebarProps {
  readonly collapsed: boolean
  readonly activeId: string
  readonly dockOpen: boolean
  readonly dockTab: DockTabId
  readonly theme: 'light' | 'dark'
  readonly threads: readonly ThreadRecord[]
  readonly workspaces: readonly WorkspaceDef[]
  readonly pendingRulingsCount: number
  readonly focusBadgeCount: number
  readonly attentionTasksCount: number
  readonly runningTasksCount: number
  readonly queuedTasksCount: number
  readonly totalTasksCount: number
  readonly secretaryBusy: boolean
  readonly onSelect: (id: string) => void
  readonly onOpenFocus: () => void
  readonly onOpenTasks: () => void
  readonly onOpenNew: (workspaceId?: string) => void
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

function formatBranch(branch: string): string {
  const clean = branch.replace(/^sec\//, '')
  return clean.length > 18 ? `${clean.slice(0, 17)}…` : clean
}

function formatCompactTokens(total: number): string {
  return total >= 1000 ? `${(total / 1000).toFixed(1)}k` : String(total)
}

function dotClass(status: ThreadRecord['status']): string {
  if (status === 'running') return 'pulse-dot is-running'
  if (status === 'waiting_approval') return 'pulse-dot is-approval'
  if (status === 'resting') return 'pulse-dot is-resting'
  if (status === 'error') return 'pulse-dot is-error'
  return 'pulse-dot is-idle'
}

export const ThreadSidebar = memo(function ThreadSidebar(props: ThreadSidebarProps) {
  const [armedDelete, setArmedDelete] = useState<string | null>(null)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [draftTitle, setDraftTitle] = useState('')
  const grouped = new Map<string, ThreadRecord[]>()

  for (const ws of props.workspaces) grouped.set(ws.id, [])
  for (const th of props.threads) {
    const key = th.workspaceId ?? '__unassigned__'
    const bucket = grouped.get(key) ?? []
    bucket.push(th)
    grouped.set(key, bucket)
  }

  return (
    <aside className={`sidebar${props.collapsed ? ' is-collapsed' : ''}`} aria-label="工作台导航与直连工位">
      <div className="sidebar-actions">
        <button type="button" className="btn btn-primary btn-sm btn-grow" onClick={() => props.onOpenNew()}>
          <Plus size={14} /> 新建工位
        </button>
        <button type="button" className="btn btn-ghost btn-sm" onClick={props.onOpenRace} title="发起多执行器平行赛马">
          ⚡ 赛马
        </button>
        <button type="button" className="btn btn-ghost btn-sm" onClick={props.onOpenSwarm} title="组建原生多 Agent 蜂群">
          <Users size={13} /> 蜂群
        </button>
        <button type="button" className="btn btn-ghost btn-sm" onClick={props.onOpenImport} title="导入本机 Claude / Codex 历史会话">
          <History size={14} /> 导入
        </button>
      </div>

      <div className="sidebar-scroll">
        <div className="sidebar-section">
          <button
            type="button"
            className={`nav-row${props.activeId === 'secretary' ? ' is-active' : ''}`}
            onClick={() => props.onSelect('secretary')}
          >
            <div className="nav-row-top">
              <span className="nav-row-title">
                <span className={`pulse-dot ${props.secretaryBusy ? 'is-running' : 'is-idle'}`} />
                <Bot size={14} /> 总秘频道
              </span>
              {props.pendingRulingsCount > 0 && <span className="pill pill-rust tabular">待裁 {props.pendingRulingsCount}</span>}
            </div>
          </button>

          <button
            type="button"
            className={`nav-row${props.dockOpen && props.dockTab === 'focus' ? ' is-active' : ''}`}
            onClick={props.onOpenFocus}
          >
            <div className="nav-row-top">
              <span className="nav-row-title">
                <Bell size={14} /> 需我关注
              </span>
              {props.focusBadgeCount > 0
                ? <span className="pill pill-rust tabular">{props.focusBadgeCount}</span>
                : <span className="muted mono">0</span>}
            </div>
          </button>

          <button
            type="button"
            className={`nav-row${props.dockOpen && props.dockTab === 'tasks' ? ' is-active' : ''}`}
            onClick={props.onOpenTasks}
          >
            <div className="nav-row-top">
              <span className="nav-row-title">
                <Inbox size={14} /> 后台工作
              </span>
              <span className="topbar-group">
                {props.attentionTasksCount > 0 && <span className="pill pill-rust tabular">{props.attentionTasksCount} 需处理</span>}
                {props.runningTasksCount > 0 && <span className="pill pill-brass tabular">{props.runningTasksCount} 运行</span>}
                {props.queuedTasksCount > 0 && <span className="pill pill-slate tabular">{props.queuedTasksCount} 排队</span>}
                {props.attentionTasksCount === 0 && props.runningTasksCount === 0 && props.queuedTasksCount === 0 && (
                  <span className="muted mono">{props.totalTasksCount}</span>
                )}
              </span>
            </div>
          </button>
        </div>

        <div className="sidebar-divider" />

        {[...grouped.entries()].map(([wsKey, list]) => {
          if (wsKey === '__unassigned__' && list.length === 0) return null
          const label = wsKey === '__unassigned__' ? '其他目录' : wsKey
          return (
            <div key={wsKey} className="sidebar-section">
              <div className="sidebar-group-label">
                <span className="topbar-group"><FolderGit2 size={12} /> {label}</span>
                <span className="topbar-group">
                  <span className="mono">{list.length}</span>
                  {wsKey !== '__unassigned__' && (
                    <button
                      type="button"
                      className="btn btn-ghost btn-xs sidebar-group-add"
                      title={`在 ${label} 中新建工位`}
                      onClick={() => props.onOpenNew(wsKey)}
                    >
                      <Plus size={12} />
                    </button>
                  )}
                </span>
              </div>
              {list.length === 0 && (
                <div className="sidebar-empty-hint">暂无活跃工位</div>
              )}
              {list.map(th => {
                const isArmed = armedDelete === th.id
                return (
                  <div key={th.id} className={`nav-row${props.activeId === th.id ? ' is-active' : ''}`}>
                    <div className="nav-row-top">
                      {editingId === th.id ? (
                        <input
                          className="nav-rename-input"
                          autoFocus
                          value={draftTitle}
                          onChange={e => setDraftTitle(e.target.value)}
                          onKeyDown={e => {
                            if (e.key === 'Enter') {
                              e.preventDefault()
                              const next = draftTitle.trim()
                              if (next && next !== th.title) props.onRename?.(th.id, next)
                              setEditingId(null)
                            } else if (e.key === 'Escape') {
                              e.preventDefault()
                              setEditingId(null)
                            }
                          }}
                          onBlur={() => setEditingId(null)}
                        />
                      ) : (
                        <button
                          type="button"
                          className="nav-row-main"
                          title={th.title}
                          onClick={() => props.onSelect(th.id)}
                          onDoubleClick={() => { setEditingId(th.id); setDraftTitle(th.title) }}
                        >
                          <span className={dotClass(th.status)} />
                          <span className="nav-row-title-text">{th.title}</span>
                        </button>
                      )}
                      <span className={`nav-row-actions${isArmed ? ' is-visible' : ''}`}>
                        <button type="button" className="btn btn-ghost btn-xs" title="归档" onClick={() => props.onArchive(th.id)}>
                          <Archive size={12} />
                        </button>
                        <button
                          type="button"
                          className={`btn btn-xs ${isArmed ? 'btn-danger' : 'btn-ghost'}`}
                          title={isArmed ? '再次点击确认删除' : '删除线程'}
                          onClick={() => {
                            if (isArmed) { setArmedDelete(null); props.onDelete(th.id) }
                            else setArmedDelete(th.id)
                          }}
                          onBlur={() => { if (isArmed) setArmedDelete(null) }}
                        >
                          {isArmed ? '确认?' : <Trash2 size={12} />}
                        </button>
                      </span>
                    </div>
                    <div className="nav-row-meta" onClick={() => props.onSelect(th.id)}>
                      <span className="mono">{th.harness}</span>
                      {th.swarm && (
                        <span className="pill pill-brass" title={`蜂群角色: ${th.swarm.role}`}>
                          蜂群 @{th.swarm.memberName}
                        </span>
                      )}
                      {th.race && (
                        <span className={`pill ${th.race.outcome === 'winner' ? 'pill-sage' : th.race.outcome === 'discarded' ? 'pill-rust' : 'pill-brass'}`}>
                          {th.race.outcome === 'winner' ? '胜出' : th.race.outcome === 'discarded' ? '已淘汰' : '赛马'}
                        </span>
                      )}
                      {th.status === 'resting' && <span className="pill pill-slate">休眠</span>}
                      {th.status !== 'resting' && th.persistent?.enabled && (
                        <span className="pill pill-brass mono tabular">∞ {th.persistent.round}/{th.persistent.maxRounds}</span>
                      )}
                      {th.lastReport?.origin === 'secretary' && <span className="pill pill-sage">总秘</span>}
                      {th.lastReport?.needsBoss && <span className="pill pill-rust">待拍板</span>}
                      {(th.queuedMessages?.length ?? 0) > 0 && <span className="pill pill-slate tabular">排队 {th.queuedMessages!.length}</span>}
                      {th.editMode === 'worktree' && th.branch && (
                        <span className="mono" title={th.branch}><GitBranch size={10} /> {formatBranch(th.branch)}</span>
                      )}
                      {th.diffStat && (th.diffStat.additions > 0 || th.diffStat.deletions > 0) && (
                        <span className="diff-stat-chip mono">
                          <span className="diff-stat-add">+{th.diffStat.additions}</span>
                          <span className="diff-stat-del">-{th.diffStat.deletions}</span>
                        </span>
                      )}
                      {th.tokens && th.tokens.total > 0 && (
                        <span className="mono muted tabular">
                          {formatCompactTokens(th.tokens.total)}
                          {typeof th.costTotal === 'number' && th.costTotal > 0 ? ` · $${th.costTotal.toFixed(2)}` : ''}
                        </span>
                      )}
                      {th.importedFrom && <span className="pill pill-slate">已接管</span>}
                    </div>
                    {th.lastReport?.brief && (
                      <div className="nav-row-brief" title={stripInlineMarkdown(th.lastReport.brief)} onClick={() => props.onSelect(th.id)}>
                        {stripInlineMarkdown(th.lastReport.brief)}
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          )
        })}
      </div>

      <footer className="sidebar-footer">
        <div className="sidebar-footer-nav">
          <button type="button" className="btn btn-ghost btn-xs" onClick={() => props.onOpenGov('recipes')} title="工作流配方与护栏规则">
            <Shield size={13} /> 工作流
          </button>
          <button type="button" className="btn btn-ghost btn-xs" onClick={() => props.onOpenGov('memory')} title="M1–M6 长期记忆">
            <BookOpen size={13} /> 记忆
          </button>
          <button type="button" className="btn btn-ghost btn-xs" onClick={() => props.onOpenGov('settings')} title="模型、工作区与系统设置">
            <SettingsIcon size={13} /> 设置
          </button>
        </div>
        <div className="sidebar-footer-util">
          <button type="button" className="btn btn-ghost btn-xs btn-grow sidebar-cmdk-btn" onClick={props.onOpenCmdK} title="快速搜索与跳转 (⌘K)">
            <Command size={12} /> 快速跳转
            <span className="mono muted">⌘K</span>
          </button>
          {props.isLoopback !== false && props.onOpenMobilePair ? (
            <button type="button" className="btn btn-ghost btn-xs" onClick={props.onOpenMobilePair} title="手机端扫码配对与设备管理">
              <Smartphone size={13} /> 手机
            </button>
          ) : props.onMobileLogout ? (
            <button type="button" className="btn btn-ghost btn-xs" onClick={props.onMobileLogout} title="断开此手机连接">
              <LogOut size={13} /> 断开此手机
            </button>
          ) : null}
          <button type="button" className="btn btn-ghost btn-xs" onClick={props.onToggleTheme} title="切换日间/夜灯主题">
            {props.theme === 'dark' ? <Sun size={13} /> : <Moon size={13} />}
          </button>
        </div>
      </footer>
    </aside>
  )
})
