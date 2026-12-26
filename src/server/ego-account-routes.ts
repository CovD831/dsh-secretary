/** 持久运营账号工位控制面路由（/api/ego-accounts*，严格物理回环访问与人工扫码登录接力）。 */
import { randomBytes } from 'node:crypto'
import {
  EGO_ACCOUNT_PRESETS, EgoBrowserRunner,
  type EgoAccountHealth, type EgoAccountPlatform, type EgoAccountRegistry, type EgoRunScriptFn,
} from '../runtime/ego-browser/index.ts'
import type { SecretaryHost } from '../runtime/secretary-host.ts'
import type { ExtraRouteHandler } from './http-server.ts'
import { isPhysicalLoopback } from './mobile-net.ts'

export interface EgoAccountRoutesDeps {
  readonly host: SecretaryHost
  readonly egoAccounts: EgoAccountRegistry
  readonly getBlockedLocalPorts: () => readonly number[]
  readonly getVaultSecrets: () => readonly string[]
  readonly egoRunScript?: EgoRunScriptFn
  readonly now?: () => Date
}

const LOOPBACK_ERR = '持久账号工位管理仅限本机物理回环访问'
const ACCT_ID_RE = /^\/api\/ego-accounts\/([^/]+)$/
const OPEN_LOGIN_RE = /^\/api\/ego-accounts\/([^/]+)\/open-login$/
const MARK_READY_RE = /^\/api\/ego-accounts\/([^/]+)\/mark-ready$/
const httpErr = (statusCode: number, msg: string) => Object.assign(new Error(msg), { statusCode })

const safeDecode = (raw: string): string => {
  try { return decodeURIComponent(raw) } catch { throw httpErr(400, 'URL 参数编码非法') }
}
const asRecord = (v: unknown): Record<string, unknown> => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw httpErr(400, '请求体必须为 JSON 对象')
  return v as Record<string, unknown>
}

function sendCaught(sendJson: (status: number, body: unknown) => void, err: unknown): void {
  if (err instanceof SyntaxError) { sendJson(400, { error: `JSON 格式非法：${err.message}` }); return }
  const rec = err && typeof err === 'object' ? (err as { statusCode?: unknown }) : undefined
  const status = typeof rec?.statusCode === 'number' && rec.statusCode >= 400 && rec.statusCode < 600 ? rec.statusCode : 500
  sendJson(status, { error: err instanceof Error ? err.message : String(err) })
}

