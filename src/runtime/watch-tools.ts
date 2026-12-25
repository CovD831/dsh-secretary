/** 物理零执行总秘的追踪关注事项工具（watch_create / watch_list / watch_resolve）。 */
import { defineTool } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import type { WatchKind, WatchManager, WatchUrgency } from './watches.ts'

export function buildWatchSecretaryTools(getWatches: () => WatchManager | undefined) {
  return [
    defineTool({
      name: 'watch_create',
      label: 'Create Watch / Follow-up',
      description: '为老板创建一条可自动追踪的关注事项（定时提醒 reminder、盯子会话进展 thread、盯公开网页变化 url、或只读命令变化 command）；支持自然语言 onlyWhen 过滤条件，减少打扰。',
      parameters: Type.Object({
        title: Type.String({ description: '简短清晰的关注事项标题' }),
        kind: Type.Union([Type.Literal('reminder'), Type.Literal('thread'), Type.Literal('url'), Type.Literal('command')]),
        urgency: Type.Optional(Type.Union([Type.Literal('now'), Type.Literal('digest')], { description: 'now=触发立即推主频道；digest=汇总进需我关注收件箱' })),
        dueAt: Type.Optional(Type.String({ description: 'kind=reminder 时必填，ISO-8601 时间戳' })),
        threadId: Type.Optional(Type.String({ description: 'kind=thread 时必填，目标子会话 ID' })),
        targetUrl: Type.Optional(Type.String({ description: 'kind=url 时必填，公开 http/https 地址' })),
        workspace: Type.Optional(Type.String({ description: 'kind=command 时的目标工作区 ID' })),
        checkCommand: Type.Optional(Type.String({ description: 'kind=command 时必填，安全只读命令' })),
        onlyWhen: Type.Optional(Type.String({ description: '可选：自然语言过滤条件（仅在命中该条件时打扰老板）' })),
        intervalMinutes: Type.Optional(Type.Number({ description: '轮询间隔分钟数（默认 5，最小 1）' })),
        workItemId: Type.Optional(Type.String({ description: '可选：挂靠所属长期事项或交付单 ID（wi-xxx）' })),
        ttlDays: Type.Optional(Type.Number({ description: '可选：有效期天数（非提醒类默认 14 天，上限 90 天）' })),
      }),
      execute: async (_id, params) => {
        const fail = (error: string): { content: [{ type: 'text'; text: string }]; details: Record<string, unknown> } => ({
          content: [{ type: 'text', text: JSON.stringify({ ok: false, error }) }],
          details: { ok: false, error },
        })
        const wm = getWatches()
        if (!wm) return fail('追踪引擎未就绪')
        try {
          const item = wm.create({
            title: params.title,
            kind: params.kind as WatchKind,
            ...(params.urgency ? { urgency: params.urgency as WatchUrgency } : {}),
            ...(params.dueAt ? { dueAt: params.dueAt } : {}),
            ...(params.threadId ? { threadId: params.threadId } : {}),
            ...(params.workItemId ? { workItemId: params.workItemId } : {}),
            ...(params.targetUrl ? { targetUrl: params.targetUrl } : {}),
            ...(params.workspace ? { workspaceId: params.workspace } : {}),
            ...(params.checkCommand ? { checkCommand: params.checkCommand } : {}),
            ...(params.onlyWhen ? { onlyWhen: params.onlyWhen } : {}),
            ...(params.ttlDays !== undefined ? { ttlDays: params.ttlDays } : {}),
            ...(params.intervalMinutes !== undefined ? { intervalMs: Math.max(1, params.intervalMinutes) * 60_000 } : {}),
          })
          return {
            content: [{ type: 'text' as const, text: JSON.stringify({ ok: true, watchId: item.id, title: item.title, kind: item.kind, urgency: item.urgency, status: item.status, ...(item.workItemId ? { workItemId: item.workItemId } : {}), ...(item.expiresAt ? { expiresAt: item.expiresAt } : {}) }) }],
            details: { ok: true, watch: item } as Record<string, unknown>,
          }
        } catch (err) {
          return fail(err instanceof Error ? err.message : String(err))
        }
      },
    }),
    defineTool({
      name: 'watch_list',
      label: 'List Watches',
      description: '列出当前活跃或已触发的追踪关注事项列表。',
      parameters: Type.Object({
        includeClosed: Type.Optional(Type.Boolean({ description: '是否包含已完成/已取消的历史项' })),
      }),
      execute: async (_id, params) => {
        const wm = getWatches()
        if (!wm) return { content: [{ type: 'text' as const, text: JSON.stringify({ watches: [] }) }], details: { count: 0 } }
        const watches = wm.list({ includeClosed: params.includeClosed === true }).slice(0, 25).map(w => ({
          id: w.id, title: w.title, kind: w.kind, status: w.status, urgency: w.urgency,
          ...(w.dueAt ? { dueAt: w.dueAt } : {}), ...(w.threadId ? { threadId: w.threadId } : {}),
          ...(w.workItemId ? { workItemId: w.workItemId } : {}), ...(w.expiresAt ? { expiresAt: w.expiresAt } : {}),
          ...(w.onlyWhen ? { onlyWhen: w.onlyWhen } : {}), ...(w.lastObservation ? { lastObservation: w.lastObservation } : {}),
        }))
        return { content: [{ type: 'text' as const, text: JSON.stringify({ watches }) }], details: { count: watches.length } }
      },
    }),
    defineTool({
      name: 'watch_resolve',
      label: 'Resolve Watch',
      description: '将指定追踪事项标记为已完成（done）、取消（cancel）、延后（snooze）或重新激活（reactivate）。',
      parameters: Type.Object({
        watchId: Type.String(),
        action: Type.Union([Type.Literal('done'), Type.Literal('cancel'), Type.Literal('snooze'), Type.Literal('reactivate')]),
        snoozeMinutes: Type.Optional(Type.Number()),
      }),
      execute: async (_id, params) => {
        const fail = (error: string): { content: [{ type: 'text'; text: string }]; details: Record<string, unknown> } => ({
          content: [{ type: 'text', text: JSON.stringify({ ok: false, error }) }],
          details: { ok: false, error },
        })
        const wm = getWatches()
        if (!wm) return fail('追踪引擎未就绪')
        try {
          const updated = wm.resolve(params.watchId.trim(), params.action, {
            ...(params.snoozeMinutes !== undefined ? { snoozeMs: Math.max(1, params.snoozeMinutes) * 60_000 } : {}),
          })
          return {
            content: [{ type: 'text' as const, text: JSON.stringify({ ok: true, watchId: updated.id, status: updated.status }) }],
            details: { ok: true, watch: updated } as Record<string, unknown>,
          }
        } catch (err) {
          return fail(err instanceof Error ? err.message : String(err))
        }
      },
    }),
  ]
}
