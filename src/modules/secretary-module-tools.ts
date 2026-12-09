/** 秘书专用工作流沉淀工具（module_list / module_inspect / module_deposit / module_set_stage / module_remove）。 */
import { defineTool } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import { createDeclarativeGuardModule, createPlaybookModule, normalizeModuleId } from './depositor.ts'
import type { ModuleManager } from './loader.ts'
import type { ModuleStage } from './types.ts'

export function buildModuleSecretaryTools(getModules: () => ModuleManager | undefined) {
  return [
    defineTool({
      name: 'module_list',
      label: 'List Workflow Modules',
      description: '列出已挂载工作流模块（内置与自建），含阶段、钩子与规则摘要。',
      parameters: Type.Object({}),
      execute: async () => {
        const mods = getModules()
        if (!mods) return { content: [{ type: 'text', text: JSON.stringify({ items: [] }) }], details: { count: 0 } }
        const items = mods.list().map(m => {
          const detail = !m.builtin ? mods.inspect(m.id) : undefined
          return {
            id: m.id, name: m.name, kind: m.kind, stage: m.stage, builtin: Boolean(m.builtin),
            capability: m.runtimeCapability, note: m.runtimeNote, hooks: m.hooks, hasCases: m.hasCases,
            ...(m.description ? { description: m.description } : {}),
            ...(detail?.rule ? { rule: detail.rule } : {}),
            ...(m.error ? { error: m.error } : {}),
          }
        })
        return { content: [{ type: 'text', text: JSON.stringify({ items, writableDir: mods.getModuleDirs()[0] }) }], details: { count: items.length } }
      },
    }),
    defineTool({
      name: 'module_inspect',
      label: 'Inspect Workflow Module',
      description: '查看指定模块完整配置（rule、Playbook 正文与用例数），免读磁盘。',
      parameters: Type.Object({ moduleId: Type.String({ description: '模块 ID（如 verify.no-pkg-edit）' }) }),
      execute: async (_id, params) => {
        const mods = getModules()
        const found = mods?.inspect(params.moduleId.trim())
        if (!found) return { content: [{ type: 'text', text: JSON.stringify({ ok: false, error: `模块不存在: ${params.moduleId}` }) }], details: { id: '' } }
        return { content: [{ type: 'text', text: JSON.stringify({ ok: true, ...found }) }], details: { id: found.info.id } }
      },
    }),
    defineTool({
      name: 'module_deposit',
      label: 'Deposit Workflow Module',
      description: '新建或原地更新工作流模块（默认 stage="active"）：kind="guard" 用于硬约束（path_rules 限路径/文件数，command_check 禁跑/必跑命令，自动自测热挂）；kind="playbook" 用于软习惯/清单。复合需求可分次挂载。',
      parameters: Type.Object({
        kind: Type.Union([Type.Literal('guard'), Type.Literal('playbook')]),
        id: Type.String({ description: '英文短 ID（更新 guard 时传同 ID 或去 verify. 前缀）' }),
        name: Type.String({ description: '中文名称' }),
        intent: Type.String({ description: '规则目标与场景' }),
        stage: Type.Optional(Type.Union([Type.Literal('shadow'), Type.Literal('observe'), Type.Literal('active'), Type.Literal('enforce'), Type.Literal('disabled')])),
        content: Type.Optional(Type.String({ description: 'playbook 正文' })),
        ruleType: Type.Optional(Type.Union([Type.Literal('path_rules'), Type.Literal('command_check')])),
        forbiddenGlobs: Type.Optional(Type.Array(Type.String(), { description: '禁改路径/通配符' })),
        allowedPrefixes: Type.Optional(Type.Array(Type.String(), { description: '仅允许修改的目录前缀' })),
        maxChangedFiles: Type.Optional(Type.Number({ description: '单次最多修改文件数' })),
        forbidPatterns: Type.Optional(Type.Array(Type.String(), { description: '禁跑命令正则' })),
        requiredCommands: Type.Optional(Type.Array(Type.String(), { description: '结单前必跑命令子串' })),
        mustAllowSamples: Type.Optional(Type.Array(Type.String(), { description: '绿灯放行样本' })),
        mustBlockSamples: Type.Optional(Type.Array(Type.String(), { description: '红灯拦截样本' })),
        playbookSteps: Type.Optional(Type.Array(Type.String(), { description: '前置提醒步骤' })),
        repairHint: Type.Optional(Type.String({ description: '拦截修复指引' })),
      }),
      execute: async (_id, params) => {
        const mods = getModules()
        if (!mods) return { content: [{ type: 'text', text: JSON.stringify({ ok: false, error: '模块管理器未就绪' }) }], details: {} }
        try {
          if (params.kind === 'playbook') {
            const id = normalizeModuleId(params.id, 'pb')
            const stage = (params.stage === 'enforce' ? 'active' : (params.stage ?? 'active')) as ModuleStage
            const res = await createPlaybookModule(mods, { id, name: params.name, description: params.intent, stage, content: params.content || params.intent })
            return { content: [{ type: 'text', text: JSON.stringify({ ok: true, kind: 'playbook', moduleId: res.module.id, stage: res.module.stage, hooks: res.module.hooks, path: res.path }) }], details: res }
          }
          const cleanId = params.id.trim().replace(/^verify\./i, '')
          const ruleType = params.ruleType ?? ((params.forbidPatterns?.length || params.requiredCommands?.length) ? 'command_check' : 'path_rules')
          const res = await createDeclarativeGuardModule(mods, {
            id: cleanId, name: params.name, intent: params.intent, stage: (params.stage ?? 'active') as ModuleStage, ruleType,
            ...(params.forbiddenGlobs ? { forbiddenGlobs: params.forbiddenGlobs } : {}),
            ...(params.allowedPrefixes ? { allowedPrefixes: params.allowedPrefixes } : {}),
            ...(params.maxChangedFiles ? { maxChangedFiles: params.maxChangedFiles } : {}),
            ...(params.forbidPatterns ? { forbidPatterns: params.forbidPatterns } : {}),
            ...(params.requiredCommands ? { requiredCommands: params.requiredCommands } : {}),
            ...(params.mustAllowSamples ? { mustAllowSamples: params.mustAllowSamples } : {}),
            ...(params.mustBlockSamples ? { mustBlockSamples: params.mustBlockSamples } : {}),
            ...(params.playbookSteps ? { playbookSteps: params.playbookSteps } : {}),
            ...(params.repairHint ? { repairHint: params.repairHint } : {}),
          })
          return {
            content: [{ type: 'text', text: JSON.stringify({ ok: res.ok, ...(res.module ? { moduleId: res.module.id, stage: res.module.stage, hooks: res.module.hooks, capability: res.module.runtimeCapability } : {}), ...(res.path ? { path: res.path } : {}), ...(res.selfTest ? { selfTest: res.selfTest } : {}), ...(res.error ? { error: res.error } : {}) }) }],
            details: res,
          }
        } catch (err) {
          return { content: [{ type: 'text', text: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }) }], details: {} }
        }
      },
    }),
    defineTool({
      name: 'module_set_stage',
      label: 'Set Module Stage',
      description: '切换模块运行阶段（shadow / observe / active / enforce / disabled）。',
      parameters: Type.Object({
        moduleId: Type.String(),
        stage: Type.Union([Type.Literal('shadow'), Type.Literal('observe'), Type.Literal('active'), Type.Literal('enforce'), Type.Literal('disabled')]),
      }),
      execute: async (_id, params) => {
        const mods = getModules()
        if (!mods) return { content: [{ type: 'text', text: JSON.stringify({ ok: false, reason: '模块管理器未就绪' }) }], details: {} }
        const res = await mods.setStage(params.moduleId, params.stage)
        return { content: [{ type: 'text', text: JSON.stringify(res) }], details: res }
      },
    }),
    defineTool({
      name: 'module_remove',
      label: 'Remove Custom Workflow Module',
      description: '删除自建工作流模块（内置模块需用 module_set_stage 设 disabled）。',
      parameters: Type.Object({ moduleId: Type.String() }),
      execute: async (_id, params) => {
        const mods = getModules()
        if (!mods) return { content: [{ type: 'text', text: JSON.stringify({ ok: false, reason: '模块管理器未就绪' }) }], details: {} }
        const res = await mods.remove(params.moduleId.trim())
        return { content: [{ type: 'text', text: JSON.stringify({ ok: res.ok, ...(res.reason ? { reason: res.reason } : {}) }) }], details: res }
      },
    }),
  ]
}
