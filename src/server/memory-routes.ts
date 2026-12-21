/** 长期记忆治理与自动做梦 HTTP 路由（/api/memory、/api/memory/tombstone、/api/memory/dream、/api/memory/attention/:id）。 */
import { randomUUID } from 'node:crypto'
import { listMemoryPages, ResidentBudgetExceededError, type FactLayer, type FactPage, type LedgerPage, type MemoryPageTarget } from '../memory/index.ts'
import type { SecretaryHost } from '../runtime/secretary-host.ts'
import type { ExtraRouteHandler } from './http-server.ts'

function parseTargetFromRelPath(relPath: string): (Omit<MemoryPageTarget, 'layer'> & { layer: FactLayer }) | undefined {
  const norm = relPath.replace(/\\/g, '/')
  if (norm === 'm2/profile.md') return { layer: 'm2' }
  if (norm === 'm4/patterns.md') return { layer: 'm4' }
  const m1 = /^m1\/([^/]+)\.md$/.exec(norm)
  if (m1) return { layer: 'm1', slug: m1[1]! }
  const m3 = /^m3\/([^/]+)\/([^/]+)\.md$/.exec(norm)
  if (m3) return { layer: 'm3', workspaceKey: m3[1]!, slug: m3[2]! }
  return undefined
}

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

async function findFactEntryTarget(memoryDir: string, entryId: string) {
  const pages = await listMemoryPages(memoryDir, ['m1', 'm2', 'm3', 'm4'])
  for (const item of pages) {
    if (item.page.layer === 'm6') continue
    if ((item.page as FactPage).entries.some(e => e.id === entryId)) return parseTargetFromRelPath(item.relPath)
  }
  return undefined
}

export function createMemoryRoutes(host: SecretaryHost): ExtraRouteHandler {
  return async (req, _res, url, readJson, sendJson) => {
    const method = (req.method ?? 'GET').toUpperCase()
    const p = url.pathname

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
      sendJson(200, { entries, attention, dreamer: host.dreamer.status() })
      return true
    }

    if (method === 'POST' && (p === '/api/memory/tombstone' || p === '/api/memory/pin')) {
      const isPin = p === '/api/memory/pin'
      const body = await readJson<{ entryId?: string; reason?: string }>()
      const entryId = body.entryId?.trim() ?? ''
      if (!entryId) { sendJson(400, { error: 'entryId 不能为空' }); return true }
      const target = await findFactEntryTarget(host.memoryDir, entryId)
      if (!target) { sendJson(404, { error: `未找到记忆条目: ${entryId}` }); return true }
      const reason = body.reason?.trim() || (isPin ? '老板加锁为常驻记忆' : '老板通过记忆治理面手动撤销')
      const sourceRef = appendHumanMemoryRef(host, target.layer, { action: isPin ? 'pin-resident' : 'tombstone', entryId, reason })
      try {
        const res = isPin
          ? await host.memory.pinResident({ target, entryId, sourceRef, author: 'user', reason })
          : await host.memory.tombstone({ target, entryId, sourceRef, author: 'user', reason })
        await host.ftsIndex.rebuild().catch(() => undefined)
        if (isPin) host.epochInjector.markResidentDirty(); else host.epochInjector.invalidateEntry(entryId)
        host.bus.emit('memory.updated', { source: isPin ? 'pin' : 'tombstone', entryId })
        sendJson(200, { ok: true, ...res })
      } catch (err) {
        if (err instanceof ResidentBudgetExceededError) { sendJson(400, { error: err.message, code: err.code }); return true }
        throw err
      }
      return true
    }

    if (method === 'POST' && p === '/api/memory/dream') {
      const body = await readJson<{ sessionId?: string; force?: boolean; runDeep?: boolean }>()
      const sessions = host.traceStore.listSessions()
      const targetSession = body.sessionId?.trim()
        || host.getActiveSecretarySessionId()
        || sessions.at(-1)?.sessionId
      if (!targetSession) {
        sendJson(200, { ok: true, skipped: true, reason: '尚无可巩固的历史会话记录', dreamer: host.dreamer.status() })
        return true
      }
      const report = await host.dreamer.runNow({
        sessionId: targetSession,
        force: body.force !== false,
        runDeep: Boolean(body.runDeep),
        trigger: 'manual',
      })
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
      const id = decodeURIComponent(attMatch[1]!)
      const body = await readJson<{ action?: string }>()
      const action = body.action
      if (action !== 'approve' && action !== 'dismiss' && action !== 'expire') {
        sendJson(400, { error: 'action 必须为 approve / dismiss / expire' })
        return true
      }
      const res = await host.memory.transitionAttention({ id, action }, 'user')
      host.bus.emit('memory.updated', { source: 'attention', attentionId: res.item.id, action, status: res.item.status })
      sendJson(200, { ok: true, ...res })
      return true
    }

    return false
  }
}
