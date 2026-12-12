import { createHmac } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ConnectorVault } from '../src/runtime/connectors/vault.ts'
import { RuntimeEventBus } from '../src/runtime/event-bus.ts'
import { maskWebhookUrl, NotificationDispatcher } from '../src/runtime/notifications.ts'
import { createNotificationRoutes } from '../src/server/notification-routes.ts'
import { StateStore } from '../src/storage/state-store.ts'

const dirs: string[] = []
const servers: Array<{ close: (cb?: () => void) => void }> = []

function makeEnv() {
  const dir = mkdtempSync(join(tmpdir(), 'v4-p1-notif-'))
  dirs.push(dir)
  return { dir, store: new StateStore(join(dir, 'state.sqlite')), vault: new ConnectorVault(dir), bus: new RuntimeEventBus() }
}

async function startWebhookReceiver() {
  const received: Array<{ path: string; body: Record<string, unknown> }> = []
  const srv = createServer(async (req, res) => {
    const url = req.url ?? '/'
    if (url === '/redirect') { res.writeHead(302, { location: 'http://127.0.0.1/other' }).end(); return }
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c))
    const raw = Buffer.concat(chunks).toString('utf8')
    received.push({ path: url, body: raw ? JSON.parse(raw) as Record<string, unknown> : {} })
    res.writeHead(200, { 'content-type': 'application/json' }).end('{"code":0}')
  })
  await new Promise<void>(resolve => srv.listen(0, '127.0.0.1', resolve))
  servers.push(srv)
  return { baseUrl: `http://127.0.0.1:${(srv.address() as AddressInfo).port}`, received }
}

async function startRouteServer(notifier: NotificationDispatcher) {
  const handler = createNotificationRoutes(notifier)
  const srv = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const readJson = async <T>() => {
      const chunks: Buffer[] = []
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c))
      const t = Buffer.concat(chunks).toString('utf8').trim()
      return (t ? JSON.parse(t) : {}) as T
    }
    const sendJson = (status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body)) }
    if (!(await handler(req, res, url, readJson, sendJson))) sendJson(404, { error: 'not found' })
  })
  await new Promise<void>(resolve => srv.listen(0, '127.0.0.1', resolve))
  servers.push(srv)
  return `http://127.0.0.1:${(srv.address() as AddressInfo).port}`
}

afterEach(() => {
  while (servers.length) servers.pop()?.close()
  while (dirs.length) { try { rmSync(dirs.pop()!, { recursive: true, force: true }) } catch { /* ignore */ } }
})

