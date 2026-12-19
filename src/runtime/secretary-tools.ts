/** 物理零执行秘书主会话的六项专用工具（派发只读/编码任务、查询状态、提问裁决与记忆读写）。 */
import { createHash, randomUUID } from 'node:crypto'
import { defineTool } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import { assembleMemoryPrompt, type EpochMemoryInjector, type MemoryFtsIndex, type MemoryWriter, type TranscriptFtsIndex } from '../memory/index.ts'
import { redactValue } from '../spine/redact.ts'
import type { SpineAppender } from '../spine/types.ts'
import type { RulingManager } from './rulings.ts'
import { formatInlineReadonlyPayload, waitForInlineReadonly } from './secretary-context.ts'
import { formatTaskDetailPayload } from './secretary-tool-format.ts'
import { buildFallbackBrief } from './task-distiller.ts'
import { acceptanceFromRunTask } from './work-item-acceptance.ts'
import type { WorkItemManager } from './work-items.ts'
import type { TaskRunner } from './workers.ts'
import { resolveWorkItemForRef } from './worktree-rework-helper.ts'

const HarnessParam = Type.Optional(Type.Union([
  Type.Literal('pi'), Type.Literal('claude'), Type.Literal('codex'),
  Type.Literal('dsh'), Type.Literal('opencode'), Type.Literal('agy'), Type.Literal('gemini'),
], { description: '默认留空遵循老板配置；除非老板明确点名，严禁擅自填写外部 CLI' }))

export interface SecretaryToolsHost {
  readonly memoryDir: string
  readonly tasks: TaskRunner
  readonly rulings: RulingManager
  readonly workItems?: WorkItemManager
  readonly memory: MemoryWriter
  readonly ftsIndex: MemoryFtsIndex
  readonly transcriptFts: TranscriptFtsIndex
  readonly epochInjector: EpochMemoryInjector
  readonly appender: SpineAppender
  readonly now: () => Date
  readonly inlineReadonlyTimeoutMs?: number
  getSessionFile(): string | undefined
  getLastBossText(): string; getPinnedWorkspaceId?: () => string | undefined
  onTaskDispatched?: (taskId: string) => void
  onInlineReadonlyDone?: (taskId: string) => void
  appendFeed(entry: {
    readonly id: string; readonly at: string; readonly role: 'boss' | 'secretary' | 'system'
    readonly kind: 'message' | 'delivery' | 'ruling' | 'memory'; readonly text: string
    readonly rulingId?: string; readonly meta?: Record<string, unknown>
  }): unknown
}

