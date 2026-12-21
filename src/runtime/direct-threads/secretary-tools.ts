/** 物理零执行总秘的子会话编排工具（thread_list / thread_inspect / thread_dispatch）。 */
import { defineTool } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import { redactValue } from '../../spine/redact.ts'
import type { WorkerHarnessId } from '../cli-adapters/types.ts'
import { hasAssistantPreamble } from '../secretary-preamble.ts'
import type { DirectThreadManager } from './manager.ts'
import type { ThreadRecord, ThreadTimelineItem } from './types.ts'

const MAX_INSPECT_BYTES = 4096

const HarnessOptional = Type.Optional(Type.Union([
  Type.Literal('pi'), Type.Literal('claude'), Type.Literal('codex'), Type.Literal('mcode'), Type.Literal('omp'),
  Type.Literal('dsh'), Type.Literal('opencode'), Type.Literal('agy'), Type.Literal('gemini'),
], { description: '默认留空遵循工作区/档案配置；仅当老板明确点名执行器时填写' }))

function scrubClip(text: string | undefined, max: number): string | undefined {
  if (!text) return undefined
  const clean = String(redactValue(text).value).trim()
  if (!clean) return undefined
  return clean.length <= max ? clean : `${clean.slice(0, Math.max(1, max - 1))}…`
}

function summarizeTimelineItem(item: ThreadTimelineItem, textCap: number): Record<string, unknown> {
  if (item.kind === 'user_message') {
    return { kind: 'user', origin: item.origin ?? 'boss', at: item.createdAt, text: scrubClip(item.text, textCap) }
  }
  if (item.kind === 'assistant_message') {
    return { kind: 'assistant', at: item.createdAt, text: scrubClip(item.text, textCap) }
  }
  if (item.kind === 'tool_call') {
    return { kind: 'tool', name: item.name, status: item.status, summary: scrubClip(item.summary, 100) }
  }
  if (item.kind === 'error') {
    return { kind: 'error', at: item.createdAt, message: scrubClip(item.message, 180) }
  }
  if (item.kind === 'handoff') {
    return { kind: 'handoff', from: item.fromHarness, to: item.toHarness, summary: scrubClip(item.summary, 120) }
  }
  if (item.kind === 'permission_request') {
    return { kind: 'approval', tool: item.toolName, status: item.status, question: scrubClip(item.question, 120) }
  }
  return { kind: item.kind, at: item.createdAt }
}

function formatThreadSummary(th: ThreadRecord) {
  return {
    id: th.id,
    title: th.title,
    ...(th.workspaceId ? { workspaceId: th.workspaceId } : {}),
    harness: th.harness,
    ...(th.profileId ? { profileId: th.profileId } : {}),
    status: th.status,
    editMode: th.editMode,
    updatedAt: th.updatedAt,
    ...(th.queuedMessages?.length ? { queuedCount: th.queuedMessages.length } : {}),
    ...(th.lastError ? { lastError: scrubClip(th.lastError, 160) } : {}),
    ...(th.lastReport ? {
      lastReport: {
        at: th.lastReport.at,
        origin: th.lastReport.origin,
        status: th.lastReport.status,
        ...(th.lastReport.needsBoss ? { needsBoss: true } : {}),
        brief: scrubClip(th.lastReport.brief, 240),
      },
    } : {}),
  }
}

function buildBoundedInspectPayload(th: ThreadRecord, items: readonly ThreadTimelineItem[]): { text: string; details: unknown } {
  const base = formatThreadSummary(th)
  for (const [cap, count] of [[420, items.length], [220, Math.min(items.length, 8)], [100, Math.min(items.length, 4)]] as const) {
    const recent = items.slice(-count).map(it => summarizeTimelineItem(it, cap))
    const payload = { thread: base, recent }
    const json = JSON.stringify(payload)
    if (Buffer.byteLength(json, 'utf8') <= MAX_INSPECT_BYTES) return { text: json, details: payload }
  }
  const minimal = { thread: base, truncated: true }
  return { text: JSON.stringify(minimal), details: minimal }
}

