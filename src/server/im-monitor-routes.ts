/** 本机内置群聊监控控制面路由（/api/im-monitor/*，严格物理回环访问与人工系统级确认）。 */
import { randomBytes } from 'node:crypto'
import type { ImChatTier, ImMonitorConfigPatch, ImMonitorService } from '../runtime/im-monitor/index.ts'
import type { ImPlatform } from '../runtime/im-monitor/parsers.ts'
import {
  getMacDesktopHostStatus, installMacDesktopApp, openMacFullDiskAccessSettings,
  revealMacDesktopHost, scheduleServiceSelfRestart, type MacDesktopHostStatus,
} from '../runtime/mac-desktop-host.ts'
import type { SecretaryHost } from '../runtime/secretary-host.ts'
import type { ExtraRouteHandler } from './http-server.ts'
import { isPhysicalLoopback } from './mobile-net.ts'

export interface ImMonitorSystemHandlers {
  readonly openFda?: () => Promise<void>
  readonly installApp?: () => Promise<MacDesktopHostStatus>
  readonly revealApp?: () => Promise<string>
  readonly restartService?: () => void
}

export interface ImMonitorRoutesDeps {
  readonly host: SecretaryHost
  readonly imMonitor: ImMonitorService
  readonly stateDir?: string
  readonly getPort?: () => number
  readonly appsDir?: string
  readonly systemHandlers?: ImMonitorSystemHandlers
  readonly now?: () => Date
}

const LOOPBACK_ERR = '群聊监控配置与消息检索仅限本机物理回环访问'
const httpErr = (statusCode: number, msg: string) => Object.assign(new Error(msg), { statusCode })
const asRecord = (v: unknown): Record<string, unknown> => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw httpErr(400, '请求体必须为 JSON 对象')
  return v as Record<string, unknown>
}
const optNum = (raw: string | null): number | undefined => {
  if (!raw?.trim()) return undefined
  const n = Number(raw)
  if (!Number.isFinite(n)) throw httpErr(400, '数字参数非法')
  return n
}

function sendCaught(sendJson: (status: number, body: unknown) => void, err: unknown): void {
  if (err instanceof SyntaxError) { sendJson(400, { error: `JSON 格式非法：${err.message}` }); return }
  const rec = err && typeof err === 'object' ? (err as { statusCode?: unknown }) : undefined
  const status = typeof rec?.statusCode === 'number' && rec.statusCode >= 400 && rec.statusCode < 600 ? rec.statusCode : 500
  sendJson(status, { error: err instanceof Error ? err.message : String(err) })
}

