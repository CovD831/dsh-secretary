/** 折叠态 52px 左侧图标轨（展开时与 ThreadSidebar 合一，绝不并列出现双左栏）。 */
import { Activity, Bell, MessageSquare, Moon, PanelLeftOpen, Plus, Settings, Sun } from 'lucide-react'

export interface AppRailProps {
  readonly appPage: 'workspace' | 'observability'
  readonly settingsOpen: boolean
  readonly focusDockOpen: boolean
  readonly focusBadgeCount: number
  readonly activeAgentsCount: number
  readonly theme: 'light' | 'dark'
  readonly onSelectWorkspace: () => void
  readonly onSelectObservability: () => void
  readonly onToggleFocus: () => void
  readonly onOpenSettings: () => void
  readonly onToggleTheme: () => void
  readonly onExpand?: () => void
  readonly onNewThread?: () => void
}

export function AppRail(props: AppRailProps) {
  const wsActive = props.appPage === 'workspace' && !props.settingsOpen && !props.focusDockOpen
  const obsActive = props.appPage === 'observability' && !props.settingsOpen
  const focusActive = props.appPage === 'workspace' && props.focusDockOpen && !props.settingsOpen
  const badgeText = props.focusBadgeCount > 99 ? '99+' : String(props.focusBadgeCount)

  return (
    <nav className="app-rail" aria-label="主导航">
      <div className="app-rail-group">
        {props.onExpand && (
          <button
            type="button"
            className="app-rail-btn"
            data-testid="rail-expand"
            aria-label="展开侧栏"
            title="展开侧栏 (⌘B)"
            onClick={props.onExpand}
          >
            <PanelLeftOpen size={17} />
          </button>
        )}

        {props.onNewThread && (
          <button
            type="button"
            className="app-rail-btn app-rail-new-btn"
            data-testid="rail-new"
            aria-label="新建对话"
            title="一键新建空白对话"
            onClick={props.onNewThread}
          >
            <Plus size={17} />
          </button>
        )}

        <button
          type="button"
          className={`app-rail-btn${wsActive ? ' is-active' : ''}`}
          data-testid="rail-workspace"
          aria-label="工作台"
          aria-current={wsActive ? 'page' : undefined}
          title="工作台（总秘与工位）"
          onClick={props.onSelectWorkspace}
        >
          <MessageSquare size={17} />
        </button>

        <button
          type="button"
          className={`app-rail-btn${obsActive ? ' is-active' : ''}`}
          data-testid="rail-observability"
          aria-label="态势与用量"
          aria-current={obsActive ? 'page' : undefined}
          title="态势与用量"
          onClick={props.onSelectObservability}
        >
          <Activity size={17} />
          {props.activeAgentsCount > 0 && <span className="rail-live-dot" aria-hidden="true" />}
        </button>

        <button
          type="button"
          className={`app-rail-btn${focusActive ? ' is-active' : ''}`}
          data-testid="rail-focus"
          aria-label="待处理"
          aria-pressed={focusActive}
          title="待处理与审批"
          onClick={props.onToggleFocus}
        >
          <Bell size={17} />
          {props.focusBadgeCount > 0 && <span className="rail-badge tabular">{badgeText}</span>}
        </button>
      </div>

      <div className="app-rail-group">
        <button
          type="button"
          className="app-rail-btn"
          data-testid="rail-theme"
          aria-label="切换主题"
          title={props.theme === 'dark' ? '切换浅色外观' : '切换深色外观'}
          onClick={props.onToggleTheme}
        >
          {props.theme === 'dark' ? <Sun size={16} /> : <Moon size={16} />}
        </button>

        <button
          type="button"
          className={`app-rail-btn${props.settingsOpen ? ' is-active' : ''}`}
          data-testid="rail-settings"
          aria-label="设置"
          aria-current={props.settingsOpen ? 'page' : undefined}
          title="设置 (⌘,)"
          onClick={props.onOpenSettings}
        >
          <Settings size={17} />
        </button>
      </div>
    </nav>
  )
}
