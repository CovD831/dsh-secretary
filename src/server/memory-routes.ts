/** 长期记忆治理与自动做梦 HTTP 路由（含 CRUD、取消常驻与冲突采纳闭环）。 */
import { randomUUID } from 'node:crypto'
import {
  approveConflictAttention, createUserMemoryEntry, editUserMemoryEntry,
  findFactEntryTarget, listMemoryPages, ResidentBudgetExceededError,
  type FactLayer, type FactPage, type LedgerPage,
} from '../memory/index.ts'
import type { SecretaryHost } from '../runtime/secretary-host.ts'
import type { ExtraRouteHandler } from './http-server.ts'

function appendHumanMemoryRef(host: SecretaryHost, layer: FactLayer, payload: Record<string, unknown>) {
  return host.appender.append({
    id: `mem:${String(payload.action)}:${randomUUID().slice(0, 10)}`,
    at: new Date().toISOString(),
    stream: `memory:${layer}`,
    type: 'trigger.received',
    source: { kind: 'human', ref: 'boss' },
    evidence: [],
    taint: 'trusted',
    payload,
  })
}

async function refreshMemory(host: SecretaryHost, event: Record<string, unknown>, markResident = true, invalidateId?: string) {
  await host.ftsIndex.rebuild().catch(() => undefined)
  if (markResident) host.epochInjector.markResidentDirty()
  else if (invalidateId) host.epochInjector.invalidateEntry(invalidateId)
  host.bus.emit('memory.updated', event)
}

function safeDecode(raw: string): string {
  try { return decodeURIComponent(raw) } catch { throw Object.assign(new Error('URL 参数编码非法'), { statusCode: 400 }) }
}