export function createImMonitorRoutes(deps: ImMonitorRoutesDeps): ExtraRouteHandler {
  const now = deps.now ?? (() => new Date())
  const appendAudit = (type: `${string}.${string}`, payload: Record<string, unknown>) => {
    const at = now()
    deps.host.appender.append({
      id: `im_monitor:${type}:${at.getTime()}:${randomBytes(3).toString('hex')}`, at: at.toISOString(),
      stream: 'im_monitor:human', type, source: { kind: 'human', ref: 'boss' }, evidence: [], taint: 'trusted', payload,
    })
  }

  return async (req, _res, url, readJson, sendJson) => {
    const method = (req.method ?? 'GET').toUpperCase(), p = url.pathname
    if (p !== '/api/im-monitor' && !p.startsWith('/api/im-monitor/')) return false
    if (!isPhysicalLoopback(req)) { sendJson(403, { error: LOOPBACK_ERR }); return true }

    try {
      if (method === 'GET' && p === '/api/im-monitor/status') {
        sendJson(200, {
          config: deps.imMonitor.getPublicConfig(),
          status: deps.imMonitor.status(),
          probe: deps.imMonitor.probeUsernoted(),
          macHost: getMacDesktopHostStatus(deps.appsDir ? { appsDir: deps.appsDir } : undefined),
        }); return true
      }
      if (method === 'POST' && p === '/api/im-monitor/system-action') {
        if (String(req.headers['x-dsh-human-reveal'] ?? '') !== '1') {
          sendJson(403, { error: '系统桌面级操作仅限人工界面确认触发' }); return true
        }
        const body = asRecord(await readJson()), act = typeof body.action === 'string' ? body.action.trim() : ''
        const stateDir = deps.stateDir ?? deps.host.stateDir, port = deps.getPort?.() || 4330
        if (act === 'open_fda') {
          if (deps.systemHandlers?.openFda) {
            await deps.systemHandlers.openFda()
            sendJson(200, { ok: true, guideLaunched: false, macHost: getMacDesktopHostStatus(deps.appsDir ? { appsDir: deps.appsDir } : undefined) })
            return true
          }
          const res = await openMacFullDiskAccessSettings({ stateDir, port, ...(deps.appsDir ? { appsDir: deps.appsDir } : {}) })
          appendAudit('im_monitor.open_fda', { guideLaunched: res.guideLaunched })
          sendJson(200, { ok: true, ...res }); return true
        }
        if (act === 'install_app') {
          const macHost = await (deps.systemHandlers?.installApp
            ? deps.systemHandlers.installApp()
            : installMacDesktopApp({ stateDir, port, ...(deps.appsDir ? { appsDir: deps.appsDir } : {}) }))
          appendAudit('im_monitor.install_mac_app', { appPath: macHost.appPath })
          sendJson(200, { ok: true, macHost }); return true
        }
        if (act === 'reveal_app') {
          const targetPath = await (deps.systemHandlers?.revealApp
            ? deps.systemHandlers.revealApp()
            : revealMacDesktopHost(deps.appsDir ? { appsDir: deps.appsDir } : undefined))
          sendJson(200, { ok: true, targetPath }); return true
        }
        if (act === 'restart_service') {
          appendAudit('im_monitor.restart_requested', { port })
          if (deps.systemHandlers?.restartService) deps.systemHandlers.restartService()
          else scheduleServiceSelfRestart({ stateDir, port, ...(deps.appsDir ? { appsDir: deps.appsDir } : {}) })
          sendJson(200, { ok: true, restarting: true }); return true
        }
        throw httpErr(400, '未知系统动作')
      }
      if (method === 'PUT' && p === '/api/im-monitor/config') {
        const body = asRecord(await readJson())
        const config = await deps.imMonitor.applyConfig(body as ImMonitorConfigPatch)
        appendAudit('im_monitor.config_updated', { enabled: config.enabled, aiEnabled: config.aiEnabled, minPushPriority: config.minPushPriority })
        sendJson(200, { config, status: deps.imMonitor.status() }); return true
      }
      if (method === 'POST' && p === '/api/im-monitor/probe-usernoted') {
        const body = asRecord(await readJson())
        sendJson(200, deps.imMonitor.probeUsernoted(typeof body.dbPath === 'string' ? body.dbPath : undefined)); return true
      }
      if (method === 'POST' && p === '/api/im-monitor/backfill') {
        const body = asRecord(await readJson())
        const lim = optNum(body.limit !== undefined ? String(body.limit) : null) ?? 30
        const res = await deps.imMonitor.backfillRecent(lim, body.includeDirect === true)
        sendJson(200, { ok: true, ...res, status: deps.imMonitor.status() }); return true
      }
      if (method === 'POST' && p === '/api/im-monitor/digest-now') {
        const digest = await deps.imMonitor.runDigestNow()
        sendJson(200, { status: digest ? 'ok' : 'no_new_messages', digest }); return true
      }
      if (method === 'POST' && p === '/api/im-monitor/simulate') {
        const body = asRecord(await readJson())
        if (typeof body.text !== 'string' || !body.text.trim()) throw httpErr(400, '测试消息内容 text 不能为空')
        const plat = typeof body.platform === 'string' ? body.platform as ImPlatform : 'wechat'
        const chatName = typeof body.chatName === 'string' && body.chatName.trim() ? body.chatName.trim() : '模拟测试群'
        const sender = typeof body.sender === 'string' && body.sender.trim() ? body.sender.trim() : '测试成员'
        const res = await deps.imMonitor.simulateMessage({ platform: plat, chatName, sender, text: body.text })
        sendJson(200, { ok: true, ...res, status: deps.imMonitor.status() }); return true
      }
      if (method === 'GET' && p === '/api/im-monitor/messages') {
        const items = deps.imMonitor.dbStore.searchMessages({
          ...(url.searchParams.get('query') ? { query: url.searchParams.get('query')! } : {}),
          ...(url.searchParams.get('platform') ? { platform: url.searchParams.get('platform')! } : {}),
          ...(url.searchParams.get('chatName') ? { chatName: url.searchParams.get('chatName')! } : {}),
          ...(optNum(url.searchParams.get('sinceHours')) !== undefined ? { sinceHours: optNum(url.searchParams.get('sinceHours')) } : {}),
          ...(url.searchParams.get('includeNoise') === '1' || url.searchParams.get('includeNoise') === 'true' ? { includeNoise: true } : {}),
          ...(optNum(url.searchParams.get('limit')) !== undefined ? { limit: optNum(url.searchParams.get('limit')) } : {}),
        })
        sendJson(200, { items }); return true
      }
      if (method === 'GET' && p === '/api/im-monitor/chats') {
        const items = deps.imMonitor.listChatsWithTier(optNum(url.searchParams.get('sinceHours')) ?? 72, optNum(url.searchParams.get('limit')) ?? 30)
        sendJson(200, { items }); return true
      }
      if (method === 'GET' && p === '/api/im-monitor/inbox') {
        sendJson(200, {
          unreadCount: deps.imMonitor.dbStore.countUnreadSignals(),
          signals: deps.imMonitor.dbStore.listSignals({ unreadOnly: true, limit: 30 }),
          latestDigest: deps.imMonitor.dbStore.getLatestUnreadDigest(),
          deliveryMode: deps.imMonitor.getPublicConfig().deliveryMode,
        }); return true
      }
      if (method === 'POST' && p === '/api/im-monitor/signals/ack') {
        const body = asRecord(await readJson())
        if (body.signalId !== undefined && typeof body.signalId !== 'string') throw httpErr(400, 'signalId 必须为字符串')
        if (body.digestId !== undefined && typeof body.digestId !== 'string') throw httpErr(400, 'digestId 必须为字符串')
        if (body.all !== undefined && typeof body.all !== 'boolean') throw httpErr(400, 'all 必须为布尔值')
        const hasTarget = Boolean(body.all === true || (typeof body.signalId === 'string' && body.signalId.trim()) || (typeof body.digestId === 'string' && body.digestId.trim()))
        if (!hasTarget) throw httpErr(400, '请提供 signalId、digestId 或 all=true')
        const res = deps.imMonitor.ackInbox({
          ...(typeof body.signalId === 'string' ? { signalId: body.signalId } : {}),
          ...(typeof body.digestId === 'string' ? { digestId: body.digestId } : {}),
          ...(body.all === true ? { all: true } : {}),
        })
        sendJson(200, { ok: true, ...res }); return true
      }
      if (method === 'PUT' && p === '/api/im-monitor/chat-tier') {
        const body = asRecord(await readJson())
        const chatKey = typeof body.chatKey === 'string' ? body.chatKey.trim() : ''
        const tier = typeof body.tier === 'string' ? body.tier.trim() : ''
        if (!chatKey) throw httpErr(400, 'chatKey 不能为空')
        if (tier !== 'watch' && tier !== 'digest_only' && tier !== 'ignore' && tier !== 'default') throw httpErr(400, 'tier 仅支持 watch / digest_only / ignore / default')
        const config = await deps.imMonitor.setChatTier(chatKey, tier as ImChatTier | 'default')
        appendAudit('im_monitor.chat_tier_updated', { chatKey, tier })
        sendJson(200, { ok: true, config, items: deps.imMonitor.listChatsWithTier(72, 30) }); return true
      }
      if (method === 'GET' && p === '/api/im-monitor/signals') {
        const items = deps.imMonitor.dbStore.listSignals({
          ...(url.searchParams.get('priority') ? { priority: url.searchParams.get('priority')! } : {}),
          ...(optNum(url.searchParams.get('sinceHours')) !== undefined ? { sinceHours: optNum(url.searchParams.get('sinceHours')) } : {}),
          ...(optNum(url.searchParams.get('limit')) !== undefined ? { limit: optNum(url.searchParams.get('limit')) } : {}),
        })
        sendJson(200, { items }); return true
      }
      if (method === 'GET' && p === '/api/im-monitor/digests') {
        sendJson(200, { items: deps.imMonitor.dbStore.listDigests(optNum(url.searchParams.get('limit')) ?? 10) }); return true
      }
      sendJson(404, { error: `Not Found: ${method} ${p}` }); return true
    } catch (err) { sendCaught(sendJson, err); return true }
  }
}
