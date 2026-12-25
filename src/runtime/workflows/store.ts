/** 工作流配方磁盘真源（<stateDir>/workflows/*.json）、3 条内置配方、SQLite 运行索引与「跑通即沉淀」草稿抽取。 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { StateStore } from '../../storage/state-store.ts'
import type { ThreadRecord, ThreadTimelineItem } from '../direct-threads/types.ts'
import {
  WORKFLOW_ID_RE, WorkflowRecipeSchema,
  type WorkflowRecipe, type WorkflowRecipeInput, type WorkflowRunRecord, type WorkflowStep,
} from './types.ts'

export const BUILTIN_WORKFLOW_RECIPES: readonly WorkflowRecipe[] = [
  {
    id: 'ideate-ship',
    name: '发散 → 审校 Spec → 拍板 → 实现 → 异构验收',
    description: '高配多 AI 接力：发散位提出 3 个差异化方案，主帅位对照代码收敛唯一 Spec（降级同源自动折叠），你一键拍板后交由执行位隔离 Worktree 实现并异构复核。',
    builtin: true,
    steps: [
      {
        kind: 'agent', id: 'ideate', label: '发散方案', profile: 'ideator', mode: 'readonly',
        prompt: '针对以下需求做发散思考，给出 2–3 个真正差异化的技术方案（含核心思路、收益与主要风险，每方案 ≤ 6 行）：\n\n{{input}}',
      },
      {
        kind: 'agent', id: 'spec', label: '主帅审校收敛 Spec', profile: 'lead', mode: 'readonly',
        skipIfSameTargetAs: 'ideate',
        prompt: '对照当前仓库真实代码审校以下发散方案，砍掉脱离代码现状的方案，收敛出唯一可执行 Spec（精确文件路径、改动边界、关键风险与定向验证命令）：\n\n原始需求：\n{{input}}\n\n发散方案：\n{{steps.ideate.output}}',
      },
      {
        kind: 'gate', id: 'approve_spec', label: '老板拍板 Spec', showStepOutput: 'spec',
        question: '请确认上述收敛方案（可附修改意见），放行后将在隔离 Worktree 启动编码实现',
      },
      {
        kind: 'agent', id: 'implement', label: 'Worktree 编码实现', profile: 'executor', mode: 'coding', editMode: 'worktree',
        prompt: '严格按以下已拍板 Spec 实现并运行定向验证，不要偏离改动边界：\n\n原始需求：{{input}}\n\n收敛 Spec：\n{{steps.spec.output}}\n\n老板补充意见：{{gate.approve_spec.note}}',
      },
      {
        kind: 'agent', id: 'review', label: '异构代码复核', profile: 'reviewer', mode: 'readonly',
        cwdFromStep: 'implement', skipIfSameTargetAs: 'implement',
        prompt: '对刚才在隔离工作区完成的编码改动做独立复核，结合当前工作区真实代码与下方 git diff 指出边界 Bug、回归风险与遗漏测试：\n\nSpec：\n{{steps.spec.output}}\n\n实际改动文件：\n{{steps.implement.files}}\n\n真实 git diff：\n{{steps.implement.diff}}\n\n实现交付摘要：\n{{steps.implement.output}}',
      },
    ],
  },
  {
    id: 'council',
    name: '多 AI 并行会诊',
    description: '主帅、发散位、执行位三路并发只读分析同一难题，最后由主帅汇总「共识 / 分歧 / 最硬反例 / 建议」。',
    builtin: true,
    steps: [
      {
        kind: 'parallel', id: 'panel', label: '三路并行会诊',
        branches: [
          { id: 'lead', label: '主帅视角', profile: 'lead', mode: 'readonly', prompt: '从架构边界与工程经济学独立分析以下问题并给出最硬反例：\n\n{{input}}' },
          { id: 'ideator', label: '发散视角', profile: 'ideator', mode: 'readonly', prompt: '从非常规替代方案与长期演进视角独立分析以下问题：\n\n{{input}}' },
          { id: 'executor', label: '落地视角', profile: 'executor', mode: 'readonly', prompt: '从具体代码实现复杂度、边界坑与测试验证成本独立分析以下问题：\n\n{{input}}' },
        ],
      },
      {
        kind: 'agent', id: 'synthesize', label: '收敛对照结论', profile: 'lead', mode: 'readonly',
        prompt: '综合三路会诊意见，按「核心共识 / 关键分歧 / 最硬反例 / 推荐下一步」输出精炼决策卡：\n\n原始问题：{{input}}\n\n各方意见：\n{{steps.panel.output}}',
      },
    ],
  },
  {
    id: 'google-ops',
    name: 'Google Flow / Colab 生态作业',
    description: '先只读核查 Flow 积分 / Colab 算力余额并出操作清单，经老板显式拍板确认费用后再执行。',
    builtin: true,
    steps: [
      {
        kind: 'agent', id: 'plan_ops', label: '核查余额与起草命令', profile: 'ideator', mode: 'readonly',
        capabilities: ['gflow', 'colab'],
        prompt: '先用只读命令核查本机 gflow 积分（`gflow credits`）或 Colab 状态（`colab-kit status`），再针对以下需求列出精确待执行命令、预估积分/GPU 开销与产物保存路径（严禁在本步骤直接扣费或租卡）：\n\n{{input}}',
      },
      {
        kind: 'gate', id: 'approve_spend', label: '扣费 / 租卡前确认', showStepOutput: 'plan_ops',
        authorizesSpend: true,
        question: '请确认上述 Flow 积分或 Colab 算力开销，批准后将执行对应命令',
      },
      {
        kind: 'agent', id: 'execute_ops', label: '执行并回传产物', profile: 'ideator', mode: 'coding', editMode: 'in-place',
        capabilities: ['gflow', 'colab'],
        prompt: '按已确认计划执行操作，并将生成的图片/视频/结果产物路径清晰汇报（若老板有补充意见请优先遵循）：\n\n计划：\n{{steps.plan_ops.output}}\n\n老板补充：{{gate.approve_spend.note}}',
      },
    ],
  },
]

const BUILTIN_MAP = new Map<string, WorkflowRecipe>(BUILTIN_WORKFLOW_RECIPES.map(r => [r.id, r]))

export function slugifyWorkflowId(raw: string, fallback = 'custom-flow'): string {
  const s = raw.trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 44)
  return s && /^[a-z]/.test(s) ? s : fallback
}

export class WorkflowStore {
  readonly workflowsDir: string
  private readonly now: () => Date

  constructor(private readonly stateDir: string, private readonly store: StateStore, now: () => Date = () => new Date()) {
    this.workflowsDir = join(stateDir, 'workflows')
    this.now = now
    mkdirSync(this.workflowsDir, { recursive: true })
    this.initSchema()
  }

  private initSchema(): void {
    this.store.atomic(() => {
      this.store.db.exec(`
        CREATE TABLE IF NOT EXISTS workflow_runs (
          id TEXT PRIMARY KEY,
          recipe_id TEXT NOT NULL,
          status TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          data_json TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_wf_runs_updated ON workflow_runs(updated_at DESC);
      `)
    })
  }

  private readCustomMap(): Map<string, WorkflowRecipe> {
    const out = new Map<string, WorkflowRecipe>()
    if (!existsSync(this.workflowsDir)) return out
    for (const ent of readdirSync(this.workflowsDir, { withFileTypes: true })) {
      if (!ent.isFile() || !ent.name.endsWith('.json')) continue
      const fp = join(this.workflowsDir, ent.name)
      try {
        const parsed = WorkflowRecipeSchema.parse(JSON.parse(readFileSync(fp, 'utf8')))
        out.set(parsed.id, { ...parsed, builtin: BUILTIN_MAP.has(parsed.id), overridden: BUILTIN_MAP.has(parsed.id), filePath: fp })
      } catch { /* ignore malformed custom file */ }
    }
    return out
  }

  listRecipes(): WorkflowRecipe[] {
    const custom = this.readCustomMap()
    const merged = new Map<string, WorkflowRecipe>()
    for (const b of BUILTIN_WORKFLOW_RECIPES) merged.set(b.id, custom.get(b.id) ?? b)
    for (const [id, r] of custom) if (!merged.has(id)) merged.set(id, r)
    return [...merged.values()]
  }

  getRecipe(id: string): WorkflowRecipe | undefined {
    const clean = id.trim().toLowerCase()
    if (!WORKFLOW_ID_RE.test(clean)) return undefined
    const fp = join(this.workflowsDir, `${clean}.json`)
    if (existsSync(fp)) {
      try {
        const parsed = WorkflowRecipeSchema.parse(JSON.parse(readFileSync(fp, 'utf8')))
        return { ...parsed, builtin: BUILTIN_MAP.has(parsed.id), overridden: BUILTIN_MAP.has(parsed.id), filePath: fp }
      } catch { /* fallback to builtin */ }
    }
    return BUILTIN_MAP.get(clean)
  }

  saveRecipe(input: WorkflowRecipeInput, opts?: { readonly forceDisabledAgentDraft?: boolean }): WorkflowRecipe {
    const valid = WorkflowRecipeSchema.parse(input)
    const toPersist: WorkflowRecipeInput = opts?.forceDisabledAgentDraft
      ? { ...valid, enabled: false, draftedBy: 'agent' }
      : valid
    mkdirSync(this.workflowsDir, { recursive: true })
    const fp = join(this.workflowsDir, `${toPersist.id}.json`)
    writeFileSync(fp, JSON.stringify(toPersist, null, 2) + '\n', 'utf8')
    return { ...toPersist, builtin: BUILTIN_MAP.has(toPersist.id), overridden: BUILTIN_MAP.has(toPersist.id), filePath: fp }
  }

  setRecipeEnabled(id: string, enabled: boolean): WorkflowRecipe {
    const existing = this.getRecipe(id)
    if (!existing) throw Object.assign(new Error(`未找到工作流配方：/${id}`), { statusCode: 404 })
    return this.saveRecipe({
      id: existing.id,
      name: existing.name,
      description: existing.description,
      steps: [...existing.steps],
      enabled,
      ...(existing.draftedBy ? { draftedBy: existing.draftedBy } : {}),
    })
  }

  deleteRecipe(id: string): { readonly deleted: boolean; readonly restoredBuiltin: boolean } {
    const clean = id.trim().toLowerCase()
    if (!WORKFLOW_ID_RE.test(clean)) return { deleted: false, restoredBuiltin: false }
    const fp = join(this.workflowsDir, `${clean}.json`)
    if (!existsSync(fp)) return { deleted: false, restoredBuiltin: false }
    rmSync(fp, { force: true })
    return { deleted: true, restoredBuiltin: BUILTIN_MAP.has(clean) }
  }

  upsertRun(run: WorkflowRunRecord): WorkflowRunRecord {
    this.store.db.prepare(
      `INSERT INTO workflow_runs (id, recipe_id, status, created_at, updated_at, data_json)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET status=excluded.status, updated_at=excluded.updated_at, data_json=excluded.data_json`,
    ).run(run.id, run.recipeId, run.status, run.createdAt, run.updatedAt, JSON.stringify(run))
    return run
  }

  getRun(id: string): WorkflowRunRecord | undefined {
    const row = this.store.db.prepare('SELECT data_json FROM workflow_runs WHERE id = ?').get(id) as { data_json: string } | undefined
    if (!row) return undefined
    try { return JSON.parse(row.data_json) as WorkflowRunRecord } catch { return undefined }
  }

  listRuns(limit = 50): WorkflowRunRecord[] {
    const rows = this.store.db.prepare('SELECT data_json FROM workflow_runs ORDER BY updated_at DESC LIMIT ?').all(Math.max(1, Math.min(200, limit))) as Array<{ data_json: string }>
    return rows.flatMap(r => { try { return [JSON.parse(r.data_json) as WorkflowRunRecord] } catch { return [] } })
  }

  reconcileOnBoot(): number {
    const nowIso = this.now().toISOString()
    let count = 0
    for (const run of this.listRuns(200)) {
      if (run.status !== 'running' && run.status !== 'waiting_gate') continue
      count += 1
      this.upsertRun({
        ...run, status: 'cancelled', updatedAt: nowIso, endedAt: nowIso, error: run.error ?? '服务重启，原工作流运行已中断',
        steps: run.steps.map(s => (s.status === 'running' || s.status === 'waiting_gate' ? { ...s, status: 'cancelled', endedAt: nowIso } : s)),
      })
    }
    return count
  }

  /** 「跑通即沉淀」：确定性从已完成工作流或直连工位轨迹抽取可微调的工作流草稿（零 Token 依赖）。 */
  buildDraftFromRun(run: WorkflowRunRecord, customId?: string, customName?: string): WorkflowRecipeInput {
    const baseRecipe = this.getRecipe(run.recipeId)
    const id = slugifyWorkflowId(customId || `${run.recipeId}-custom`)
    const name = customName?.trim() || `${run.recipeName}（沉淀版）`
    if (baseRecipe) {
      return { id, name, description: `基于运行 ${run.id} 沉淀复用`, steps: baseRecipe.steps }
    }
    const steps: WorkflowStep[] = run.steps.map(s => {
      const rw = s.reworkToStep ? { reworkToStep: s.reworkToStep, ...(s.maxReworks ? { maxReworks: Math.min(2, Math.max(1, s.maxReworks)) } : {}) } : {}
      if (s.kind === 'gate') return { kind: 'gate', id: s.id, label: s.label, question: `请确认步骤「${s.label}」结果后继续`, ...rw }
      if (s.kind === 'check') return { kind: 'check', id: s.id, label: s.label, command: s.command || 'echo ok', ...rw }
      return { kind: 'agent', id: s.id, label: s.label, profile: s.profile || 'executor', mode: 'readonly', prompt: `执行步骤 ${s.label}：\n\n{{input}}` }
    })
    return { id, name, description: `基于运行 ${run.id} 沉淀复用`, steps: steps.length ? steps : BUILTIN_WORKFLOW_RECIPES[0]!.steps }
  }

  buildDraftFromThread(thread: ThreadRecord, items: readonly ThreadTimelineItem[], customId?: string, customName?: string): WorkflowRecipeInput {
    const userMsgs = items.filter((i): i is Extract<ThreadTimelineItem, { kind: 'user_message' }> => i.kind === 'user_message')
    const steps: WorkflowStep[] = []
    let curProfile = thread.profileId || (thread.harness === 'claude' ? 'lead' : 'executor')
    let stepIdx = 0
    for (const item of items) {
      if (item.kind === 'handoff') {
        curProfile = item.toHarness === 'claude' ? 'lead' : 'executor'
        continue
      }
      if (item.kind === 'user_message' && steps.length < 8) {
        stepIdx += 1
        const prevRef = steps.length > 0 ? `\n\n上一步输出：\n{{steps.step_${stepIdx - 1}.output}}` : ''
        const snippet = item.text.trim().slice(0, 400)
        steps.push({
          kind: 'agent',
          id: `step_${stepIdx}`,
          label: `步骤 ${stepIdx} (${curProfile})`,
          profile: curProfile,
          mode: stepIdx === userMsgs.length ? 'coding' : 'readonly',
          ...(stepIdx === userMsgs.length ? { editMode: 'worktree' as const } : {}),
          prompt: stepIdx === 1 ? `${snippet}\n\n具体任务：{{input}}` : `${snippet}${prevRef}`,
        })
      }
    }
    if (steps.length === 0) {
      steps.push({ kind: 'agent', id: 'step_1', label: '主任务', profile: curProfile, mode: 'coding', editMode: 'worktree', prompt: '{{input}}' })
    }
    return {
      id: slugifyWorkflowId(customId || thread.title, 'thread-flow'),
      name: customName?.trim() || `${thread.title.slice(0, 32)} 工作流`,
      description: `由直连工位「${thread.title}」沉淀生成`,
      steps,
    }
  }
}
