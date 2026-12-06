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
      description: '查看当前已挂载的全部工作流模块（含内置 deposits/ 与用户自建 Playbook/Guard），含阶段、钩子、可执行能力与自建规则摘要，避免重复建设。',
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
      description: '直接查看指定工作流模块的完整配置（含声明式 rule 的 forbiddenGlobs / allowedPrefixes / maxChangedFiles / forbidPatterns / requiredCommands、Playbook 正文与用例数），无需派发只读任务去翻磁盘文件。',
      parameters: Type.Object({ moduleId: Type.String({ description: '目标模块 ID（如 verify.no-pkg-edit）' }) }),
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
      description: [
        '将老板口述的工作流需求一键沉淀或更新为可热加载模块（同 id 会原地覆盖更新，不会重复建新模块）：',
        '- kind="guard"：用于确定性硬约束，自动生成零代码 DEPOSIT.md + 红绿测试集并通过变异自测后热挂载，不靠大模型自觉：',
        '  * ruleType="path_rules"：禁改文件/通配符（forbiddenGlobs）、允许目录前缀（allowedPrefixes）、改动文件数上限（maxChangedFiles）。',
        '  * ruleType="command_check"：禁跑命令正则（forbidPatterns）、改代码结单前必跑命令子串（requiredCommands）。',
        '- kind="playbook"：用于软性工作习惯、检查清单、汇报格式或评审步骤（生成 .md Playbook，自动注入 Worker 与秘书提示词）。',
        '复合需求若同时包含路径限制、命令限制和汇报习惯，请分别调用多次 module_deposit 组合挂载，默认设 stage="active"。',
      ].join('\n'),
      parameters: Type.Object({
        kind: Type.Union([Type.Literal('guard'), Type.Literal('playbook')]),
        id: Type.String({ description: '英文短标识（如 no-pkg-edit、bugfix-checklist；更新已有 guard 时传相同短标识或去掉 verify. 前缀）' }),
        name: Type.String({ description: '简明中文名称' }),
        intent: Type.String({ description: '一句话说明这条工作流规则的目标与适用场景' }),
        stage: Type.Optional(Type.Union([Type.Literal('shadow'), Type.Literal('observe'), Type.Literal('active'), Type.Literal('enforce'), Type.Literal('disabled')])),
        content: Type.Optional(Type.String({ description: 'kind="playbook" 时的 Markdown 规则正文' })),
        ruleType: Type.Optional(Type.Union([Type.Literal('path_rules'), Type.Literal('command_check')])),
        forbiddenGlobs: Type.Optional(Type.Array(Type.String(), { description: 'path_rules 禁止修改的文件/通配符（如 package.json、**/secrets/**）' })),
        allowedPrefixes: Type.Optional(Type.Array(Type.String(), { description: 'path_rules 仅允许修改的目录前缀（如 src/）' })),
        maxChangedFiles: Type.Optional(Type.Number({ description: 'path_rules 单次任务最多允许修改文件数' })),
        forbidPatterns: Type.Optional(Type.Array(Type.String(), { description: 'command_check 禁止执行的命令正则（如 \\|\\|\\s*true、npm\\s+publish）' })),
        requiredCommands: Type.Optional(Type.Array(Type.String(), { description: 'command_check 改代码结单前必跑命令子串（如 node --test、pnpm test）' })),
        mustAllowSamples: Type.Optional(Type.Array(Type.String(), { description: '可选绿灯自测样本（正常应放行的路径或命令）' })),
        mustBlockSamples: Type.Optional(Type.Array(Type.String(), { description: '可选红灯自测样本（违规应拦截的路径或命令）' })),
        playbookSteps: Type.Optional(Type.Array(Type.String(), { description: '可选：同时注入 Worker 的前置提醒步骤' })),
        repairHint: Type.Optional(Type.String({ description: '被拦截时给 Worker 的修复指引' })),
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
      description: '切换已有工作流模块的运行阶段（shadow / observe / active / enforce / disabled）；可用于启用内置 deposits/ 模块或停用/升级某条规则。',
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
      description: '删除不再需要的用户自建工作流模块（内置沉淀包不可删除，只能用 module_set_stage 设为 disabled）。',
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