export function createEgoAccountRoutes(deps: EgoAccountRoutesDeps): ExtraRouteHandler {
  const now = deps.now ?? (() => new Date())
  const appendAudit = (type: `${string}.${string}`, payload: Record<string, unknown>) => {
    const at = now()
    deps.host.appender.append({
      id: `ego_acct:${type}:${at.getTime()}:${randomBytes(3).toString('hex')}`, at: at.toISOString(),
      stream: 'ego_accounts:human', type, source: { kind: 'human', ref: 'boss' }, evidence: [], taint: 'trusted', payload,
    })
  }

  return async (req, _res, url, readJson, sendJson) => {
    const method = (req.method ?? 'GET').toUpperCase(), p = url.pathname
    if (p !== '/api/ego-accounts' && !p.startsWith('/api/ego-accounts/')) return false
    if (!isPhysicalLoopback(req)) { sendJson(403, { error: LOOPBACK_ERR }); return true }

    try {
      if (method === 'GET' && p === '/api/ego-accounts') {
        sendJson(200, { items: deps.egoAccounts.list(), presets: EGO_ACCOUNT_PRESETS }); return true
      }

      const idMatch = ACCT_ID_RE.exec(p)
      if (idMatch && method === 'PUT') {
        const id = safeDecode(idMatch[1]!), body = asRecord(await readJson())
        if (body.name !== undefined && typeof body.name !== 'string') throw httpErr(400, 'name 必须为字符串')
        if (body.homeUrl !== undefined && typeof body.homeUrl !== 'string') throw httpErr(400, 'homeUrl 必须为字符串')
        if (body.notes !== undefined && typeof body.notes !== 'string') throw httpErr(400, 'notes 必须为字符串')
        const account = deps.egoAccounts.upsert(id, {
          ...(body.name !== undefined ? { name: body.name } : {}),
          ...(typeof body.platform === 'string' ? { platform: body.platform as EgoAccountPlatform } : {}),
          ...(body.homeUrl !== undefined ? { homeUrl: body.homeUrl } : {}),
          ...(typeof body.health === 'string' ? { health: body.health as EgoAccountHealth } : {}),
          ...(body.notes !== undefined ? { notes: body.notes } : {}),
        })
        appendAudit('ego_account.upserted', { accountId: account.id, platform: account.platform })
        sendJson(200, { account, items: deps.egoAccounts.list() }); return true
      }

      if (idMatch && method === 'DELETE') {
        const id = safeDecode(idMatch[1]!), cur = deps.egoAccounts.get(id)
        if (!deps.egoAccounts.delete(id)) { sendJson(404, { error: `未找到账号工位: ${id}` }); return true }
        if (cur && url.searchParams.get('closeSpace') === '1') {
          const runner = new EgoBrowserRunner({ workDir: deps.host.stateDir, ...(deps.egoRunScript ? { runScriptImpl: deps.egoRunScript } : {}) })
          void runner.execute('finish', { spaceName: cur.spaceName }).catch(() => undefined)
        }
        appendAudit('ego_account.deleted', { accountId: id })
        sendJson(200, { ok: true, items: deps.egoAccounts.list() }); return true
      }

      const loginMatch = OPEN_LOGIN_RE.exec(p)
      if (loginMatch && method === 'POST') {
        const id = safeDecode(loginMatch[1]!), acct = deps.egoAccounts.acquireLease(id, 'human-login', '老板扫码登录')
        try {
          const runner = new EgoBrowserRunner({
            workDir: deps.host.stateDir, blockedLocalPorts: deps.getBlockedLocalPorts(),
            getVaultSecrets: deps.getVaultSecrets, ...(deps.egoRunScript ? { runScriptImpl: deps.egoRunScript } : {}),
          })
          const openRes = await runner.execute('open', { spaceName: acct.spaceName, url: acct.homeUrl })
          await runner.enforceUrlSafety(acct.spaceName, openRes.url, openRes.tab)
          await runner.execute('handoff', { spaceName: acct.spaceName })
          deps.egoAccounts.patchRuntimeState(acct.id, { health: 'needs_login', lastUrl: openRes.url ?? acct.homeUrl, lastUsedAt: now().toISOString() })
          appendAudit('ego_account.login_opened', { accountId: acct.id })
          sendJson(200, { ok: true, account: deps.egoAccounts.get(acct.id), items: deps.egoAccounts.list() }); return true
        } finally {
          deps.egoAccounts.releaseLease(acct.id, 'human-login')
        }
      }

      const readyMatch = MARK_READY_RE.exec(p)
      if (readyMatch && method === 'POST') {
        const id = safeDecode(readyMatch[1]!), acct = deps.egoAccounts.acquireLease(id, 'human-ready', '老板确认就绪')
        try {
          const runner = new EgoBrowserRunner({
            workDir: deps.host.stateDir, blockedLocalPorts: deps.getBlockedLocalPorts(),
            getVaultSecrets: deps.getVaultSecrets, ...(deps.egoRunScript ? { runScriptImpl: deps.egoRunScript } : {}),
          })
          const takeRes = await runner.execute('takeover', { spaceName: acct.spaceName, ifExists: true })
          const checked = takeRes.url ? await runner.enforceUrlSafety(acct.spaceName, takeRes.url, takeRes.tab) : undefined
          deps.egoAccounts.patchRuntimeState(acct.id, {
            health: 'ready',
            ...(checked ? { lastUrl: checked.toString() } : {}),
            ...(takeRes.title ? { lastTitle: takeRes.title } : {}),
            lastUsedAt: now().toISOString(),
          })
          appendAudit('ego_account.marked_ready', { accountId: acct.id })
          sendJson(200, { ok: true, account: deps.egoAccounts.get(acct.id), items: deps.egoAccounts.list() }); return true
        } finally {
          deps.egoAccounts.releaseLease(acct.id, 'human-ready')
        }
      }

      sendJson(404, { error: `Not Found: ${method} ${p}` }); return true
    } catch (err) { sendCaught(sendJson, err); return true }
  }
}