export function buildSecretaryTools(host: SecretaryToolsHost) {
  return [
    defineTool({
      name: 'run_readonly',
      label: 'Run Read-Only Worker',
      description: '在后台异步派发只读子代理查文件/搜代码/分析项目（免 Worktree 秒启；单个简单快查可传 waitInline: true 在 6s 内同轮带回结果，并行/耗时侦察省略）。宽泛调研优先收束为 1 个任务，harness 默认必须留空，严禁擅自填写。',
      parameters: Type.Object({
        title: Type.String(), prompt: Type.String(), workspace: Type.Optional(Type.String({ description: '目标工作区 ID（多工作区时务必填已注册 ID；留空按内容唯一命中自动匹配或回退默认）' })),
        harness: HarnessParam, workItemId: Type.Optional(Type.String()), waitInline: Type.Optional(Type.Boolean()),
      }),
      execute: async (_id, params, signal) => {
        const parentFile = host.getSessionFile(), wsId = params.workspace || host.getPinnedWorkspaceId?.()
        const rec = await host.tasks.start({
          mode: 'readonly', title: params.title, prompt: params.prompt,
          ...(wsId ? { workspaceId: wsId } : {}),
          ...(params.harness ? { harness: params.harness } : {}),
          ...(params.workItemId ? { workItemId: params.workItemId } : {}),
          ...(parentFile ? { parentSessionFile: parentFile } : {}),
        })
        if (params.waitInline && !signal?.aborted) {
          const done = await waitForInlineReadonly(host.tasks, rec.id, host.inlineReadonlyTimeoutMs, signal)
          if (done && (done.status === 'completed' || done.status === 'failed' || done.status === 'cancelled' || done.status === 'interrupted')) {
            host.onInlineReadonlyDone?.(rec.id)
            return { content: [{ type: 'text', text: formatInlineReadonlyPayload(done) }], details: done }
          }
        }
        host.onTaskDispatched?.(rec.id)
        return {
          content: [{ type: 'text', text: JSON.stringify({
            taskId: rec.id, status: rec.status, mode: 'readonly', workDir: rec.workDir, dispatched: true,
            harness: rec.harness, ...(rec.workItemId ? { workItemId: rec.workItemId } : {}),
            hint: '已安排后台查看。只用 1 句自然短人话告知老板即可（≤25字，勿复读需求，勿提只读侦察/文件名/函数名）。',
          }) }],
          details: rec,
        }
      },
    }),
    defineTool({
      name: 'run_task',
      label: 'Run Coding Task',
      description: '在后台异步派发编码子代理修改代码或执行命令（严格继承工作区隔离策略如 Worktree 与沙箱，立即返回 taskId）。若刚用 run_readonly 侦察过，必须把已定位的精确文件路径、行号、关键符号与测试命令直接贴入 prompt；harness 默认必须留空，严禁擅自填写。',
      parameters: Type.Object({
        title: Type.String(),
        prompt: Type.String(),
        workspace: Type.Optional(Type.String({ description: '目标工作区 ID（多工作区时务必填已注册 ID；留空按内容唯一命中自动匹配或回退默认）' })),
        verifyCommands: Type.Optional(Type.Array(Type.String())),
        harness: HarnessParam, workItemId: Type.Optional(Type.String()), doneMeans: Type.Optional(Type.String()), declaredPaths: Type.Optional(Type.Array(Type.String())),
        acceptanceItems: Type.Optional(Type.Array(Type.Object({ id: Type.Optional(Type.String()), criterion: Type.String(), command: Type.Optional(Type.String()), required: Type.Optional(Type.Boolean()),
          browserCheck: Type.Optional(Type.Object({ url: Type.String(), captureScreenshot: Type.Optional(Type.Boolean()), assertions: Type.Optional(Type.Array(Type.Union([Type.Object({ kind: Type.Literal('selector_exists'), selector: Type.String() }), Type.Object({ kind: Type.Literal('text_contains'), text: Type.String(), selector: Type.Optional(Type.String()) }), Type.Object({ kind: Type.Literal('no_horizontal_overflow') }), Type.Object({ kind: Type.Literal('title_contains'), text: Type.String() })]))) })) }))), protectedPaths: Type.Optional(Type.Array(Type.String())),
      }),
      execute: async (_id, params) => {
        const parentFile = host.getSessionFile(), acceptance = acceptanceFromRunTask(params), wsId = params.workspace || host.getPinnedWorkspaceId?.()
        let createdId: string | undefined, workItemId = params.workItemId
        const wi = workItemId ? resolveWorkItemForRef(host.workItems, id => host.tasks.get(id), workItemId) : undefined
        if (!workItemId && (params.doneMeans?.trim() || acceptance) && host.workItems) {
          createdId = host.workItems.create({
            title: params.title, ...(params.doneMeans?.trim() ? { doneMeans: params.doneMeans.trim() } : {}),
            ...(acceptance ? { acceptance } : {}), ...(wsId ? { workspaceId: wsId } : {}),
          }).id
          workItemId = createdId
        } else if (wi && acceptance) host.workItems?.updateAcceptance(wi.id, acceptance)
        let rec: Awaited<ReturnType<typeof host.tasks.start>>
        try {
          rec = await host.tasks.start({
            mode: 'coding',
            title: params.title,
            prompt: params.prompt,
            ...(wsId ? { workspaceId: wsId } : {}),
            ...(params.verifyCommands ? { verifyCommands: params.verifyCommands } : {}),
            ...(params.harness ? { harness: params.harness } : {}),
            ...(params.declaredPaths?.length ? { declaredPaths: params.declaredPaths } : {}),
            ...(workItemId ? { workItemId } : {}),
            ...(parentFile ? { parentSessionFile: parentFile } : {}),
          })
        } catch (err) {
          if (createdId) {
            try { host.workItems?.close(createdId, { tasks: [], rulings: [], cancel: true, note: '任务启动失败自动取消' }) } catch { /* ignore */ }
          }
          throw err
        }
        const outWorkItemId = rec.workItemId ?? workItemId
        host.onTaskDispatched?.(rec.id)
        return {
          content: [{ type: 'text', text: JSON.stringify({
            taskId: rec.id, status: rec.status, mode: 'coding', workDir: rec.workDir, branch: rec.branch, dispatched: true,
            harness: rec.harness, ...(outWorkItemId ? { workItemId: outWorkItemId } : {}),
            hint: '已安排后台修改。只用 1 句自然短人话告知老板即可（≤25字，勿复读需求，勿提 worktree/编码任务/锁定改动/文件名）。',
          }) }],
          details: rec,
        }
      },
    }),
    defineTool({
      name: 'task_status',
      label: 'Task Status',
      description: '查询后台任务状态（不传 taskId 返回精简列表与 brief；传 taskId 默认返回 ≤4KB 详情与 patch 统计，需要完整补丁时设 includeFullPatch=true）。',
      parameters: Type.Object({ taskId: Type.Optional(Type.String()), limit: Type.Optional(Type.Number()), includeFullPatch: Type.Optional(Type.Boolean()) }),
      execute: async (_id, params) => {
        if (params.taskId) { const out = formatTaskDetailPayload(host.tasks.get(params.taskId), params.includeFullPatch); return { content: [{ type: 'text', text: out.text }], details: out.details } }
        const all = host.tasks.list(), limit = params.limit ?? 10, byStatus: Record<string, number> = {}
        for (const r of all) byStatus[r.status] = (byStatus[r.status] ?? 0) + 1
        const items: readonly unknown[] = all.slice(-limit).map(rec => ({
          id: rec.id, title: rec.title, mode: rec.mode, status: rec.status, ...(rec.harness ? { harness: rec.harness } : {}), ...(rec.workItemId ? { workItemId: rec.workItemId } : {}),
          createdAt: rec.createdAt, ...(rec.endedAt ? { endedAt: rec.endedAt } : {}), ...(rec.error ? { error: rec.error } : {}),
          ...(rec.delivery ? { changedFiles: rec.delivery.changedFiles, durationMs: rec.delivery.durationMs, briefStatus: rec.delivery.briefStatus, brief: rec.delivery.brief?.trim() || buildFallbackBrief(rec) } : {}),
        }))
        const payload = { total: all.length, truncated: all.length > limit, byStatus, items }
        return { content: [{ type: 'text', text: JSON.stringify(payload) }], details: items }
      },
    }),
    defineTool({
      name: 'ask_boss',
      label: 'Ask Boss',
      description: '向老板发出带选项的结构化决策卡（最多 3 项）。',
      parameters: Type.Object({ question: Type.String(), options: Type.Array(Type.Object({ id: Type.String(), label: Type.String(), consequence: Type.String(), recommended: Type.Optional(Type.Boolean()) })) }),
      execute: async (_id, params) => {
        const item = host.rulings.enqueueQuestion({ question: params.question, options: params.options.slice(0, 3) })
        host.appendFeed({ id: `ask-${item.id}`, at: item.createdAt, role: 'secretary', kind: 'ruling', text: item.question, rulingId: item.id, meta: { options: item.options } })
        return { content: [{ type: 'text', text: JSON.stringify({ rulingId: item.id, status: item.status }) }], details: item }
      },
    }),
    defineTool({
      name: 'memory_recall',
      label: 'Memory Recall',
      description: '检索 M1–M6 持久化记忆与历史对话转录。',
      parameters: Type.Object({ query: Type.String(), includeTranscript: Type.Optional(Type.Boolean()) }),
      execute: async (_id, params) => {
        const caller = { role: 'secretary' as const, maxClearance: 'private' as const }
        const assembled = await assembleMemoryPrompt({ dir: host.memoryDir, caller, query: params.query, ftsIndex: host.ftsIndex, now: host.now() })
        const hits = params.includeTranscript ? await host.transcriptFts.search(params.query, caller, { limit: 5 }) : []
        const text = [assembled.text, ...hits.map(h => `[Transcript ${h.sessionId}#${h.seq}] ${h.snippet}`)].filter(Boolean).join('\n') || '未检索到相关记忆'
        return { content: [{ type: 'text', text }], details: { count: assembled.retrievedEntries.length + hits.length } }
      },
    }),
    defineTool({
      name: 'memory_write',
      label: 'Memory Write',
      description: '写入一条长期偏好/事实记忆（必须附带老板原话中的逐字引证）。layer 说明：m2=老板个人长期偏好/汇报规范/禁忌红线（最常用）；m1=通用事实/人物背景；m3=指定工作区知识（须填 workspaceKey）。',
      parameters: Type.Object({
        layer: Type.Union([Type.Literal('m1'), Type.Literal('m2'), Type.Literal('m3')]),
        statement: Type.String(), verbatimQuote: Type.String(),
        slug: Type.Optional(Type.String()), topicKey: Type.Optional(Type.String()),
        workspaceKey: Type.Optional(Type.String()), resident: Type.Optional(Type.Boolean()),
      }),
      execute: async (_id, params) => {
        const bossText = host.getLastBossText()
        const quote = params.verbatimQuote.trim().replace(/^[「“"'`]+|[」”"'`]+$/g, '').trim()
        if (!quote || !bossText.includes(quote)) {
          return { content: [{ type: 'text', text: JSON.stringify({ ok: false, reason: 'verbatim-quote-mismatch', hint: 'verbatimQuote 必须是老板本轮原话的连续子串' }) }], details: {} }
        }
        if (params.layer === 'm3' && !params.workspaceKey?.trim()) {
          return { content: [{ type: 'text', text: JSON.stringify({ ok: false, reason: 'missing-workspace-key', hint: '写入 m3 必须提供 workspaceKey；若为老板个人偏好请改用 layer="m2"' }) }], details: {} }
        }
        const rawSlug = (params.slug || params.topicKey || '').trim()
        const asciiSlug = rawSlug.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64)
        const safeSlug = asciiSlug || (rawSlug ? `topic-${createHash('sha1').update(rawSlug).digest('hex').slice(0, 10)}` : 'general')
        const ref = host.appender.append({
          id: `mem:boss:${randomUUID().slice(0, 10)}`, at: host.now().toISOString(),
          stream: `memory:${params.layer}`, type: 'trigger.received',
          source: { kind: 'human', ref: 'boss' }, evidence: [], taint: 'trusted', payload: { text: bossText },
        })
        const res = await host.memory.propose({
          layer: params.layer, scope: params.layer === 'm3' && params.workspaceKey ? `workspace:${params.workspaceKey.trim()}` : 'global',
          sourceType: 'user_direct', sourceRef: ref, author: 'user',
          statement: params.statement, verbatimQuote: quote, evidenceText: bossText,
          ...(params.layer === 'm1' || params.layer === 'm3' ? { slug: safeSlug } : {}),
          ...(params.topicKey ? { topicKey: params.topicKey } : {}),
          ...(params.workspaceKey ? { workspaceKey: params.workspaceKey.trim() } : {}),
          ...(params.resident !== undefined ? { resident: params.resident } : {}),
        })
        if (res.kind === 'accepted') {
          await host.ftsIndex.rebuild().catch(() => undefined)
          host.epochInjector.invalidateEntry(res.entry.id)
        }
        return { content: [{ type: 'text', text: JSON.stringify(res) }], details: res }
      },
    }),
  ]
}
