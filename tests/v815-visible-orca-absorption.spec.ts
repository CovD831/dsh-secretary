import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { buildDailyWorkDigest, computeHumanInterventionTax, createEvalRoutes } from '../src/eval/index.ts'
import { ModuleManager } from '../src/modules/loader.ts'
import { applyDeterministicBrowserMedia, buildSettlePageExpression, settleBrowserPageForCapture } from '../src/runtime/browser-check-settle.ts'
import { findChromiumBinary, normalizeBrowserCheckSpec, runBrowserCheck } from '../src/runtime/browser-check.ts'
import { RuntimeEventBus } from '../src/runtime/event-bus.ts'
import { DEFAULT_IM_RULES, ImRuleEngine, inferImActionDirection } from '../src/runtime/im-monitor/index.ts'
import { WorkItemManager } from '../src/runtime/work-items.ts'
import type { TaskRecord } from '../src/runtime/worker-types.ts'
import { createSpineAppender, ensureSpineSchema, REDACTED, redactValue, type SpineEnvelope } from '../src/spine/index.ts'
import { StateStore } from '../src/storage/state-store.ts'

const tempDirs: string[] = []
function makeTemp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(d)
  return d
}

afterEach(() => {
  while (tempDirs.length) {
    try { rmSync(tempDirs.pop()!, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

async function startHttp(handler: (req: IncomingMessage, res: ServerResponse) => void) {
  const srv = createServer(handler)
  await new Promise<void>(r => srv.listen(0, '127.0.0.1', r))
  const port = (srv.address() as { port: number }).port
  return { url: `http://127.0.0.1:${port}`, close: () => new Promise<void>(r => srv.close(() => r())) }
}

function makeEnv(seq: number, type: `${string}.${string}`, at: string, payload: Record<string, unknown>, stream: `${string}:${string}` = 'ticket:t1'): SpineEnvelope<Record<string, unknown>> {
  return {
    v: 1, seq, id: `ev-${seq}`, at, stream, type,
    source: { kind: 'system', ref: 'unit' }, evidence: [], taint: 'trusted', payload,
  }
}

describe('v8.15 [MECH-049] VisibleReader & Orca precision absorption', () => {
  it('1. browser-check-settle: validates spec, applies reduced motion, stays CSP-safe without <style> injection', async () => {
    expect(() => normalizeBrowserCheckSpec({ url: 'http://127.0.0.1:4173', keepAnimations: 'yes' })).toThrow()
    expect(() => normalizeBrowserCheckSpec({ url: 'http://127.0.0.1:4173', settleTimeoutMs: -1 })).toThrow()
    expect(() => normalizeBrowserCheckSpec({ url: 'http://127.0.0.1:4173', settleTimeoutMs: 10_001 })).toThrow()
    const spec = normalizeBrowserCheckSpec({ url: 'http://127.0.0.1:4173', keepAnimations: false, settleTimeoutMs: 650 })
    expect(spec.keepAnimations).toBe(false)
    expect(spec.settleTimeoutMs).toBe(650)

    const calls: Array<{ method: string; params?: Record<string, unknown> }> = []
    const mockCdp = {
      send: async (method: string, params?: Record<string, unknown>) => {
        calls.push({ method, ...(params ? { params } : {}) })
        if (method === 'Runtime.evaluate') throw new Error('eval failed safely')
        return {}
      },
    }
    await applyDeterministicBrowserMedia(mockCdp, true)
    expect(calls).toHaveLength(0)
    await applyDeterministicBrowserMedia(mockCdp, false)
    expect(calls[0]).toEqual({
      method: 'Emulation.setEmulatedMedia',
      params: { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] },
    })

    const expr = buildSettlePageExpression({ keepAnimations: false, innerTimeoutMs: 500 })
    expect(expr).toContain('document.fonts')
    expect(expr).toContain('getAnimations')
    expect(expr).toContain('requestAnimationFrame')
    expect(expr).not.toContain('<style')
    expect(expr).not.toContain('createElement')

    const ac = new AbortController()
    await settleBrowserPageForCapture(mockCdp, { timeoutMs: 0, signal: ac.signal })
    expect(calls).toHaveLength(1)
    await expect(settleBrowserPageForCapture(mockCdp, { timeoutMs: 200, signal: ac.signal })).resolves.toBeUndefined()
    expect(calls).toHaveLength(2)

    const abortedAc = new AbortController()
    abortedAc.abort(new Error('cancelled'))
    await settleBrowserPageForCapture(mockCdp, { timeoutMs: 200, signal: abortedAc.signal })
    expect(calls).toHaveLength(2)
  })

  it.skipIf(!findChromiumBinary())('1b. real headless Chrome CDP settles animated page under strict CSP with zero console errors', async () => {
    const stateDir = makeTemp('bc-settle-cdp-')
    const srv = await startHttp((req, res) => {
      if (req.url === '/favicon.ico') { res.writeHead(204); res.end(); return }
      if (req.url === '/app.css') {
        res.writeHead(200, { 'content-type': 'text/css; charset=utf-8' })
        res.end('@keyframes slideIn{from{opacity:.1}to{opacity:1}} #box{animation:slideIn .8s linear forwards;width:120px;height:40px}')
        return
      }
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'content-security-policy': "default-src 'self'",
      })
      res.end('<!doctype html><html><head><title>CSP Animated</title><link rel="stylesheet" href="/app.css"></head><body><div id="box">Ready</div></body></html>')
    })
    try {
      const res = await runBrowserCheck({
        url: srv.url,
        waitMs: 50,
        settleTimeoutMs: 900,
        captureScreenshot: true,
        assertions: [{ kind: 'selector_exists', selector: '#box' }, { kind: 'text_contains', selector: '#box', text: 'Ready' }],
      }, { stateDir })
      expect(res.status).toBe('pass')
      expect(res.consoleErrors).toEqual([])
      expect(res.pageErrors).toEqual([])
      expect(res.screenshotFile).toBeTruthy()
    } finally {
      await srv.close()
    }
  }, 30_000)

  it('2. redact.ts scrubs Chinese credentials/OTPs/mnemonics and spares ordinary business numbers & keys', () => {
    const sensitive = [
      { input: '您的短信验证码是 839204 请勿泄露', banned: ['839204'] },
      { input: '登录密码：MySuperPass99', banned: ['MySuperPass99'] },
      { input: '动态口令=651209', banned: ['651209'] },
      { input: '654321 是您的安全验证码', banned: ['654321'] },
      { input: '助记词：witch collapse practice feed shame open', banned: ['witch', 'collapse'] },
      { input: '登录密码："QuotedPass123"', banned: ['QuotedPass123'], expectQuoted: true },
    ]
    for (const tc of sensitive) {
      const res = redactValue(tc.input)
      expect(res.value).toContain(REDACTED)
      for (const secret of tc.banned) expect(res.value).not.toContain(secret)
      if (tc.expectQuoted) expect(res.value).toContain(`"${REDACTED}"`)
    }

    const objRes = redactValue({
      访问令牌: 'cn-tok-1',
      密码强度: '高',
      token统计: 12,
      nested: { 密钥: 'sec-val' },
    })
    expect(objRes.value.访问令牌).toBe(REDACTED)
    expect(objRes.value.密码强度).toBe('高')
    expect(objRes.value.token统计).toBe(12)
    expect(objRes.value.nested.密钥).toBe(REDACTED)

    const ordinary = [
      '2026-12-27',
      '2026 / 12 / 27',
      '14:30:00',
      '1280 × 800',
      '禅道 2395 已发测试环境',
      '工单号: 102400',
      '预算 5000 万元',
      'tokenCount=10',
      '按Token计费',
      'Google密码管理工具',
      '登录密码错误',
    ]
    for (const text of ordinary) {
      const res = redactValue(text)
      expect(res.value).toBe(text)
      expect(res.redacted).toEqual([])
    }

    const dir = makeTemp('spine-cn-redact-')
    const store = new StateStore(join(dir, 's.sqlite'))
    ensureSpineSchema(store.db)
    const appender = createSpineAppender(store, { kick: () => {} })
    const ref = appender.append({
      id: 'cn-1', stream: 'ticket:cn', type: 'ticket.accepted',
      source: { kind: 'system', ref: 'test' }, evidence: [], taint: 'trusted',
      payload: { text: '登录密码：SecretCn88，验证码 445566', 访问令牌: 'tok-cn-999' },
    })
    const row = store.db.prepare('SELECT value FROM event_spine WHERE seq = ?').get(ref.seq) as { value: string }
    expect(row.value).not.toContain('SecretCn88')
    expect(row.value).not.toContain('445566')
    expect(row.value).not.toContain('tok-cn-999')
    expect(row.value).toContain(REDACTED)
    store.close()
  })

  it('3. computeHumanInterventionTax computes wait percentiles, counts, and honest tri-state autonomous rate', async () => {
    const empty = computeHumanInterventionTax([])
    expect(empty.settledTicketCount).toBe(0)
    expect(empty.autonomousSettleRate).toBeNull()
    expect(empty.medianHumanWaitMs).toBeNull()
    expect(empty.p95HumanWaitMs).toBeNull()
    expect(empty.maxHumanWaitMs).toBeNull()

    const events: SpineEnvelope[] = [
      makeEnv(1, 'ruling.queued', '2026-12-27T09:00:00.000Z', { rulingId: 'r1', kind: 'tool_approval', ticketId: 't1' }, 'ticket:t1'),
      makeEnv(2, 'ruling.decided', '2026-12-27T09:00:01.000Z', { rulingId: 'r1', kind: 'tool_approval', decision: 'approve', ticketId: 't1' }, 'ticket:t1'),
      makeEnv(3, 'ruling.queued', '2026-12-27T09:01:00.000Z', { rulingId: 'r2', kind: 'tool_approval', ticketId: 't1' }, 'ticket:t1'),
      makeEnv(4, 'ruling.decided', '2026-12-27T09:01:05.000Z', { rulingId: 'r2', kind: 'tool_approval', decision: 'reject', falseBlock: true, ticketId: 't1' }, 'ticket:t1'),
      makeEnv(5, 'ruling.queued', '2026-12-27T09:02:00.000Z', { rulingId: 'r3', kind: 'secretary_ask', ticketId: 't2' }, 'ticket:t2'),
      makeEnv(6, 'ruling.decided', '2026-12-27T09:02:10.000Z', { rulingId: 'r3', kind: 'secretary_ask', decision: 'approve', ticketId: 't2' }, 'ticket:t2'),
      makeEnv(7, 'ruling.queued', '2026-12-27T09:03:00.000Z', { rulingId: 'r4', kind: 'tool_approval', ticketId: 't5' }, 'ticket:t5'),
      makeEnv(8, 'thread.steered', '2026-12-27T09:04:00.000Z', { ticketId: 't2' }, 'ticket:t2'),
      makeEnv(9, 'ticket.ended', '2026-12-27T09:05:00.000Z', { ticketId: 't1', outcome: 'completed' }, 'ticket:t1'),
      makeEnv(10, 'ticket.ended', '2026-12-27T09:06:00.000Z', { ticketId: 't2', outcome: 'completed' }, 'ticket:t2'),
      makeEnv(11, 'ticket.ended', '2026-12-27T09:07:00.000Z', { ticketId: 't3', outcome: 'completed' }, 'ticket:t3'),
      makeEnv(12, 'task.completed', '2026-12-27T09:08:00.000Z', { taskId: 't4' }, 'ticket:t4'),
    ]
    const tax = computeHumanInterventionTax(events)
    expect(tax).toEqual({
      queuedCount: 4,
      decidedCount: 3,
      pendingCount: 1,
      toolApprovalCount: 3,
      secretaryAskCount: 1,
      approveCount: 2,
      rejectCount: 1,
      falseBlockCount: 1,
      steerCount: 1,
      totalHumanWaitMs: 16_000,
      medianHumanWaitMs: 5_000,
      p95HumanWaitMs: 10_000,
      maxHumanWaitMs: 10_000,
      settledTicketCount: 4,
      autonomousTicketCount: 2,
      autonomousSettleRate: 0.5,
    })

    const dir = makeTemp('eval-human-tax-')
    const store = new StateStore(join(dir, 'state.sqlite'))
    ensureSpineSchema(store.db)
    const appender = createSpineAppender(store, { kick: () => {} })
    appender.append({
      id: 'q1', at: '2026-12-27T09:00:00.000Z', stream: 'ticket:t10', type: 'ruling.queued',
      source: { kind: 'system', ref: 'test' }, evidence: [], taint: 'trusted', payload: { rulingId: 'r10', kind: 'tool_approval', ticketId: 't10' },
    })
    appender.append({
      id: 'd1', at: '2026-12-27T09:00:03.000Z', stream: 'ticket:t10', type: 'ruling.decided',
      source: { kind: 'human', ref: 'boss' }, evidence: [], taint: 'trusted', payload: { rulingId: 'r10', kind: 'tool_approval', decision: 'approve', ticketId: 't10' },
    })
    appender.append({
      id: 'e1', at: '2026-12-27T09:01:00.000Z', stream: 'ticket:t10', type: 'ticket.ended',
      source: { kind: 'system', ref: 'test' }, evidence: [], taint: 'trusted', payload: { ticketId: 't10', outcome: 'completed' },
    })
    const fakeHost = {
      stateDir: dir, memoryDir: join(dir, 'memory'), store,
      tasks: { list: () => [] }, workItems: { list: () => [] }, getSettings: () => ({ workspaces: [] }),
    }
    const route = createEvalRoutes(fakeHost as never, new ModuleManager({ moduleDirs: [], store, appender }))
    const srv = await startHttp((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const sendJson = (s: number, b: unknown) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(b)) }
      const readJson = async <T = Record<string, unknown>>() => ({}) as T
      void route(req, res, url, readJson, sendJson).then(h => { if (!h) { res.writeHead(404); res.end() } })
    })
    try {
      const resp = await fetch(`${srv.url}/api/eval/human-tax`)
      expect(resp.status).toBe(200)
      const json = await resp.json() as { totalHumanWaitMs: number; settledTicketCount: number }
      expect(json.totalHumanWaitMs).toBe(3000)
      expect(json.settledTicketCount).toBe(1)
    } finally {
      await srv.close()
      store.close()
    }
  })

  it('4. IM actionDirection, WorkItem active-watch close guard & force close, and zero-screenshot daily digest', async () => {
    const engine = new ImRuleEngine({ ...DEFAULT_IM_RULES, selfAliases: ['老王'] })
    const msgBase = { platform: 'wechat' as const, source: 'usernoted' as const, chatId: 'c1', chatName: '研发群', isGroup: true, timestamp: 1700000000, truncated: false, mediaTypes: [], urls: [], rawMeta: {} }
    expect(engine.evaluate({ ...msgBase, eventId: 'i1', sender: '产品经理', text: '@老王 请确认发布单' }).actionDirection).toBe('assign_in')
    expect(engine.evaluate({ ...msgBase, eventId: 'i2', sender: '老王', text: '@小李 今天下班前处理' }).actionDirection).toBe('assign_out')
    expect(engine.evaluate({ ...msgBase, eventId: 'i3', sender: '同事A', text: '今天下午 15:00 上线同步' }).actionDirection).toBe('sync')
    expect(inferImActionDirection({ sender: '路人', text: '周末天气不错' }, { isSelfMention: false, hasActionCue: false })).toBeUndefined()

    const store = new StateStore(':memory:')
    const bus = new RuntimeEventBus()
    const wiMgr = new WorkItemManager(store, bus, () => new Date('2026-12-27T10:00:00.000Z'))
    const wi = wiMgr.create({ title: '跟进线上发布', kind: 'matter', watchId: 'w-active' })
    expect(wiMgr.checkCloseGuard(wi, [], [], [{ id: 'w-active', status: 'active', kind: 'reminder' }]).ok).toBe(true)
    expect(wiMgr.checkCloseGuard(wi, [], [], [{ id: 'w-active', status: 'active', kind: 'url' }]).ok).toBe(false)
    expect(wiMgr.checkCloseGuard(wi, [], [], [{ id: 'w-active', status: 'snoozed', kind: 'url' }]).ok).toBe(true)

    let err409: { statusCode?: number; blockers?: string[] } | undefined
    try { wiMgr.close(wi.id, { tasks: [], rulings: [], watches: [{ id: 'w-active', status: 'triggered', kind: 'command', workItemId: wi.id }] }) } catch (e) { err409 = e as { statusCode?: number; blockers?: string[] } }
    expect(err409?.statusCode).toBe(409)
    expect(err409?.blockers?.[0]).toContain('w-active')

    let err400: { statusCode?: number } | undefined
    try { wiMgr.close(wi.id, { tasks: [], rulings: [], watches: [{ id: 'w-active', status: 'active', kind: 'url' }], force: true }) } catch (e) { err400 = e as { statusCode?: number } }
    expect(err400?.statusCode).toBe(400)

    const forced = wiMgr.close(wi.id, { tasks: [], rulings: [], watches: [{ id: 'w-active', status: 'active', kind: 'url' }], force: true, note: '已线下核实取消跟踪' })
    expect(forced.status).toBe('done')

    const tMorning = new Date(2026, 11, 27, 8, 30, 0).toISOString()
    const tAfternoon = new Date(2026, 11, 27, 14, 15, 0).toISOString()
    const sigMorningSec = Math.floor(new Date(2026, 11, 27, 8, 45, 0).getTime() / 1000)
    const sigAfternoonSec = Math.floor(new Date(2026, 11, 27, 14, 20, 0).getTime() / 1000)

    const tasks: TaskRecord[] = [
      { id: 'tk-1', mode: 'coding', title: '修复支付 vaultSecret123 逻辑', prompt: 'p', workDir: '/tmp/r', editMode: 'worktree', status: 'completed', createdAt: tMorning, endedAt: tMorning },
      { id: 'tk-2', mode: 'coding', title: '下午需求', prompt: 'p', workDir: '/tmp/r', editMode: 'worktree', status: 'completed', createdAt: tAfternoon, endedAt: tAfternoon },
    ]
    const digest = buildDailyWorkDigest({
      date: '2026-12-27',
      since: '12:00',
      events: [
        makeEnv(1, 'ruling.queued', tMorning, { rulingId: 'rm', kind: 'tool_approval', ticketId: 'tk-1' }, 'ticket:tk-1'),
        makeEnv(2, 'ruling.queued', tAfternoon, { rulingId: 'ra', kind: 'tool_approval', ticketId: 'tk-2' }, 'ticket:tk-2'),
        makeEnv(3, 'ruling.decided', new Date(2026, 11, 27, 14, 15, 4).getTime() ? new Date(2026, 11, 27, 14, 15, 4).toISOString() : tAfternoon, { rulingId: 'ra', kind: 'tool_approval', decision: 'approve', ticketId: 'tk-2' }, 'ticket:tk-2'),
        makeEnv(4, 'ticket.ended', tAfternoon, { ticketId: 'tk-2', outcome: 'completed' }, 'ticket:tk-2'),
      ],
      tasks,
      workItems: [wi],
      threads: [{ id: 'th-1', title: '工位检查 vaultSecret123', harness: 'pi', status: 'idle', updatedAt: tAfternoon }],
      imSignals: [
        { signal_id: 's1', priority: 'P1', platform: 'wechat', chat_id: 'c1', chat_name: '群A', sender: '张三', title: '早间', summary: '麻烦看下早间问题', action_needed: true, suggested_action: '', matched_rules: [], source_event_ids: [], raw_excerpt: '麻烦看下早间问题', created_at: sigMorningSec },
        { signal_id: 's2', priority: 'P0', platform: 'wechat', chat_id: 'c1', chat_name: '群A', sender: '产品', title: '午后', summary: '@老王 请确认 vaultSecret123', action_needed: true, suggested_action: '', is_mention: true, matched_rules: [], source_event_ids: [], raw_excerpt: '@老王 请确认 vaultSecret123', created_at: sigAfternoonSec },
      ],
      selfAliases: ['老王'],
      getVaultSecrets: () => ['vaultSecret123'],
    })
    expect(digest.imIncluded).toBe(true)
    expect(digest.tasks.map(t => t.id)).toEqual(['tk-2'])
    expect(digest.threads[0]?.title).not.toContain('vaultSecret123')
    expect(digest.imSignals).toHaveLength(1)
    expect(digest.imSignals[0]?.summary).not.toContain('vaultSecret123')
    expect(digest.actionSummary).toEqual({ assignInCount: 1, assignOutCount: 0, syncCount: 0 })
    expect(digest.humanTax.queuedCount).toBe(1)

    const dir = makeTemp('eval-digest-http-')
    const fileStore = new StateStore(join(dir, 'state.sqlite'))
    ensureSpineSchema(fileStore.db)
    const fileAppender = createSpineAppender(fileStore, { kick: () => {} })
    const fakeHost = {
      stateDir: dir, memoryDir: join(dir, 'memory'), store: fileStore,
      tasks: { list: () => tasks }, workItems: { list: () => [wi] }, getSettings: () => ({ workspaces: [] }),
    }
    const fakeIm = {
      dbStore: { listSignals: () => [{ signal_id: 's2', priority: 'P0', platform: 'wechat', chat_id: 'c1', chat_name: '群A', sender: '产品', title: '午后', summary: '@老王 请确认', action_needed: true, suggested_action: '', is_mention: true, matched_rules: [], source_event_ids: [], raw_excerpt: '@老王 请确认', created_at: sigAfternoonSec }] },
      getPublicConfig: () => ({ rules: { selfAliases: ['老王'] } }),
    }
    const route = createEvalRoutes(
      fakeHost as never,
      new ModuleManager({ moduleDirs: [], store: fileStore, appender: fileAppender }),
      { get: () => undefined, list: () => [] },
      { imMonitor: fakeIm as never, getVaultSecrets: () => ['vaultSecret123'] },
    )
    const srv = await startHttp((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const sendJson = (s: number, b: unknown) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(b)) }
      const readJson = async <T = Record<string, unknown>>() => ({}) as T
      void route(req, res, url, readJson, sendJson).then(h => { if (!h) { res.writeHead(404); res.end() } })
    })
    try {
      const badDate = await fetch(`${srv.url}/api/eval/daily-digest?date=2026-02-31`)
      expect(badDate.status).toBe(400)

      const loopbackRes = await fetch(`${srv.url}/api/eval/daily-digest?date=2026-12-27&since=12:00`)
      expect(loopbackRes.status).toBe(200)
      const loopbackJson = await loopbackRes.json() as { imIncluded: boolean; imSignals: unknown[] }
      expect(loopbackJson.imIncluded).toBe(true)
      expect(loopbackJson.imSignals).toHaveLength(1)

      const remoteRes = await fetch(`${srv.url}/api/eval/daily-digest?date=2026-12-27&since=12:00`, {
        headers: { 'x-dsh-relay-hop': '1' },
      })
      expect(remoteRes.status).toBe(200)
      const remoteJson = await remoteRes.json() as { imIncluded: boolean; imSignals: unknown[] }
      expect(remoteJson.imIncluded).toBe(false)
      expect(remoteJson.imSignals).toEqual([])
    } finally {
      await srv.close()
      fileStore.close()
      store.close()
    }
  })
})
