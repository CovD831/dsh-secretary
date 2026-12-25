/** 私人密码与安全笔记 HTTP 路由：CRUD 零明文 + /reveal 物理回环与人工确认头双重硬门 + M0 零明文审计。 */
import { randomBytes } from 'node:crypto'
import type {
  PrivateVaultKind, PrivateVaultStore, UpsertPrivateVaultItemInput, VaultMatchRule, VaultRevealField,
} from '../runtime/connectors/vault-items.ts'
import type { SpineAppender } from '../spine/types.ts'
import type { ExtraRouteHandler } from './http-server.ts'
import { isPhysicalLoopback } from './mobile-net.ts'

export interface VaultRoutesOptions {
  readonly items: PrivateVaultStore
  readonly appender: SpineAppender
  readonly now?: () => Date
}

const httpErr = (statusCode: number, msg: string) => Object.assign(new Error(msg), { statusCode })
const optStr = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined)
const VALID_FIELDS = new Set<VaultRevealField>(['secret', 'totp', 'notes'])

function safeDecode(raw: string): string {
  try { return decodeURIComponent(raw) } catch { throw httpErr(400, 'URL 参数编码非法') }
}

function parseItemBody(b: Record<string, unknown>, idOverride?: string): UpsertPrivateVaultItemInput {
  const id = idOverride ?? optStr(b.id)
  return {
    ...(id ? { id } : {}),
    ...(optStr(b.kind) ? { kind: optStr(b.kind) as PrivateVaultKind } : {}),
    ...(typeof b.name === 'string' ? { name: b.name } : {}),
    ...(typeof b.url === 'string' ? { url: b.url } : {}),
    ...(typeof b.domain === 'string' ? { domain: b.domain } : {}),
    ...(optStr(b.matchRule) ? { matchRule: optStr(b.matchRule) as VaultMatchRule } : {}),
    ...(typeof b.username === 'string' ? { username: b.username } : {}),
    ...(typeof b.secret === 'string' && b.secret.trim() ? { secret: b.secret } : {}),
    ...(b.clearSecret === true ? { clearSecret: true } : {}),
    ...(typeof b.totpSecret === 'string' && b.totpSecret.trim() ? { totpSecret: b.totpSecret } : {}),
    ...(b.clearTotp === true ? { clearTotp: true } : {}),
    ...(typeof b.notes === 'string' && b.notes.trim() ? { notes: b.notes } : {}),
    ...(b.clearNotes === true ? { clearNotes: true } : {}),
  }
}

function sendCaught(sendJson: (status: number, body: unknown) => void, err: unknown): void {
  if (err instanceof SyntaxError) { sendJson(400, { error: `JSON 请求体格式非法：${err.message}` }); return }
  const rec = err && typeof err === 'object' ? (err as { statusCode?: unknown }) : undefined
  const status = typeof rec?.statusCode === 'number' && rec.statusCode >= 400 && rec.statusCode < 600 ? rec.statusCode : 500
  sendJson(status, { error: err instanceof Error ? err.message : String(err) })
}

export function createVaultRoutes(opts: VaultRoutesOptions): ExtraRouteHandler {
  const now = opts.now ?? (() => new Date())
  return async (req, _res, url, readJson, sendJson) => {
    const method = (req.method ?? 'GET').toUpperCase(), path = url.pathname
    try {
      if (method === 'GET' && path === '/api/vault/items') {
        sendJson(200, { items: opts.items.listPublic() })
        return true
      }
      if (method === 'POST' && path === '/api/vault/items') {
        const item = opts.items.upsert(parseItemBody(await readJson<Record<string, unknown>>()))
        sendJson(201, { item, items: opts.items.listPublic() })
        return true
      }
      const revealMatch = /^\/api\/vault\/items\/([^/]+)\/reveal$/.exec(path)
      if (method === 'POST' && revealMatch) {
        if (!isPhysicalLoopback(req)) {
          sendJson(403, { error: '明文查看仅限本机物理回环访问' })
          return true
        }
        if (req.headers['x-dsh-human-reveal'] !== '1') {
          sendJson(403, { error: '缺少人工揭示确认头 X-DSH-Human-Reveal' })
          return true
        }
        const id = safeDecode(revealMatch[1]!)
        const body = await readJson<Record<string, unknown>>()
        const rawField = optStr(body.field) ?? 'secret'
        if (!VALID_FIELDS.has(rawField as VaultRevealField)) throw httpErr(400, 'field 仅支持 secret / totp / notes')
        const field = rawField as VaultRevealField
        const at = now()
        const revealed = opts.items.reveal(id, field, at.getTime())
        opts.appender.append({
          id: `vault:reveal:${id}:${at.getTime()}:${randomBytes(3).toString('hex')}`,
          at: at.toISOString(),
          stream: 'vault:human',
          type: 'vault.item_revealed',
          source: { kind: 'human', ref: 'boss' },
          evidence: [],
          taint: 'trusted',
          payload: { itemId: id, kind: revealed.item.kind, field },
        })
        if (revealed.totpCode !== undefined) {
          sendJson(200, { ok: true, totpCode: revealed.totpCode, periodSec: revealed.periodSec, remainingSec: revealed.remainingSec })
        } else {
          sendJson(200, { ok: true, value: revealed.value })
        }
        return true
      }
      const itemMatch = /^\/api\/vault\/items\/([^/]+)$/.exec(path)
      if (itemMatch) {
        const id = safeDecode(itemMatch[1]!)
        if (method === 'PUT') {
          const item = opts.items.upsert(parseItemBody(await readJson<Record<string, unknown>>(), id))
          sendJson(200, { item, items: opts.items.listPublic() })
          return true
        }
        if (method === 'DELETE') {
          if (!opts.items.remove(id)) throw httpErr(404, `未找到凭据条目: ${id}`)
          sendJson(200, { ok: true, items: opts.items.listPublic() })
          return true
        }
      }
      return false
    } catch (err) {
      sendCaught(sendJson, err)
      return true
    }
  }
}
