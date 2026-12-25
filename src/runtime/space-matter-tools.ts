/** 总秘受控空间提议（先卡审批、批后落盘）与长期事项工具（space_list / space_propose / workitem_*）。 */
import { defineTool } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import type { ApprovalMode } from '../policy.ts'
import { createNamedSpaceOnHost } from '../server/workspace-extras.ts'
import { assertValidNamedSpaceId, GENERAL_SPACE_ID } from '../workspaces/general-space.ts'
import type { RulingRecord } from './rulings.ts'
import type { SecretaryHost } from './secretary-host.ts'

const KV_PENDING_SPACE_PROPOSALS = 'v89-pending-space-proposals'

export interface PendingSpaceProposal {
  readonly rulingId: string
  readonly id: string
  readonly description?: string
  readonly approvalMode?: ApprovalMode
  readonly createdAt: string
}

const okJson = (data: Record<string, unknown>) => ({
  content: [{ type: 'text' as const, text: JSON.stringify({ ok: true, ...data }) }],
  details: data,
})

const errJson = (error: string, extra?: Record<string, unknown>) => ({
  content: [{ type: 'text' as const, text: JSON.stringify({ ok: false, error, ...(extra ?? {}) }) }],
  details: { ok: false, error, ...(extra ?? {}) },
})

function loadProposals(host: SecretaryHost): PendingSpaceProposal[] {
  return host.store.getRaw<PendingSpaceProposal[]>(KV_PENDING_SPACE_PROPOSALS) ?? []
}

function saveProposals(host: SecretaryHost, items: readonly PendingSpaceProposal[]): void {
  host.store.setRaw(KV_PENDING_SPACE_PROPOSALS, items.slice(-40))
}

export function attachSpaceProposalListener(host: SecretaryHost): () => void {
  return host.bus.subscribe(ev => {
    if (ev.type !== 'ruling.decided') return
    const ruling = ev.data as RulingRecord | undefined
    if (!ruling?.id) return
    const all = loadProposals(host)
    const prop = all.find(p => p.rulingId === ruling.id)
    if (!prop) return
    saveProposals(host, all.filter(p => p.rulingId !== ruling.id))
    if (ruling.decision !== 'approve' || ruling.selectedOptionId === 'reject') return
    const at = ruling.decidedAt ?? new Date().toISOString()
    try {
      const created = createNamedSpaceOnHost(host, {
        id: prop.id,
        ...(prop.description ? { description: prop.description } : {}),
        ...(prop.approvalMode ? { approvalMode: prop.approvalMode } : {}),
        sourceKind: 'secretary',
        sourceRef: 'space_propose',
      })
      host.appendFeed({
        id: `space-created-${prop.id}-${ruling.id}`, at, role: 'system', kind: 'delivery',
        text: `已创建通用空间「${created.space.id}」${created.space.description ? `（${created.space.description}）` : ''}`,
      })
    } catch (err) {
      host.appendFeed({
        id: `space-failed-${prop.id}-${ruling.id}`, at, role: 'system', kind: 'message',
        text: `空间「${prop.id}」创建未完成：${err instanceof Error ? err.message : String(err)}`,
      })
    }
  })
}

