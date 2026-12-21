import type { WorkflowRecipe } from '../../types.ts'

export interface SlashSkillItem {
  readonly name: string
  readonly description?: string
  readonly source: string
  readonly enabled: boolean
}

/** Rich Composer 快捷命令与执行器切换定义。 */
export interface PopoverOption {
  readonly key: string
  readonly label: string
  readonly hint: string
  readonly value: string
}

export const SLASH_COMMANDS: readonly PopoverOption[] = [
  { key: '/diff', label: '/diff', hint: '展开右侧 Live Diff 审阅面板', value: '/diff' },
  { key: '/persist', label: '/persist', hint: '配置当前工位持续交付与自动验收', value: '/persist' },
  { key: '/review', label: '/review', hint: '请当前工位先做一轮全面代码与风险复核', value: '/review' },
  { key: '/handoff', label: '/handoff <harness>', hint: '带上下文交接给另一执行器（如 /handoff claude）', value: '/handoff ' },
  { key: '/race', label: '/race <任务>', hint: '开启多执行器平行赛马并对比 Diff 择优合入', value: '/race ' },
  { key: '/swarm', label: '/swarm <目标>', hint: '组建原生多 Agent 蜂群并开启共享 #seq 看板', value: '/swarm ' },
  { key: '/plan', label: '/plan', hint: '先输出变更计划与受影响文件，不要立即改动', value: '/plan ' },
  { key: '/clear', label: '/clear', hint: '归档并开启新上下文（总秘频道）', value: '/clear' },
]

export function matchSlashCommands(
  query: string,
  workflows?: readonly WorkflowRecipe[],
  skills?: readonly SlashSkillItem[],
): PopoverOption[] {
  const recipeOpts: PopoverOption[] = (workflows ?? []).map(r => ({
    key: `/${r.id}`, label: `/${r.id} <任务>`, hint: r.name, value: `/${r.id} `,
  }))
  const taken = new Set([...recipeOpts, ...SLASH_COMMANDS].map(o => o.key))
  const skillOpts: PopoverOption[] = (skills ?? [])
    .filter(s => s.enabled && !taken.has(`/${s.name}`) && !taken.has(`/skill:${s.name}`))
    .map(s => {
      const desc = s.description?.trim()
      const shortDesc = desc ? (desc.length > 36 ? `${desc.slice(0, 35)}…` : desc) : s.source
      return {
        key: `/skill:${s.name}`,
        label: `/skill:${s.name}`,
        hint: `技能 · ${shortDesc}`,
        value: `/skill:${s.name} `,
      }
    })
  const q = query.trim().toLowerCase()
  return [...recipeOpts, ...SLASH_COMMANDS, ...skillOpts].filter(c => {
    if (!q) return true
    return c.key.slice(1).toLowerCase().startsWith(q)
      || (c.key.startsWith('/skill:') && c.key.slice(7).toLowerCase().includes(q))
  })
}

export const HASH_HARNESSES: readonly PopoverOption[] = [
  { key: '#pi', label: '#pi', hint: '切换到 Pi 内置（支持实时插队）', value: 'pi' },
  { key: '#claude', label: '#claude', hint: '交接给 Claude Code 双向长会话', value: 'claude' },
  { key: '#codex', label: '#codex', hint: '交接给 Codex CLI', value: 'codex' },
  { key: '#mcode', label: '#mcode', hint: '交接给 MiniMax Code (mcode) ACP', value: 'mcode' },
  { key: '#omp', label: '#omp', hint: '交接给 Oh My Pi (omp) ACP', value: 'omp' },
  { key: '#opencode', label: '#opencode', hint: '交接给 OpenCode ACP', value: 'opencode' },
  { key: '#gemini', label: '#gemini', hint: '交接给 Gemini CLI ACP', value: 'gemini' },
  { key: '#secretary', label: '#secretary', hint: '切回置顶总秘频道', value: 'secretary' },
]
