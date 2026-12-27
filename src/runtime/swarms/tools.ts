/** 蜂群双端工具：Pi 工蜂 `post_message` / `read_board` 工具与总秘 `swarm_manage` / `swarm_post` / `swarm_read` 编排工具。 */
import { defineTool, type ToolDefinition } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import type { WorkerHarnessId } from '../cli-adapters/types.ts'
import type { SwarmOrchestrator } from './orchestrator.ts'
import type { SwarmMemberRole } from './types.ts'

const HarnessSchema = Type.Union([
  Type.Literal('pi'), Type.Literal('claude'), Type.Literal('codex'), Type.Literal('mcode'), Type.Literal('omp'),
  Type.Literal('dsh'), Type.Literal('opencode'), Type.Literal('agy'), Type.Literal('gemini'),
])
const RoleSchema = Type.Optional(Type.Union([
  Type.Literal('author'), Type.Literal('reviewer'), Type.Literal('integrator'), Type.Literal('worker'),
]))
const MemberInputSchema = Type.Object({
  name: Type.String({ description: '小写成员名（如 author / reviewer）' }),
  role: RoleSchema,
  harness: HarnessSchema,
  provider: Type.Optional(Type.String()),
  model: Type.Optional(Type.String()),
  editMode: Type.Optional(Type.Union([Type.Literal('worktree'), Type.Literal('in-place')])),
  brief: Type.String({ description: '成员职责简报' }),
  wakeOnStart: Type.Optional(Type.Boolean()),
})

const fail = (error: string) => ({
  content: [{ type: 'text' as const, text: JSON.stringify({ ok: false, error }) }],
  details: { ok: false, error } as Record<string, unknown>,
})

export function buildSwarmWorkerTools(
  getOrchestrator: () => SwarmOrchestrator | undefined,
  ctx?: { readonly taskId: string; readonly workspaceId?: string },
): ToolDefinition[] {
  const taskId = ctx?.taskId
  if (!taskId || !getOrchestrator()?.isSwarmThread(taskId)) return []
  return [
    defineTool({
      name: 'post_message',
      label: 'Post Swarm Board Message',
      description: '向蜂群共享看板发帖并按 @成员名 / @all / @coordinator 唤醒对应成员。结项汇报请以 @coordinator [done] 开头。',
      parameters: Type.Object({
        text: Type.String({ description: '看板消息正文（支持 @成员名、@all、@coordinator、#seq 引用与 [done]）' }),
        channel: Type.Optional(Type.String({ description: '可选频道名（默认 general）' })),
        kind: Type.Optional(Type.Union([Type.Literal('message'), Type.Literal('status')], { description: '设为 status 时仅记录看板进度而不唤醒被提及成员' })),
      }),
      execute: async (_id, params) => {
        const orch = getOrchestrator()
        if (!orch) return fail('蜂群引擎未就绪')
        try {
          const res = await orch.postFromWorkerTool(taskId, params.text, params.channel, params.kind === 'status')
          return { content: [{ type: 'text' as const, text: JSON.stringify(res) }], details: res as Record<string, unknown> }
        } catch (err) {
          return fail(err instanceof Error ? err.message : String(err))
        }
      },
    }) as unknown as ToolDefinition,
    defineTool({
      name: 'read_board',
      label: 'Read Swarm Board',
      description: '读取蜂群共享看板的历史或增量消息，支持按 since 游标或指定 #seq 列表读取。',
      parameters: Type.Object({
        since: Type.Optional(Type.Number({ description: '仅返回 seq > since 的消息' })),
        seqs: Type.Optional(Type.Array(Type.Number(), { description: '精确读取指定 #seq 列表' })),
        limit: Type.Optional(Type.Number({ description: '最多返回条数（默认 20，上限 50）' })),
      }),
      execute: async (_id, params) => {
        const orch = getOrchestrator()
        if (!orch) return fail('蜂群引擎未就绪')
        const res = orch.readFromWorkerTool(taskId, {
          ...(params.since !== undefined ? { since: params.since } : {}),
          ...(params.seqs ? { seqs: params.seqs } : {}),
          ...(params.limit !== undefined ? { limit: params.limit } : {}),
        })
        return { content: [{ type: 'text' as const, text: JSON.stringify(res) }], details: res as Record<string, unknown> }
      },
    }) as unknown as ToolDefinition,
  ]
}

