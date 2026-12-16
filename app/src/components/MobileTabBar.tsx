/** < 768px 移动端单手拇指底栏（5 个核心工作区切换标签 + 安全区适配）。 */
import { Bell, GitCompare, Layers, MessageSquare, Users } from 'lucide-react'

export type MobilePane = 'threads' | 'chat' | 'diff' | 'swarms' | 'focus'

interface MobileTabBarProps {
  readonly activePane: MobilePane
  readonly hasActiveThread: boolean
  readonly focusBadgeCount: number
  readonly activeSwarmsCount: number
  readonly onSelectPane: (pane: MobilePane) => void
}

export function MobileTabBar(props: MobileTabBarProps) {
  const tabs: Array<{
    readonly id: MobilePane
    readonly label: string
    readonly title: string
    readonly icon: typeof Layers
    readonly badge?: number
    readonly badgeTone?: 'rust' | 'brass'
  }> = [
    { id: 'threads', label: '工位', title: '总秘与直连工位', icon: Layers },
    { id: 'chat', label: '对话', title: '当前对话时间线', icon: MessageSquare },
    { id: 'diff', label: '审码', title: props.hasActiveThread ? 'Diff 审查' : '后台工作', icon: GitCompare },
    { id: 'swarms', label: '蜂群', title: '多 Agent 蜂群看板', icon: Users, badge: props.activeSwarmsCount, badgeTone: 'brass' },
    { id: 'focus', label: '关注', title: '需我关注与审批', icon: Bell, badge: props.focusBadgeCount, badgeTone: 'rust' },
  ]

  return (
    <nav className="mobile-tabbar" aria-label="移动端单手导航">
      {tabs.map(tab => {
        const Icon = tab.icon
        const active = props.activePane === tab.id
        const count = tab.badge ?? 0
        return (
          <button
            key={tab.id}
            type="button"
            className={`mobile-tab-btn${active ? ' is-active' : ''}`}
            aria-current={active ? 'page' : undefined}
            title={tab.title}
            onClick={() => props.onSelectPane(tab.id)}
          >
            <span className="mobile-tab-icon-wrap">
              <Icon size={18} />
              {count > 0 && (
                <span className={`mobile-tab-badge tabular${tab.badgeTone === 'brass' ? ' is-brass' : ''}`}>
                  {count > 99 ? '99+' : count}
                </span>
              )}
            </span>
            <span className="mobile-tab-label">{tab.label}</span>
          </button>
        )
      })}
    </nav>
  )
}
