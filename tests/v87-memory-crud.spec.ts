/** v8.7 Wave 1A: 记忆冲突采纳真替换、用户 CRUD/取消常驻、以及 autoMemorize 双点硬门回归。 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { listMemoryPages, MemoryDreamer, MemoryFtsIndex, MemoryWriter, type FactPage, type LedgerPage } from '../src/memory/index.ts'
import { SettingsSchema } from '../src/policy.ts'
import { buildSecretaryTools } from '../src/runtime/secretary-tools.ts'
import { createBackendApp } from '../src/server/app.ts'

const temps: string[] = []
function mkTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  temps.push(dir)
  return dir
}

afterEach(() => {
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true })
})

async function createTestApp() {
  const stateDir = mkTmp('v87-mem-')
  const app = await createBackendApp({ stateDir, includeBuiltinDeposits: false })
  await app.start(0)
  return { app, baseUrl: app.server.baseUrl(), stateDir }
}

async function getJson<T>(url: string, init?: RequestInit): Promise<{ status: number; body: T }> {
  const res = await fetch(url, init)
  return { status: res.status, body: await res.json() as T }
}

function postJson(data: unknown): RequestInit {
  return { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) }
}

function patchJson(data: unknown): RequestInit {
  return { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) }
}

describe('v8.7 memory CRUD, conflict approval & autoMemorize hard gate', () => {
  it('persists proposedStatement on conflict and replaces + tombstones old entries on approve (with secret guard & legacy fallback)', async () => {
    const { app, baseUrl } = await createTestApp()
    try {
      const ref1 = app.host.appender.append({
        id: 'seed-1', stream: 'memory:m2', type: 'trigger.received',
        source: { kind: 'human', ref: 'boss' }, evidence: [], taint: 'trusted', payload: {},
      })
      const ref2 = app.host.appender.append({
        id: 'seed-2', stream: 'memory:m2', type: 'trigger.received',
        source: { kind: 'system', ref: 'dreamer' }, evidence: [], taint: 'trusted', payload: {},
      })
      const first = await app.host.memory.propose({
        layer: 'm2', scope: 'global', sourceType: 'session', sourceRef: ref1, author: 'session',
        statement: '汇报默认使用长表格', topicKey: 'report-style', resident: true,
      })
      expect(first.kind).toBe('accepted')
      if (first.kind !== 'accepted') return

      const conflict = await app.host.memory.propose({
        layer: 'm2', scope: 'global', sourceType: 'inference', sourceRef: ref2, author: 'consolidator',
        statement: '汇报默认只给三行要点', topicKey: 'report-style',
        verbatimQuote: '三行要点', evidenceText: '以后汇报默认只给三行要点',
      })
      expect(conflict.kind).toBe('conflict')
      if (conflict.kind !== 'conflict') return
      expect(conflict.attentionItem.proposedStatement).toBe('汇报默认只给三行要点')

      // Reload from disk to verify codec ATTENTION_FIELDS persisted proposedStatement
      const pages = await listMemoryPages(app.host.memoryDir, ['m6'])
      const persistedItem = (pages[0]!.page as LedgerPage).items.find(i => i.id === conflict.attentionItem.id)
      expect(persistedItem?.proposedStatement).toBe('汇报默认只给三行要点')

      // Secret-shape statement override must return 400 and NOT advance M6 status
      const badApprove = await getJson<{ error: string }>(
        `${baseUrl}/api/memory/attention/${conflict.attentionItem.id}`,
        postJson({ action: 'approve', statement: 'token is sk-1234567890abcdefghijklmnop' }),
      )
      expect(badApprove.status).toBe(400)
      const stillPending = (await listMemoryPages(app.host.memoryDir, ['m6']))[0]!.page as LedgerPage
      expect(stillPending.items.find(i => i.id === conflict.attentionItem.id)?.status).toBe('pending')

      // Approve conflict -> writes replacement, inherits resident: true, tombstones old entry
      const goodApprove = await getJson<{ ok: true; item: { status: string }; entryId?: string; tombstonedIds?: string[] }>(
        `${baseUrl}/api/memory/attention/${conflict.attentionItem.id}`,
        postJson({ action: 'approve' }),
      )
      expect(goodApprove.status).toBe(200)
      expect(goodApprove.body.item.status).toBe('approved')
      expect(goodApprove.body.tombstonedIds).toContain(first.entry.id)

      const listAfter = await getJson<{ entries: Array<{ id: string; statement: string; resident: boolean }>; memoryDir: string }>(`${baseUrl}/api/memory`)
      expect(listAfter.status).toBe(200)
      expect(listAfter.body.memoryDir).toBe(app.host.memory.dir)
      expect(listAfter.body.entries.map(e => e.statement)).toEqual(['汇报默认只给三行要点'])
      expect(listAfter.body.entries[0]!.resident).toBe(true)

      const allAfter = await getJson<{ entries: Array<{ id: string; invalidatedBy?: string; invalidationReason?: string }> }>(`${baseUrl}/api/memory?includeInvalidated=true`)
      const oldEntry = allAfter.body.entries.find(e => e.id === first.entry.id)
      expect(oldEntry?.invalidatedBy).toBeTruthy()
      expect(oldEntry?.invalidationReason).toBe('superseded-by-conflict-approval')

      // Legacy conflict item without proposedStatement falls back to question regex
      const legacyOld = await app.host.memory.propose({
        layer: 'm1', slug: 'legacy-topic', scope: 'global', sourceType: 'session', sourceRef: ref1, author: 'session',
        statement: '旧发布窗口是周二', topicKey: 'release-window',
      })
      expect(legacyOld.kind).toBe('accepted')
      if (legacyOld.kind !== 'accepted') return
      const legacyAtt = await app.host.memory.upsertAttention({
        kind: 'conflict', conflictingEntryIds: [legacyOld.entry.id],
        question: '主题 release-window 同级冲突：现行「旧发布窗口是周二」vs 新提议「新发布窗口是周五」',
        sourceRefs: [ref1, ref2],
      })
      const legacyRes = await getJson<{ ok: true; updatedFacts: boolean }>(
        `${baseUrl}/api/memory/attention/${legacyAtt.item.id}`,
        postJson({ action: 'approve' }),
      )
      expect(legacyRes.status).toBe(200)
      expect(legacyRes.body.updatedFacts).toBe(true)
      const activeM1 = (await listMemoryPages(app.host.memoryDir, ['m1']))[0]!.page as FactPage
      const activeStmts = activeM1.entries.filter(e => !e.invalidatedBy).map(e => e.statement)
      expect(activeStmts).toEqual(['新发布窗口是周五'])
    } finally {
      await app.close()
    }
  })

  it('supports manual create, in-place edit, pin/unpin round-trip, and forget + Undo re-add', async () => {
    const { app, baseUrl } = await createTestApp()
    try {
      // Create m2 (defaults to resident: true)
      const created = await getJson<{ ok: true; entryId: string }>(
        `${baseUrl}/api/memory/entries`,
        postJson({ statement: '回答先给结论再给证据' }),
      )
      expect(created.status).toBe(201)
      expect(created.body.entryId).toBeTruthy()

      // Reject secret shape on create
      const secretCreate = await getJson<{ error: string }>(
        `${baseUrl}/api/memory/entries`,
        postJson({ statement: 'key is ghp_1234567890abcdefghijklmnopqrstuv' }),
      )
      expect(secretCreate.status).toBe(400)

      // Unpin & re-pin round-trip
      const unpin = await getJson<{ ok: true; id: string }>(`${baseUrl}/api/memory/unpin`, postJson({ id: created.body.entryId }))
      expect(unpin.status).toBe(200)
      expect(unpin.body.id).toBe(created.body.entryId)
      let list = await getJson<{ entries: Array<{ id: string; statement: string; resident: boolean }> }>(`${baseUrl}/api/memory`)
      expect(list.body.entries.find(e => e.id === created.body.entryId)?.resident).toBe(false)

      const pin = await getJson<{ ok: true }>(`${baseUrl}/api/memory/pin`, postJson({ entryId: created.body.entryId }))
      expect(pin.status).toBe(200)
      list = await getJson<{ entries: Array<{ id: string; statement: string; resident: boolean }> }>(`${baseUrl}/api/memory`)
      expect(list.body.entries.find(e => e.id === created.body.entryId)?.resident).toBe(true)

      // Edit missing ID -> 404
      const missingEdit = await getJson<{ error: string }>(`${baseUrl}/api/memory/entries/mem-m2-missing`, patchJson({ statement: 'x' }))
      expect(missingEdit.status).toBe(404)

      // Edit with secret -> 400 and preserves old entry
      const badEdit = await getJson<{ error: string }>(`${baseUrl}/api/memory/entries/${created.body.entryId}`, patchJson({ statement: 'sk-1234567890abcdefghijklmnop' }))
      expect(badEdit.status).toBe(400)

      // In-place edit -> new active entry, old tombstoned with 'user-edited'
      const edited = await getJson<{ ok: true; entryId: string; previousId: string }>(
        `${baseUrl}/api/memory/entries/${created.body.entryId}`,
        patchJson({ statement: '回答永远先给一行结论' }),
      )
      expect(edited.status).toBe(200)
      expect(edited.body.previousId).toBe(created.body.entryId)
      expect(edited.body.entryId).not.toBe(created.body.entryId)

      list = await getJson<{ entries: Array<{ id: string; statement: string; resident: boolean }> }>(`${baseUrl}/api/memory`)
      expect(list.body.entries).toHaveLength(1)
      expect(list.body.entries[0]!.statement).toBe('回答永远先给一行结论')

      const full = await getJson<{ entries: Array<{ id: string; invalidationReason?: string }> }>(`${baseUrl}/api/memory?includeInvalidated=true`)
      expect(full.body.entries.find(e => e.id === created.body.entryId)?.invalidationReason).toBe('user-edited')

      // Tombstone (forget) then Undo re-add same statement -> succeeds via overrideTombstone: true
      const tomb = await getJson<{ ok: true }>(`${baseUrl}/api/memory/tombstone`, postJson({ entryId: edited.body.entryId }))
      expect(tomb.status).toBe(200)
      list = await getJson<{ entries: Array<{ id: string; statement: string; resident: boolean }> }>(`${baseUrl}/api/memory`)
      expect(list.body.entries).toHaveLength(0)

      const undo = await getJson<{ ok: true; entryId: string }>(
        `${baseUrl}/api/memory/entries`,
        postJson({ statement: '回答永远先给一行结论', layer: 'm2', resident: true }),
      )
      expect(undo.status).toBe(201)
      list = await getJson<{ entries: Array<{ id: string; statement: string; resident: boolean }> }>(`${baseUrl}/api/memory`)
      expect(list.body.entries.map(e => e.statement)).toEqual(['回答永远先给一行结论'])
    } finally {
      await app.close()
    }
  })

  it('defaults autoMemorize to true and enforces hard gates when false (allows manual dream & manual create)', async () => {
    expect(SettingsSchema.parse({}).autoMemorize).toBe(true)
    const { app, baseUrl } = await createTestApp()
    try {
      app.host.updateSettings({ autoMemorize: false })
      expect(app.host.getSettings().autoMemorize).toBe(false)

      // Automatic triggers must skip immediately
      for (const trigger of ['idle', 'compaction', 'ticket_end', 'scheduled'] as const) {
        const rep = await app.host.dreamer.runNow({ sessionId: 'any-sess', trigger, force: true })
        expect(rep.status).toBe('skipped')
        expect(rep.detail).toBe('auto-memorize-disabled')
      }

      // Manual dream trigger MUST bypass autoMemorize gate
      const manualDream = await app.host.dreamer.runNow({ sessionId: 'no-such-sess', trigger: 'manual', force: true })
      expect(manualDream.detail).not.toBe('auto-memorize-disabled')

      const manualDreamHttp = await getJson<{ ok: true; report?: { detail?: string } }>(
        `${baseUrl}/api/memory/dream`,
        postJson({ sessionId: 'no-such-sess', force: true }),
      )
      expect(manualDreamHttp.status).toBe(200)
      expect(manualDreamHttp.body.report?.detail).not.toBe('auto-memorize-disabled')

      // Manual create endpoint MUST still work when autoMemorize is false
      const created = await getJson<{ ok: true; entryId: string }>(
        `${baseUrl}/api/memory/entries`,
        postJson({ statement: '关闭自动记忆后仍可手动添加' }),
      )
      expect(created.status).toBe(201)

      // Direct unit check on buildSecretaryTools memory_write hard gate
      const tools = buildSecretaryTools({
        memoryDir: app.host.memoryDir, tasks: app.host.tasks, rulings: app.host.rulings,
        memory: app.host.memory, ftsIndex: app.host.ftsIndex, transcriptFts: app.host.transcriptFts,
        epochInjector: app.host.epochInjector, appender: app.host.appender, now: () => new Date(),
        getSessionFile: () => undefined, getLastBossText: () => '记住我喜欢短句',
        appendFeed: () => undefined, isAutoMemorizeEnabled: () => app.host.getSettings().autoMemorize !== false,
      })
      const memWrite = tools.find(t => t.name === 'memory_write')!
      const blocked = await memWrite.execute('call-1', { layer: 'm2', statement: '喜欢短句', verbatimQuote: '喜欢短句', topicKey: 'short-lines' }, undefined, undefined, {} as never)
      const parsed = JSON.parse((blocked.content[0] as { text: string }).text) as { ok: boolean; reason: string }
      expect(parsed).toMatchObject({ ok: false, reason: 'auto-memorize-disabled' })

      // Re-enabling autoMemorize lifts the tool gate
      app.host.updateSettings({ autoMemorize: true })
      const allowed = await memWrite.execute('call-2', { layer: 'm2', statement: '喜欢短句', verbatimQuote: '喜欢短句', topicKey: 'short-lines' }, undefined, undefined, {} as never)
      const allowedParsed = JSON.parse((allowed.content[0] as { text: string }).text) as { kind: string }
      expect(allowedParsed.kind).toBe('accepted')

      // Sanity: standalone MemoryDreamer respects isAutoEnabled callback
      const standalone = new MemoryDreamer({
        memoryDir: app.host.memoryDir, ftsIndex: {} as MemoryFtsIndex, memory: {} as MemoryWriter,
        appender: app.host.appender, policy: { id: 'p', role: 'secretary', maxClearance: 'private', writableLayers: ['m1', 'm2', 'm3', 'm4'] } as never,
        extractFn: async () => { throw new Error('extractFn must not be called when disabled') },
        getCursors: () => ({}), saveCursors: () => {}, now: () => new Date(), isAutoEnabled: () => false,
      })
      const sRep = await standalone.onSessionIdle('s-1')
      expect(sRep).toMatchObject({ status: 'skipped', detail: 'auto-memorize-disabled' })
    } finally {
      await app.close()
    }
  })
})