export function buildSwarmSecretaryTools(getOrchestrator: () => SwarmOrchestrator | undefined) {
  return [
    defineTool({
      name: 'swarm_manage',
      label: 'Manage Native Swarm',
      description: '创建或管理原生蜂群（create=新建蜂群并自动派发；status=查详情/列表；add=增派成员；kill=撤除成员；complete=结项并可选清理临时 worktree）。',
      parameters: Type.Object({
        action: Type.Union([
          Type.Literal('create'), Type.Literal('status'), Type.Literal('add'),
          Type.Literal('kill'), Type.Literal('complete'),
        ]),
        swarmId: Type.Optional(Type.String()),
        title: Type.Optional(Type.String()),
        workspaceId: Type.Optional(Type.String()),
        goal: Type.Optional(Type.String()),
        maxAutoTurns: Type.Optional(Type.Number()),
        members: Type.Optional(Type.Array(MemberInputSchema)),
        member: Type.Optional(MemberInputSchema),
        memberName: Type.Optional(Type.String()),
        cleanupWorktree: Type.Optional(Type.Boolean()),
        cleanupWorktrees: Type.Optional(Type.Boolean()),
        summary: Type.Optional(Type.String()),
      }),
      execute: async (_id, params) => {
        const orch = getOrchestrator()
        if (!orch) return fail('蜂群引擎未就绪')
        try {
          if (params.action === 'create') {
            if (!params.title || !params.workspaceId || !params.members?.length) return fail('create 需要 title、workspaceId 与 members')
            const res = await orch.createSwarm({
              title: params.title, workspaceId: params.workspaceId,
              ...(params.goal ? { goal: params.goal } : {}),
              ...(params.maxAutoTurns !== undefined ? { maxAutoTurns: params.maxAutoTurns } : {}),
              members: params.members.map(m => ({ ...m, role: m.role as SwarmMemberRole | undefined, harness: m.harness as WorkerHarnessId })),
            })
            return { content: [{ type: 'text' as const, text: JSON.stringify({ ok: true, swarm: res.swarm }) }], details: res as Record<string, unknown> }
          }
          if (params.action === 'status') {
            const payload = params.swarmId?.trim() ? orch.getSwarm(params.swarmId.trim()) : { swarms: orch.listSwarms() }
            return { content: [{ type: 'text' as const, text: JSON.stringify({ ok: true, ...payload }) }], details: payload as Record<string, unknown> }
          }
          if (!params.swarmId?.trim()) return fail(`${params.action} 需要 swarmId`)
          const sid = params.swarmId.trim()
          if (params.action === 'add') {
            if (!params.member) return fail('add 需要 member 参数')
            const res = await orch.addMember(sid, { ...params.member, role: params.member.role as SwarmMemberRole | undefined, harness: params.member.harness as WorkerHarnessId })
            return { content: [{ type: 'text' as const, text: JSON.stringify({ ok: true, ...res }) }], details: res as Record<string, unknown> }
          }
          if (params.action === 'kill') {
            if (!params.memberName?.trim()) return fail('kill 需要 memberName')
            const res = await orch.killMember(sid, params.memberName.trim(), params.cleanupWorktree ?? true)
            return { content: [{ type: 'text' as const, text: JSON.stringify(res) }], details: res as Record<string, unknown> }
          }
          const swarm = await orch.updateStatus(sid, {
            action: 'complete',
            ...(params.summary ? { summary: params.summary } : {}),
            ...(params.cleanupWorktrees !== undefined ? { cleanupWorktrees: params.cleanupWorktrees } : {}),
          })
          return { content: [{ type: 'text' as const, text: JSON.stringify({ ok: true, swarm }) }], details: { ok: true, swarm } }
        } catch (err) {
          return fail(err instanceof Error ? err.message : String(err))
        }
      },
    }),
    defineTool({
      name: 'swarm_post',
      label: 'Post To Swarm Board (Coordinator)',
      description: '以总控（coordinator）身份向指定蜂群看板发帖并点名唤醒成员（自动重置连续自动交接计数）。',
      parameters: Type.Object({
        swarmId: Type.String(),
        text: Type.String(),
        channel: Type.Optional(Type.String()),
      }),
      execute: async (_id, params) => {
        const orch = getOrchestrator()
        if (!orch) return fail('蜂群引擎未就绪')
        try {
          const res = await orch.postToBoard(params.swarmId.trim(), { text: params.text, channel: params.channel, sender: 'coordinator' })
          return { content: [{ type: 'text' as const, text: JSON.stringify({ ok: true, post: res.post, swarm: res.swarm }) }], details: res as Record<string, unknown> }
        } catch (err) {
          return fail(err instanceof Error ? err.message : String(err))
        }
      },
    }),
    defineTool({
      name: 'swarm_read',
      label: 'Read Swarm Board (Coordinator)',
      description: '读取蜂群列表或指定蜂群的成员花名册与共享看板消息。',
      parameters: Type.Object({
        swarmId: Type.Optional(Type.String()),
        sinceSeq: Type.Optional(Type.Number()),
        limit: Type.Optional(Type.Number()),
      }),
      execute: async (_id, params) => {
        const orch = getOrchestrator()
        if (!orch) return fail('蜂群引擎未就绪')
        try {
          const payload = params.swarmId?.trim()
            ? orch.getSwarm(params.swarmId.trim(), { sinceSeq: params.sinceSeq, limit: params.limit ?? 50 })
            : { swarms: orch.listSwarms() }
          return { content: [{ type: 'text' as const, text: JSON.stringify({ ok: true, ...payload }) }], details: payload as Record<string, unknown> }
        } catch (err) {
          return fail(err instanceof Error ? err.message : String(err))
        }
      },
    }),
  ]
}