export function buildThreadSecretaryTools(getThreads: () => DirectThreadManager | undefined, getPinnedWorkspaceId?: () => string | undefined) {
  return [
    defineTool({
      name: 'thread_list',
      label: 'List Direct Threads',
      description: '列出当前活跃的子会话（直连工位）列表、状态与最新向主管汇报摘要。',
      parameters: Type.Object({
        workspace: Type.Optional(Type.String({ description: '可选：按工作区 ID 过滤' })),
        limit: Type.Optional(Type.Number({ description: '可选：最多返回条数（默认 12，上限 30）' })),
      }),
      execute: async (_id, params) => {
        const mgr = getThreads()
        if (!mgr) return { content: [{ type: 'text', text: JSON.stringify({ threads: [] }) }], details: { count: 0 } }
        const limit = Math.max(1, Math.min(30, params.limit ?? 12))
        const list = mgr.list({ ...(params.workspace?.trim() ? { workspaceId: params.workspace.trim() } : {}), limit }).map(formatThreadSummary)
        return { content: [{ type: 'text', text: JSON.stringify({ threads: list }) }], details: { count: list.length } }
      },
    }),
    defineTool({
      name: 'thread_inspect',
      label: 'Inspect Direct Thread',
      description: '读取指定子会话的元数据、最新汇报与近期对话摘要（严格 ≤4KB 有界且脱敏）。',
      parameters: Type.Object({
        threadId: Type.String({ description: '子会话 ID（如 th-xxxxxxxxxx）' }),
        limit: Type.Optional(Type.Number({ description: '近期条目数（默认 10，上限 20）' })),
      }),
      execute: async (_id, params) => {
        const mgr = getThreads()
        if (!mgr) return { content: [{ type: 'text', text: JSON.stringify({ ok: false, error: '子会话管理器未就绪' }) }], details: {} }
        const th = mgr.get(params.threadId.trim())
        if (!th) return { content: [{ type: 'text', text: JSON.stringify({ ok: false, error: `未找到子会话: ${params.threadId}` }) }], details: {} }
        const limit = Math.max(1, Math.min(20, params.limit ?? 10))
        const rows = mgr.getTimeline(th.id, { limit }).rows.filter(r => r.item.kind !== 'reasoning')
        const out = buildBoundedInspectPayload(th, rows.map(r => r.item))
        return { content: [{ type: 'text', text: out.text }], details: out.details }
      },
    }),
    defineTool({
      name: 'thread_dispatch',
      label: 'Dispatch To Direct Thread',
      description: '向新建或已有子会话异步派发指令（老板可随时切入该子会话续聊或接管，回合结束自动向主管汇报）。传 threadId 续派已有子会话；不传则新建子会话并立即启动，毫秒级返回 threadId。',
      parameters: Type.Object({
        threadId: Type.Optional(Type.String({ description: '可选：续派已有子会话 ID；留空则新建子会话' })),
        title: Type.Optional(Type.String({ description: '新建子会话时的简短标题' })),
        prompt: Type.String({ description: '派给子会话的清晰任务指令（含已知文件路径、目标与验收条件）' }),
        workspace: Type.Optional(Type.String({ description: '新建子会话时的工作区 ID（多工作区时务必填已注册 ID；留空按内容唯一命中自动匹配或回退默认）' })),
        profileId: Type.Optional(Type.String({ description: '可选：工位预设 ID（如 executor / reviewer / ideator）' })),
        harness: HarnessOptional,
        delivery: Type.Optional(Type.Union([Type.Literal('auto'), Type.Literal('steer'), Type.Literal('queue')])),
      }),
      execute: async (_id, params, _signal, _onUpdate, ctx) => {
        const fail = (error: string): { content: [{ type: 'text'; text: string }]; details: Record<string, unknown> } => ({
          content: [{ type: 'text', text: JSON.stringify({ ok: false, error }) }],
          details: { ok: false, error },
        })
        const mgr = getThreads()
        if (!mgr) return fail('子会话管理器未就绪')
        const prompt = params.prompt.trim()
        if (!prompt) return fail('指令不能为空')
        try {
          let target: ThreadRecord
          let created = false
          if (params.threadId?.trim()) {
            const found = mgr.get(params.threadId.trim())
            if (!found) return fail(`未找到子会话: ${params.threadId}`)
            target = found
          } else {
            const wsId = params.workspace?.trim() || getPinnedWorkspaceId?.()
            target = await mgr.create({
              ...(params.title?.trim() ? { title: params.title.trim() } : {}),
              promptHint: prompt,
              ...(wsId ? { workspaceId: wsId } : {}),
              ...(params.profileId?.trim() ? { profileId: params.profileId.trim() } : {}),
              ...(params.harness ? { harness: params.harness as WorkerHarnessId } : {}),
              deferPrepare: true,
            })
            created = true
          }
          const res = await mgr.sendMessage(target.id, {
            text: prompt,
            delivery: params.delivery ?? 'auto',
            origin: 'secretary',
          })
          const fresh = mgr.get(target.id) ?? target
          return {
            content: [{
              type: 'text' as const,
              text: JSON.stringify({
                ok: true, created, threadId: fresh.id, title: fresh.title, harness: fresh.harness,
                ...(fresh.workspaceId ? { workspaceId: fresh.workspaceId } : {}),
                workDir: fresh.workDir, appliedDelivery: res.appliedDelivery,
                hint: '已安排后台执行。若本轮调用工具前你已先开口告知过老板，请勿重复复述，直接结束；若尚未告知，只用 1 句自然短人话告知老板（≤25字，勿复读需求，勿提内部词）。',
              }),
            }],
            details: { ok: true, thread: fresh, outcome: res, created } as Record<string, unknown>,
            ...(hasAssistantPreamble(ctx) ? { terminate: true } : {}),
          }
        } catch (err) {
          return fail(err instanceof Error ? err.message : String(err))
        }
      },
    }),
  ]
}