export function buildSpaceMatterSecretaryTools(host: SecretaryHost) {
  return [
    defineTool({
      name: 'space_list',
      label: 'List Workspaces & Spaces',
      description: '列出当前已注册的 Git 工作区与命名通用空间。',
      parameters: Type.Object({}),
      execute: async () => {
        const items = host.getSettings().workspaces.map(w => ({
          id: w.id, kind: w.kind ?? 'git', ...(w.description ? { description: w.description } : {}),
          repository: w.repository, editMode: w.editMode ?? 'worktree',
        }))
        return okJson({ items, count: items.length })
      },
    }),
    defineTool({
      name: 'space_propose',
      label: 'Propose Named Space',
      description: '向老板提议创建一个持久化的非 Git 命名通用空间（只发决策卡等待老板拍板，绝不在未批前落盘）。',
      parameters: Type.Object({
        id: Type.String({ description: '小写字母开头的短英文标识，如 douyin-ops、trip-japan' }),
        description: Type.Optional(Type.String({ description: '一句话用途说明（≤ 200 字）' })),
        approvalMode: Type.Optional(Type.Union([Type.Literal('always-ask'), Type.Literal('smart-auto'), Type.Literal('full-trust')])),
      }),
      execute: async (_id, params) => {
        let cleanId: string
        try { cleanId = assertValidNamedSpaceId(params.id) } catch (err) {
          return errJson(err instanceof Error ? err.message : String(err))
        }
        if (host.getSettings().workspaces.some(w => w.id === cleanId)) {
          return errJson(`空间或工作区 "${cleanId}" 已存在`)
        }
        const pending = loadProposals(host)
        const existing = pending.find(p => p.id === cleanId)
        if (existing) return okJson({ pendingApproval: true, rulingId: existing.rulingId, id: cleanId })

        const desc = params.description?.trim().slice(0, 200)
        const question = desc ? `是否创建通用空间「${cleanId}」？（用途：${desc}）` : `是否创建通用空间「${cleanId}」？`
        const item = host.rulings.enqueueQuestion({
          question,
          options: [
            { id: 'create', label: `创建空间 ${cleanId}`, consequence: '在受管空间目录创建独立产物区与隔离记忆', recommended: true },
            { id: 'reject', label: '暂不创建', consequence: '取消本次空间创建提议' },
          ],
        })
        saveProposals(host, [...pending, {
          rulingId: item.id, id: cleanId, ...(desc ? { description: desc } : {}),
          ...(params.approvalMode ? { approvalMode: params.approvalMode } : {}), createdAt: item.createdAt,
        }])
        host.appendFeed({
          id: `ask-${item.id}`, at: item.createdAt, role: 'secretary', kind: 'ruling',
          text: item.question, rulingId: item.id, meta: { options: item.options },
        })
        return okJson({ pendingApproval: true, rulingId: item.id, id: cleanId })
      },
    }),
    defineTool({
      name: 'workitem_list',
      label: 'List WorkItems / Matters',
      description: '列出当前进行中或历史的代码交付单与长期持续事项（含关联追踪 watchIds 与最新观察笔记）。',
      parameters: Type.Object({
        includeClosed: Type.Optional(Type.Boolean()),
        kind: Type.Optional(Type.Union([Type.Literal('code'), Type.Literal('matter')])),
      }),
      execute: async (_id, params) => {
        const items = host.workItems.list()
          .filter(w => params.includeClosed === true || (w.status !== 'done' && w.status !== 'cancelled'))
          .filter(w => !params.kind || (w.kind ?? 'code') === params.kind)
          .slice(-30)
          .map(w => ({
            id: w.id, number: w.number, kind: w.kind ?? 'code', title: w.title, status: w.status,
            ...(w.workspaceId ? { workspaceId: w.workspaceId } : {}),
            ...(w.doneMeans ? { doneMeans: w.doneMeans } : {}),
            ...(w.expiresAt ? { expiresAt: w.expiresAt } : {}),
            taskCount: w.taskIds.length,
            ...(w.watchIds?.length ? { watchIds: w.watchIds } : {}),
            ...(w.notes?.length ? { latestNote: w.notes.at(-1) } : {}),
          }))
        return okJson({ items, count: items.length })
      },
    }),
    defineTool({
      name: 'workitem_create',
      label: 'Create Ongoing Matter',
      description: '为老板明确交代的跨轮次持续事项建档（必须填明确的完成标准 doneMeans，支持挂载 watch_create 自动盯梢）。',
      parameters: Type.Object({
        title: Type.String({ description: '事项简短标题' }),
        doneMeans: Type.String({ description: '必填：明确可核查的完成标准（避免僵尸事项）' }),
        workspaceId: Type.Optional(Type.String({ description: '所属工作区、命名空间 ID 或 general' })),
        ttlDays: Type.Optional(Type.Number({ description: '有效期天数（默认 14，上限 90）' })),
      }),
      execute: async (_id, params) => {
        const title = params.title.trim(), doneMeans = params.doneMeans.trim()
        if (!title || !doneMeans) return errJson('必须提供非空标题 title 与完成标准 doneMeans')
        const rawWs = params.workspaceId?.trim()
        let effectiveWsId: string | undefined
        let spaceKind: 'workspace' | 'general' | undefined
        if (rawWs === GENERAL_SPACE_ID) {
          spaceKind = 'general'
        } else if (rawWs) {
          const ws = host.getSettings().workspaces.find(w => w.id === rawWs)
          if (!ws) return errJson(`找不到工作区或空间 "${rawWs}"`)
          effectiveWsId = ws.id
          spaceKind = ws.kind === 'space' ? 'general' : 'workspace'
        }
        try {
          const item = host.workItems.create({
            title, kind: 'matter', doneMeans,
            ...(effectiveWsId ? { workspaceId: effectiveWsId } : {}),
            ...(spaceKind ? { spaceKind } : {}),
            ...(params.ttlDays !== undefined ? { ttlDays: params.ttlDays } : {}),
          })
          return okJson({ workItemId: item.id, number: item.number, status: item.status, expiresAt: item.expiresAt })
        } catch (err) {
          return errJson(err instanceof Error ? err.message : String(err))
        }
      },
    }),
    defineTool({
      name: 'workitem_close',
      label: 'Close WorkItem / Matter',
      description: '将指定长期事项或交付单结项（done）或取消（cancel），并自动关闭名下尚未结束的关联追踪项。',
      parameters: Type.Object({
        workItemId: Type.String(),
        cancel: Type.Optional(Type.Boolean()),
        note: Type.Optional(Type.String()),
      }),
      execute: async (_id, params) => {
        try {
          const closed = host.workItems.close(params.workItemId.trim(), {
            tasks: host.tasks.list(), rulings: host.rulings.list(),
            ...(params.note?.trim() ? { note: params.note.trim() } : {}),
            ...(params.cancel === true ? { cancel: true } : {}),
          })
          return okJson({ workItemId: closed.id, status: closed.status })
        } catch (err) {
          const blockers = err && typeof err === 'object' && Array.isArray((err as { blockers?: unknown }).blockers)
            ? (err as { blockers: unknown[] }).blockers.map(String) : undefined
          return errJson(err instanceof Error ? err.message : String(err), blockers ? { blockers } : undefined)
        }
      },
    }),
  ]
}
