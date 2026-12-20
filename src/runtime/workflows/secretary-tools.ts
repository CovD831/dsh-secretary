/** 物理零执行总秘的声明式工作流编排工具（workflow_list / workflow_run / workflow_save）。 */
import { defineTool } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import type { WorkflowRunner } from './runner.ts'
import { WorkflowRecipeSchema } from './types.ts'

export function buildWorkflowSecretaryTools(getWorkflows: () => WorkflowRunner | undefined) {
  return [
    defineTool({
      name: 'workflow_list',
      label: 'List Workflow Recipes',
      description: '列出所有内置与自沉淀的多步工作流配方（/ideate-ship、/council、/google-ops 及自定义配方）。',
      parameters: Type.Object({}),
      execute: async () => {
        const wf = getWorkflows()
        if (!wf) return { content: [{ type: 'text', text: JSON.stringify({ recipes: [] }) }], details: { count: 0 } }
        const recipes = wf.listRecipes().map(r => ({
          id: r.id, slash: `/${r.id}`, name: r.name, description: r.description, builtin: Boolean(r.builtin),
          enabled: r.enabled !== false, ...(r.draftedBy ? { draftedBy: r.draftedBy } : {}),
          steps: r.steps.map(s => ({ id: s.id, kind: s.kind, label: s.label ?? s.id })),
        }))
        return { content: [{ type: 'text', text: JSON.stringify({ recipes }) }], details: { count: recipes.length } }
      },
    }),
    defineTool({
      name: 'workflow_run',
      label: 'Run Multi-Step Workflow',
      description: '按配方 ID 异步启动多 AI / 多 Harness 协同工作流（立即返回 runId，不空等）。',
      parameters: Type.Object({
        recipeId: Type.String({ description: '配方 ID（如 ideate-ship、council、google-ops）' }),
        input: Type.String({ description: '传给工作流 {{input}} 的任务描述或需求' }),
        workspaceId: Type.Optional(Type.String({ description: '目标工作区 ID（省略则用默认工作区）' })),
      }),
      execute: async (_id, params) => {
        const wf = getWorkflows()
        if (!wf) return { content: [{ type: 'text', text: JSON.stringify({ ok: false, error: '工作流引擎未就绪' }) }], details: {} }
        try {
          const run = await wf.start({
            recipeId: params.recipeId.replace(/^\//, '').trim(),
            input: params.input,
            ...(params.workspaceId?.trim() ? { workspaceId: params.workspaceId.trim() } : {}),
          })
          return {
            content: [{ type: 'text', text: JSON.stringify({ ok: true, runId: run.id, recipeId: run.recipeId, status: run.status, steps: run.steps.length }) }],
            details: run,
          }
        } catch (err) {
          return { content: [{ type: 'text', text: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }) }], details: {} }
        }
      },
    }),
    defineTool({
      name: 'workflow_save',
      label: 'Save Workflow Recipe',
      description: '将一套可复用多步协同流程沉淀保存为自定义 /<id> 工作流配方。',
      parameters: Type.Object({
        recipeJson: Type.String({ description: '符合 WorkflowRecipeSchema 的 JSON 字符串（含 id, name, description, steps）' }),
      }),
      execute: async (_id, params) => {
        const wf = getWorkflows()
        if (!wf) return { content: [{ type: 'text', text: JSON.stringify({ ok: false, error: '工作流引擎未就绪' }) }], details: {} }
        try {
          const parsed = WorkflowRecipeSchema.parse(JSON.parse(params.recipeJson))
          const saved = wf.saveRecipe(parsed, { forceDisabledAgentDraft: true })
          return {
            content: [{ type: 'text', text: JSON.stringify({ ok: true, id: saved.id, slash: `/${saved.id}`, path: saved.filePath, enabled: false, draftedBy: 'agent', hint: '已保存为待启用草稿，需老板在「工作流配方」确认启用后方可运行' }) }],
            details: saved,
          }
        } catch (err) {
          return { content: [{ type: 'text', text: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }) }], details: {} }
        }
      },
    }),
  ]
}
