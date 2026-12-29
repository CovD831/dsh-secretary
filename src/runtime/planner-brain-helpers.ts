/** 深谋规划大脑只读提示词、结论压缩提取、引擎解析与只读工具装配辅助（<=150 行）。 */
import { existsSync } from 'node:fs'
import { defineTool, type ToolDefinition } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import { assembleMemoryPrompt, MEMORY_TRUTH_HIERARCHY_NOTICE, type MemoryFtsIndex } from '../memory/index.ts'
import type { Settings } from '../policy.ts'
import { probeHarnesses } from './cli-adapters/registry.ts'
import type { ConnectorGateway } from './connectors/gateway.ts'
import type { AssetsSummaryResponse } from './assets-summary.ts'
import type { ThreadRecord } from './direct-threads/types.ts'
import { buildPiPlannerReadonlyTools } from './planner-readonly-tools.ts'
import type { RulingManager } from './rulings.ts'
import type { SkillRegistry } from './skill-registry.ts'

export type BrainMode = 'fast' | 'plan'
export type PlannerEngine = 'agy' | 'claude' | 'pi'

export interface BrainStateSnapshot {
  readonly activeMode: BrainMode
  readonly planTopic?: string
  readonly activeEngine?: PlannerEngine
  readonly busy: boolean
}

export interface PlannerEscalationRequest {
  readonly topic: string
  readonly prompt: string
  readonly workspaceId?: string
}

export const PLANNER_SYSTEM = `${MEMORY_TRUTH_HIERARCHY_NOTICE}
你是老板的深谋规划大脑（Planner），运行在只读规划会话中。
1. 严格只读：你绝不修改文件、不跑写入命令、也不直接派发子工位执行（如需只读摸底，使用工作区树/读/检索、git 只读查询、asset_list、connector_read、memory_recall 或 skill_read；需要老板选型或确认风险时调 ask_boss，选项 <= 3 个）。
2. 目标明确：做架构推演、方案对比、边界核验与可验证实施计划；先给核心方案与权衡结论，再列清晰执行步骤、涉及文件与验收标准。
3. 严守真相边界：引用工作区状态或代码符号前先核对工具返回内容；缺失信息或未经验证的前提必须诚实标明「未验证」，严禁猜测凑数。`

