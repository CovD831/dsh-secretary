/** 物理零执行秘书主会话的六项专用工具（派发只读/编码任务、查询状态、提问裁决与记忆读写）。 */
import { randomUUID } from 'node:crypto'
import { defineTool } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import { assembleMemoryPrompt, type EpochMemoryInjector, type MemoryFtsIndex, type MemoryWriter, type TranscriptFtsIndex } from '../memory/index.ts'
import type { SpineAppender } from '../spine/types.ts'
import type { RulingManager } from './rulings.ts'
import type { TaskRunner } from './workers.ts'

export interface SecretaryToolsHost {
  readonly memoryDir: string
  readonly tasks: TaskRunner
  readonly rulings: RulingManager
  readonly memory: MemoryWriter
  readonly ftsIndex: MemoryFtsIndex
  readonly transcriptFts: TranscriptFtsIndex
  readonly epochInjector: EpochMemoryInjector
  readonly appender: SpineAppender
  readonly now: () => Date
  getSessionFile(): string | undefined
  getLastBossText(): string
  appendFeed(entry: {
    readonly id: string
    readonly at: string
    readonly role: 'boss' | 'secretary' | 'system'
    readonly kind: 'message' | 'delivery' | 'ruling' | 'memory'
    readonly text: string
    readonly rulingId?: string
    readonly meta?: Record<string, unknown>
  }): unknown
}

export function buildSecretaryTools(host: SecretaryToolsHost) {
  return [
    defineTool({
      name: 'run_readonly',
      label: 'Run Read-Only Worker',
      description: '派轻量只读子代理查文件/搜代码/看状态（免 Worktree 秒启），默认等待其完成并返回摘要。',
      parameters: Type.Object({
        title: Type.String(),
        prompt: Type.String(),
        workspace: Type.Optional(Type.String()),
        wait: Type.Optional(Type.Boolean()),
      }),
      execute: async (_id, params) => {
        const parentFile = host.getSessionFile()
        const rec = await host.tasks.start({
          mode: 'readonly',
          title: params.title,
          prompt: params.prompt,
          ...(params.workspace ? { workspaceId: params.workspace } : {}),
          ...(parentFile ? { parentSessionFile: parentFile } : {}),
        })
        const final = params.wait === false ? rec : (await host.tasks.waitFor(rec.id)) ?? rec
        return {
          content: [{ type: 'text', text: JSON.stringify({ taskId: final.id, status: final.status, summary: final.delivery?.summary ?? final.error ?? 'running' }) }],
          details: final,
        }
      },
    }),
    defineTool({
      name: 'run_task',
      label: 'Run Coding Task',
      description: '派重轨编码子代理修改代码或执行命令（自动按工作区策略开 Worktree 或原地修改并启用沙箱）。',
      parameters: Type.Object({
        title: Type.String(),
        prompt: Type.String(),
        workspace: Type.Optional(Type.String()),
        editMode: Type.Optional(Type.Union([Type.Literal('worktree'), Type.Literal('in-place')])),
        verifyCommands: Type.Optional(Type.Array(Type.String())),
        wait: Type.Optional(Type.Boolean()),
      }),
      execute: async (_id, params) => {
        const parentFile = host.getSessionFile()
        const rec = await host.tasks.start({
          mode: 'coding',
          title: params.title,
          prompt: params.prompt,
          ...(params.workspace ? { workspaceId: params.workspace } : {}),
          ...(params.editMode ? { editMode: params.editMode } : {}),
          ...(params.verifyCommands ? { verifyCommands: params.verifyCommands } : {}),
          ...(parentFile ? { parentSessionFile: parentFile } : {}),
        })
        const final = params.wait === true ? ((await host.tasks.waitFor(rec.id)) ?? rec) : rec
        return {
          content: [{ type: 'text', text: JSON.stringify({ taskId: final.id, status: final.status, workDir: final.workDir, branch: final.branch, summary: final.delivery?.summary }) }],
          details: final,
        }
      },
    }),
    defineTool({
      name: 'task_status',
      label: 'Task Status',
      description: '查询最近任务状态与持久化交付摘要卡（零延迟非阻塞）。',
      parameters: Type.Object({ taskId: Type.Optional(Type.String()), limit: Type.Optional(Type.Number()) }),
      execute: async (_id, params) => {
        const list = params.taskId ? [host.tasks.get(params.taskId)].filter(Boolean) : host.tasks.list().slice(-(params.limit ?? 10))
        return { content: [{ type: 'text', text: JSON.stringify(list) }], details: list }
      },
    }),
    defineTool({
      name: 'ask_boss',
      label: 'Ask Boss',
      description: '向老板发出带选项的结构化决策卡（最多 3 项）。',
      parameters: Type.Object({
        question: Type.String(),
        options: Type.Array(Type.Object({
          id: Type.String(),
          label: Type.String(),
          consequence: Type.String(),
          recommended: Type.Optional(Type.Boolean()),
        })),
      }),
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
      description: '写入一条长期偏好/事实记忆（必须附带老板原话中的逐字引证）。',
      parameters: Type.Object({
        layer: Type.Union([Type.Literal('m1'), Type.Literal('m2'), Type.Literal('m3')]),
        statement: Type.String(),
        verbatimQuote: Type.String(),
        topicKey: Type.Optional(Type.String()),
        workspaceKey: Type.Optional(Type.String()),
        resident: Type.Optional(Type.Boolean()),
      }),
      execute: async (_id, params) => {
        const bossText = host.getLastBossText()
        if (!bossText.includes(params.verbatimQuote)) {
          return { content: [{ type: 'text', text: JSON.stringify({ ok: false, reason: 'verbatim-quote-mismatch' }) }], details: {} }
        }
        const ref = host.appender.append({
          id: `mem:boss:${randomUUID().slice(0, 10)}`,
          at: host.now().toISOString(),
          stream: `memory:${params.layer}`,
          type: 'trigger.received',
          source: { kind: 'human', ref: 'boss' },
          evidence: [],
          taint: 'trusted',
          payload: { text: bossText },
        })
        const res = await host.memory.propose({
          layer: params.layer,
          scope: params.layer === 'm3' && params.workspaceKey ? `workspace:${params.workspaceKey}` : 'global',
          sourceType: 'user_direct',
          sourceRef: ref,
          author: 'user',
          statement: params.statement,
          verbatimQuote: params.verbatimQuote,
          evidenceText: bossText,
          ...(params.topicKey ? { topicKey: params.topicKey } : {}),
          ...(params.workspaceKey ? { workspaceKey: params.workspaceKey } : {}),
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
