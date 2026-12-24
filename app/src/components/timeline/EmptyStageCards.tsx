import { FileText, FolderGit2, GitCompare, Layers, Pencil, Shield, ShieldAlert } from 'lucide-react'
import type { ComponentType } from 'react'

export interface StarterCardSpec {
  readonly id: string
  readonly tone: 'sage' | 'brass' | 'slate'
  readonly action: 'send' | 'edit'
  readonly label: string
  readonly desc: string
  readonly dest: string
  readonly text: string
}

export interface EmptyStageCardsProps {
  readonly mode: 'thread' | 'secretary'
  readonly onStarterPick?: (prompt: string) => void
  readonly onStarterSend?: (prompt: string) => void | Promise<void>
}

const ICONS: Record<string, ComponentType<{ readonly size?: number }>> = {
  'repo-map': FolderGit2,
  'recent-audit': GitCompare,
  'parallel-dispatch': Layers,
  'plan-first': FileText,
  'fix-error': ShieldAlert,
  'self-review': Shield,
}

export const SECRETARY_STARTERS: readonly StarterCardSpec[] = [
  {
    id: 'repo-map',
    tone: 'sage',
    action: 'send',
    label: '梳理项目结构',
    desc: '摸清核心目录、模块入口与关键数据流',
    dest: '只读探查 · 要点直接回传当前对话',
    text: '先只读梳理当前项目的核心目录、入口与数据流，用简洁要点汇报。',
  },
  {
    id: 'recent-audit',
    tone: 'brass',
    action: 'send',
    label: '排查最近改动',
    desc: '审阅近期代码变更与潜在边界风险',
    dest: '只读审阅 · 输出优先级建议清单',
    text: '帮我检查当前仓库最近的改动与潜在边界问题，列出优先级建议。',
  },
  {
    id: 'parallel-dispatch',
    tone: 'slate',
    action: 'edit',
    label: '拆解并行开发任务',
    desc: '描述目标，由总秘派发独立工位执行并验收',
    dest: '填入输入框 · 补充细节后派发工位',
    text: '帮我拆解并派发以下开发任务，完工并跑通验证后再汇报：',
  },
]

export const THREAD_STARTERS: readonly StarterCardSpec[] = [
  {
    id: 'plan-first',
    tone: 'sage',
    action: 'edit',
    label: '先列修改方案',
    desc: '只读定位受影响文件与验证命令，确认再改代码',
    dest: '填入输入框 · 补充模块名后开始探查',
    text: '先只读定位相关文件、调用点与验证命令，给出最小修改方案，等我确认再改代码：',
  },
  {
    id: 'fix-error',
    tone: 'brass',
    action: 'edit',
    label: '定位报错并补单测',
    desc: '贴入报错或失败现象，先建红绿单测再做最小修复',
    dest: '填入输入框 · 粘贴报错栈即刻排障',
    text: '定位下面这个报错的根因，先补可复现单测再做最小修复：\n',
  },
  {
    id: 'self-review',
    tone: 'slate',
    action: 'send',
    label: '自查当前工作区改动',
    desc: '核对未提交变更、边界条件与类型守卫',
    dest: '只读检查 · 结论汇总在当前工位',
    text: '只读检查当前工作区的未提交改动，核对边界条件、潜在回归与守卫项。',
  },
]

export function EmptyStageCards(props: EmptyStageCardsProps) {
  const cards = props.mode === 'secretary' ? SECRETARY_STARTERS : THREAD_STARTERS

  const handlePrimary = (s: StarterCardSpec) => {
    if (s.action === 'send') {
      void (props.onStarterSend ?? props.onStarterPick)?.(s.text)
      return
    }
    props.onStarterPick?.(s.text)
  }

  return (
    <div className="starter-grid starter-card-list">
      {cards.map((s) => {
        const Icon = ICONS[s.id] ?? FileText
        return (
          <div key={s.id} className="starter-card">
            <button
              type="button"
              className="starter-card-main"
              data-testid={`starter-run-${s.id}`}
              onClick={() => handlePrimary(s)}
            >
              <span className={`starter-card-ico is-${s.tone}`} aria-hidden="true">
                <Icon size={16} />
              </span>
              <span className="starter-card-body">
                <span className="starter-card-head">
                  <span className="starter-card-title">{s.label}</span>
                  {s.action === 'edit' && <span className="starter-card-mode">先编辑</span>}
                </span>
                <span className="starter-card-desc">{s.desc}</span>
                <span className="starter-card-dest">{s.dest}</span>
              </span>
            </button>
            {s.action === 'send' && (
              <button
                type="button"
                className="starter-card-edit"
                data-testid={`starter-edit-${s.id}`}
                title="先填入输入框编辑"
                aria-label={`先编辑「${s.label}」`}
                onClick={() => props.onStarterPick?.(s.text)}
              >
                <Pencil size={13} />
              </button>
            )}
          </div>
        )
      })}
    </div>
  )
}