export function extractPlannerConclusion(topic: string | undefined, reply: string): string {
  const clean = reply.replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
  if (!clean) return ''
  const prefix = `[深谋规划结论摘要${topic?.trim() ? `（${topic.trim().slice(0, 40)}）` : ''}]\n`
  const maxBody = Math.max(80, 800 - prefix.length)
  const paras = clean.split(/\n{2,}/).map(p => p.trim()).filter(Boolean)
  const hit = paras.find(p => /^(?:#+\s*)?(?:结论|方案|建议|核心结论|实施计划|总结)/.test(p))
  const chosen = hit && paras.indexOf(hit) >= 0 ? paras.slice(paras.indexOf(hit)).join('\n\n') : clean
  const clipped = chosen.length <= maxBody ? chosen : `${chosen.slice(0, maxBody - 1).trimEnd()}…`
  const combined = `${prefix}${clipped}`
  return combined.length <= 800 ? combined : `${combined.slice(0, 799)}…`
}

export async function resolvePlannerEngine(settings: Settings, hasProviders: boolean, homeDir?: string): Promise<PlannerEngine> {
  const explicit = settings.harnesses?.defaults?.planner
  if (explicit === 'pi') return 'pi'
  const probes = await probeHarnesses(settings.harnesses?.overrides, { hasProviders, ttlMs: 60_000, ...(homeDir ? { homeDir } : {}) }).catch(() => [])
  const isReady = (id: 'agy' | 'claude') => probes.some(p => p.id === id && p.readiness === 'ready')
  if (explicit === 'agy' || explicit === 'claude') return isReady(explicit) ? explicit : 'pi'
  if (settings.harnesses?.overrides?.agy?.enabled !== false && isReady('agy')) return 'agy'
  return 'pi'
}

export function resolvePlannerWorkDir(settings: Settings, workspaceId: string | undefined, stateDir: string): { readonly workDir: string; readonly workspaceId?: string } {
  const wss = settings.workspaces
  const hit = (workspaceId ? wss.find(w => w.id === workspaceId) : undefined) ?? (wss.length === 1 ? wss[0] : undefined)
  if (hit && existsSync(hit.repository)) return { workDir: hit.repository, workspaceId: hit.id }
  return { workDir: stateDir, ...(hit ? { workspaceId: hit.id } : {}) }
}

export function buildPlannerThreadRecord(engine: 'agy' | 'claude', workDir: string, workspaceId: string | undefined, nowIso: string): ThreadRecord {
  return {
    id: `secretary-planner-${engine}`, title: '深谋规划大脑', ...(workspaceId ? { workspaceId } : {}),
    workDir, harness: engine, editMode: 'in-place', status: 'idle', canSteer: false, createdAt: nowIso, updatedAt: nowIso,
  }
}

export function buildPlannerPiTools(deps: {
  readonly stateDir: string
  readonly memoryDir: string
  readonly ftsIndex: MemoryFtsIndex
  readonly rulings: RulingManager
  readonly getSettings: () => Settings
  readonly connectors?: ConnectorGateway
  readonly skills?: SkillRegistry
  readonly getAssetsSummary?: () => AssetsSummaryResponse
  readonly extraWebTools?: readonly ToolDefinition[]
  readonly appendFeed: (entry: { readonly id: string; readonly at: string; readonly role: 'secretary'; readonly kind: 'ruling'; readonly text: string; readonly rulingId: string; readonly meta: Record<string, unknown> }) => unknown
  readonly now: () => Date
  readonly getActiveWorkDir: () => string
}): ToolDefinition[] {
  const roTools = buildPiPlannerReadonlyTools({
    stateDir: deps.stateDir, getWorkspaces: () => deps.getSettings().workspaces,
    connectors: deps.connectors, getAssetsSummary: deps.getAssetsSummary,
  })
  const recallTool = defineTool({
    name: 'memory_recall', label: 'Memory Recall', description: '只读检索 M1–M6 持久化记忆。',
    parameters: Type.Object({ query: Type.String() }),
    annotations: { readOnlyHint: true },
    execute: async (_id, params) => {
      const res = await assembleMemoryPrompt({ dir: deps.memoryDir, caller: { role: 'secretary', maxClearance: 'private' }, query: params.query, ftsIndex: deps.ftsIndex, now: deps.now() })
      return { content: [{ type: 'text', text: res.text || '未检索到相关记忆' }], details: { count: res.retrievedEntries.length } }
    },
  }) as unknown as ToolDefinition
  const skillTool = defineTool({
    name: 'skill_read', label: 'Skill Read', description: '按名称只读拉取已启用的本地 Skill 全文。',
    parameters: Type.Object({ name: Type.String() }),
    annotations: { readOnlyHint: true },
    execute: async (_id, params) => {
      const r = deps.skills ? deps.skills.readSkillContent(params.name, deps.getActiveWorkDir()) : { ok: false, error: 'Skill 注册表未就绪' }
      return { content: [{ type: 'text', text: JSON.stringify(r) }], details: r }
    },
  }) as unknown as ToolDefinition
  const askTool = defineTool({
    name: 'ask_boss', label: 'Ask Boss', description: '向老板发起带选项的结构化决策卡（<= 3 项）。',
    parameters: Type.Object({ question: Type.String(), options: Type.Array(Type.Object({ id: Type.String(), label: Type.String(), consequence: Type.String(), recommended: Type.Optional(Type.Boolean()) })) }),
    execute: async (_id, params) => {
      const item = deps.rulings.enqueueQuestion({ question: params.question, options: params.options.slice(0, 3) })
      deps.appendFeed({ id: `ask-${item.id}`, at: item.createdAt, role: 'secretary', kind: 'ruling', text: item.question, rulingId: item.id, meta: { options: item.options } })
      return { content: [{ type: 'text', text: JSON.stringify({ rulingId: item.id, status: item.status }) }], details: item }
    },
  }) as unknown as ToolDefinition
  const safeWeb = (deps.extraWebTools ?? []).filter(t => t.name === 'web_search' || t.name === 'web_fetch')
  return [...roTools, recallTool, skillTool, askTool, ...safeWeb]
}