export function createMemoryRoutes(host: SecretaryHost): ExtraRouteHandler {
  const crudDeps = { memoryDir: host.memoryDir, writer: host.memory, appender: host.appender }
  return async (req, _res, url, readJson, sendJson) => {
    const method = (req.method ?? 'GET').toUpperCase()
    const p = url.pathname
    try {

    if (method === 'GET' && p === '/api/memory') {
      const includeInvalidated = url.searchParams.get('includeInvalidated') === 'true'
      const pages = await listMemoryPages(host.memoryDir, ['m1', 'm2', 'm3', 'm4', 'm6'])
      const entries: Array<Record<string, unknown>> = []
      let attention: LedgerPage['items'] = []
      for (const item of pages) {
        if (item.page.layer === 'm6') {
          attention = (item.page as LedgerPage).items
          continue
        }
        const fp = item.page as FactPage
        for (const e of fp.entries) {
          if (!includeInvalidated && e.invalidatedBy) continue
          entries.push({
            id: e.id, layer: fp.layer, pagePath: item.relPath, statement: e.statement, scope: e.scope,
            sourceType: e.sourceType, observedAt: e.observedAt, resident: Boolean(e.resident),
            ...(e.topicKey ? { topicKey: e.topicKey } : {}),
            ...(e.verbatimQuote ? { verbatimQuote: e.verbatimQuote } : {}),
            ...(e.invalidatedBy ? { invalidatedBy: e.invalidatedBy, invalidationReason: e.invalidationReason } : {}),
          })
        }
      }
      sendJson(200, { entries, attention, dreamer: host.dreamer.status(), memoryDir: host.memory.dir })
      return true
    }

    if (method === 'POST' && p === '/api/memory/entries') {
      const body = await readJson<{ statement?: string; layer?: string; workspaceKey?: string; resident?: boolean; clearance?: string }>()
      const res = await createUserMemoryEntry(crudDeps, body)
      if (!res.ok) { sendJson(res.status, { error: res.error, ...(res.code ? { code: res.code } : {}) }); return true }
      await refreshMemory(host, { source: 'user-create', entryId: res.entryId })
      sendJson(201, { ok: true, entryId: res.entryId, result: res.result })
      return true
    }

    const entryMatch = /^\/api\/memory\/entries\/([^/]+)$/.exec(p)
    if (method === 'PATCH' && entryMatch) {
      const id = safeDecode(entryMatch[1]!)
      const body = await readJson<{ statement?: string; layer?: string; resident?: boolean }>()
      const res = await editUserMemoryEntry(crudDeps, id, body)
      if (!res.ok) { sendJson(res.status, { error: res.error, ...(res.code ? { code: res.code } : {}) }); return true }
      await refreshMemory(host, { source: 'user-edit', entryId: res.entryId, previousId: id })
      sendJson(200, { ok: true, entryId: res.entryId, previousId: id })
      return true
    }

    if (method === 'POST' && (p === '/api/memory/tombstone' || p === '/api/memory/pin' || p === '/api/memory/unpin')) {
      const isPin = p === '/api/memory/pin'
      const isUnpin = p === '/api/memory/unpin'
      const body = await readJson<{ id?: unknown; entryId?: unknown; reason?: unknown }>()
      const normEntryId = typeof body.entryId === 'string' ? body.entryId.trim() : ''
      const normId = typeof body.id === 'string' ? body.id.trim() : ''
      if (normEntryId && normId && normEntryId !== normId) { sendJson(400, { error: 'entryId 与 id 不一致' }); return true }
      const entryId = normEntryId || normId
      if (!entryId) { sendJson(400, { error: isUnpin ? 'id 不能为空' : 'entryId 不能为空' }); return true }
      if (body.reason !== undefined && typeof body.reason !== 'string') { sendJson(400, { error: 'reason 必须为字符串' }); return true }
      const target = await findFactEntryTarget(host.memoryDir, entryId)
      if (!target) { sendJson(404, { error: `未找到记忆条目: ${entryId}` }); return true }
      const action = isPin ? 'pin-resident' : isUnpin ? 'demote-resident' : 'tombstone'
      const reason = (typeof body.reason === 'string' ? body.reason.trim() : '') || (isPin ? '老板加锁为常驻记忆' : isUnpin ? '老板取消常驻记忆' : '老板通过记忆治理面手动撤销')
      const sourceRef = appendHumanMemoryRef(host, target.layer, { action, entryId, reason })
      try {
        const res = isPin
          ? await host.memory.pinResident({ target, entryId, sourceRef, author: 'user', reason })
          : isUnpin
            ? await host.memory.demoteResident({ target, entryId, sourceRef, author: 'user', reason })
            : await host.memory.tombstone({ target, entryId, sourceRef, author: 'user', reason })
        await refreshMemory(host, { source: isPin ? 'pin' : isUnpin ? 'unpin' : 'tombstone', entryId }, isPin || isUnpin, entryId)
        sendJson(200, isUnpin ? { ok: true, id: entryId } : { ok: true, ...res })
      } catch (err) {
        if (err instanceof ResidentBudgetExceededError) { sendJson(400, { error: err.message, code: err.code }); return true }
        throw err
      }
      return true
    }

    if (method === 'POST' && p === '/api/memory/dream') {
      const body = await readJson<{ sessionId?: unknown; force?: boolean; runDeep?: boolean }>()
      if (body.sessionId !== undefined && typeof body.sessionId !== 'string') { sendJson(400, { error: 'sessionId 必须为字符串' }); return true }
      const sessions = host.traceStore.listSessions()
      const targetSession = (typeof body.sessionId === 'string' ? body.sessionId.trim() : '') || host.getActiveSecretarySessionId() || sessions.at(-1)?.sessionId
      if (!targetSession) {
        sendJson(200, { ok: true, skipped: true, reason: '尚无可巩固的历史会话记录', dreamer: host.dreamer.status() })
        return true
      }
      const report = await host.dreamer.runNow({ sessionId: targetSession, force: body.force !== false, runDeep: Boolean(body.runDeep), trigger: 'manual' })
      await host.ftsIndex.rebuild().catch(() => undefined)
      host.epochInjector.markResidentDirty()
      if (report.accepted > 0 || report.conflicted > 0) {
        host.bus.emit('memory.updated', { source: 'dream', trigger: report.trigger, accepted: report.accepted, conflicted: report.conflicted })
      }
      sendJson(200, { ok: true, report, dreamer: host.dreamer.status() })
      return true
    }

    const attMatch = /^\/api\/memory\/attention\/([^/]+)$/.exec(p)
    if (method === 'POST' && attMatch) {
      const id = safeDecode(attMatch[1]!)
      const body = await readJson<{ action?: string; statement?: unknown }>()
      const action = body.action
      if (action !== 'approve' && action !== 'dismiss' && action !== 'expire') {
        sendJson(400, { error: 'action 必须为 approve / dismiss / expire' })
        return true
      }
      if (body.statement !== undefined && typeof body.statement !== 'string') {
        sendJson(400, { error: 'statement 必须为字符串' })
        return true
      }
      if (action === 'approve') {
        const res = await approveConflictAttention(crudDeps, id, typeof body.statement === 'string' ? body.statement : undefined)
        if (!res.ok) { sendJson(res.status, { error: res.error, ...(res.code ? { code: res.code } : {}) }); return true }
        if (res.updatedFacts) { await host.ftsIndex.rebuild().catch(() => undefined); host.epochInjector.markResidentDirty() }
        host.bus.emit('memory.updated', { source: 'attention', attentionId: res.item.id, action, status: res.item.status })
        sendJson(200, res)
        return true
      }
      const res = await host.memory.transitionAttention({ id, action }, 'user')
      host.bus.emit('memory.updated', { source: 'attention', attentionId: res.item.id, action, status: res.item.status })
      sendJson(200, { ok: true, ...res })
      return true
    }

    return false
    } catch (err) {
      if (err instanceof SyntaxError) { sendJson(400, { error: `JSON 请求体格式非法：${err.message}` }); return true }
      const status = err && typeof err === 'object' ? (err as { statusCode?: unknown }).statusCode : undefined
      if (typeof status === 'number' && status >= 400 && status < 500) {
        sendJson(status, { error: err instanceof Error ? err.message : String(err) }); return true
      }
      throw err
    }
  }
}