describe('P1 Notifications: Vault, SSRF, Native Payloads, Bus Dedup & HTTP Routes', () => {
  it('delivers Feishu (HMAC-SHA256 signed), Telegram and Generic payloads with zero plaintext leak', async () => {
    const { store, vault } = makeEnv()
    const { baseUrl, received } = await startWebhookReceiver()
    const secret = 'feishu-signing-secret-xyz', fixedNow = new Date('2026-12-12T10:00:00.000Z')
    const notifier = new NotificationDispatcher({ store, vault, now: () => fixedNow })

    notifier.upsert('fs-bot', { name: '飞书群', kind: 'feishu', allowPrivateHost: true, events: ['ruling_queued'], webhookUrl: `${baseUrl}/hook/secret-token-abcd`, secret })
    notifier.upsert('tg-bot', { name: 'TG', kind: 'telegram', allowPrivateHost: true, events: ['ruling_queued'], webhookUrl: `${baseUrl}/bot123456:TokenXYZ/sendMessage`, chatId: '-1009988' })
    notifier.upsert('gen-hook', { name: 'Generic', kind: 'generic', allowPrivateHost: true, events: ['ruling_queued'], webhookUrl: `${baseUrl}/webhook/supersecret1234` })

    expect(JSON.stringify(store.getRaw('v4-notifications'))).not.toContain('secret-token-abcd')
    expect(JSON.stringify(store.getRaw('v4-notifications'))).not.toContain(secret)
    expect(maskWebhookUrl('https://open.feishu.cn/open-apis/bot/v2/hook/secret1234abcd')).toBe('https://open.feishu.cn/open-apis/bot/v2/hook/****abcd')

    await notifier.dispatch({ event: 'ruling_queued', severity: 'error', title: '越权审批', summary: '需要老板裁决', workspaceId: 'ws-1' })

    expect(received).toHaveLength(3)
    const fsMsg = received.find(r => r.path.startsWith('/hook/'))!.body
    expect(fsMsg.msg_type).toBe('interactive')
    expect((fsMsg.card as { header: { template: string } }).header.template).toBe('red')
    const expectedTs = String(Math.floor(fixedNow.getTime() / 1000))
    expect(fsMsg.timestamp).toBe(expectedTs)
    expect(fsMsg.sign).toBe(createHmac('sha256', `${expectedTs}\n${secret}`).update('').digest('base64'))
    expect(received.find(r => r.path.endsWith('/sendMessage'))!.body).toEqual({ chat_id: '-1009988', text: '越权审批\n需要老板裁决\n[ws-1]' })
    expect(received.find(r => r.path.startsWith('/webhook/'))!.body).toMatchObject({ event: 'ruling_queued', severity: 'error', title: '越权审批', summary: '需要老板裁决', workspaceId: 'ws-1', source: 'dsh-secretary' })
  })

  it('blocks loopback/private SSRF by default, allows when allowPrivateHost=true, and rejects 3xx redirects', async () => {
    const { store, vault } = makeEnv()
    const { baseUrl, received } = await startWebhookReceiver()
    const notifier = new NotificationDispatcher({ store, vault })

    notifier.upsert('blocked', { kind: 'generic', allowPrivateHost: false, events: ['ruling_queued'], webhookUrl: `${baseUrl}/hook/1` })
    const resBlocked = await notifier.testChannel('blocked')
    expect(resBlocked.ok).toBe(false)
    expect(resBlocked.error).toMatch(/私网|本机/)
    expect(received).toHaveLength(0)

    notifier.upsert('redir', { kind: 'generic', allowPrivateHost: true, events: ['ruling_queued'], webhookUrl: `${baseUrl}/redirect` })
    const resRedir = await notifier.testChannel('redir')
    expect(resRedir.ok).toBe(false)
    expect(resRedir.error).toContain('重定向')
  })

  it('subscribes to RuntimeEventBus events and deduplicates by dedupKey', async () => {
    const { store, vault, bus } = makeEnv()
    const { baseUrl, received } = await startWebhookReceiver()
    const notifier = new NotificationDispatcher({ store, vault })
    notifier.upsert('all-ev', { kind: 'generic', allowPrivateHost: true, events: ['ruling_queued', 'acceptance_halted', 'thread_needs_boss', 'watch_triggered'], webhookUrl: `${baseUrl}/bus/hook1234` })

    const unsub = notifier.attachBus(bus)
    bus.emit('ruling.queued', { id: 'r-1', question: '允许删除?', workspaceId: 'w1' })
    bus.emit('ruling.queued', { id: 'r-1', question: '允许删除?', workspaceId: 'w1' })
    bus.emit('workitem.updated', { id: 'wi-1', title: '修复测试', latestAcceptanceReport: { haltedReason: '2-strike', at: 't1' } })
    bus.emit('workitem.updated', { id: 'wi-1', title: '修复测试', latestAcceptanceReport: { haltedReason: '2-strike', at: 't1' } })
    bus.emit('thread.updated', { id: 'th-1', title: '线程1', lastReport: { needsBoss: true, turnId: 'turn-1', brief: '请拍板' } })
    bus.emit('watch.updated', { id: 'wa-1', title: 'CI 监控', status: 'triggered', lastTriggeredAt: 't2', lastObservation: '失败' })

    await new Promise(r => setTimeout(r, 80))
    unsub()
    expect(received.map(r => r.body.event)).toEqual(['ruling_queued', 'acceptance_halted', 'thread_needs_boss', 'watch_triggered'])
  })

  it('serves HTTP CRUD + /test without exposing plaintext webhookUrl or secret', async () => {
    const { store, vault } = makeEnv()
    const { baseUrl } = await startWebhookReceiver()
    const notifier = new NotificationDispatcher({ store, vault })
    const apiBase = await startRouteServer(notifier)

    const putRes = await fetch(`${apiBase}/api/notifications/feishu-main`, {
      method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: '主群通知', kind: 'feishu', allowPrivateHost: true, events: ['ruling_queued', 'acceptance_halted'], webhookUrl: `${baseUrl}/hook/very-secret-path-9999`, secret: 'top-secret-sign-key' }),
    })
    expect(putRes.status).toBe(200)

    const getRes = await fetch(`${apiBase}/api/notifications`)
    const getText = await getRes.text()
    expect(getRes.status).toBe(200)
    expect(getText).not.toContain('very-secret-path-9999')
    expect(getText).not.toContain('top-secret-sign-key')
    const getBody = JSON.parse(getText) as { items: Array<{ id: string; urlMasked?: string; secretConfigured: boolean }> }
    expect(getBody.items[0]?.urlMasked).toContain('****9999')
    expect(getBody.items[0]?.secretConfigured).toBe(true)

    const testRes = await fetch(`${apiBase}/api/notifications/feishu-main/test`, { method: 'POST' })
    expect(testRes.status).toBe(200)
    expect(await testRes.json()).toMatchObject({ ok: true, status: 200 })

    const delRes = await fetch(`${apiBase}/api/notifications/feishu-main`, { method: 'DELETE' })
    expect(delRes.status).toBe(200)
    expect(vault.has('notif:feishu-main:url')).toBe(false)
    expect(vault.has('notif:feishu-main:secret')).toBe(false)
  })
})
