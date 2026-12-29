/** 连接器请求前策略（readonly/standard/strict + 无头禁不可逆写）、三档审批与预算预检辅助。 */
import { lookup as dnsLookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { evaluateAssetAccess, isIrreversibleConnectorOp, type AssetPolicyStore } from '../asset-policy.ts'
import type { BudgetCategory, BudgetGate } from '../budget-gate.ts'
import type { LookupEntry } from '../outbound-http.ts'
import type { RulingManager } from '../rulings.ts'
import { isBlockedIp, type LookupFn } from '../web-ssrf.ts'
import type { ConnectorHttpMethod, StoredConnectorConfig } from './presets.ts'

const httpErr = (statusCode: number, msg: string) => Object.assign(new Error(msg), { statusCode })
const MEDIA_CONN_PATH_RE = /(?:\/images\/|\/videos?(?:\/|$)|\/audio\/speech)/i
const deriveGrantPrefix = (p: string) => `/${p.split('/').filter(Boolean).slice(0, 2).join('/')}`
const FAKE_IP_HINT = '（检测到 Clash/Surge Fake-IP 代理段，可在连接器高级选项勾选“允许内网/代理 IP”）'
const isFakeIp = (ip: string) => /^198\.1[89]\./.test(ip.trim())

export function connectorBudgetCategory(normalizedPath: string): BudgetCategory {
  return MEDIA_CONN_PATH_RE.test(normalizedPath) ? 'media' : 'web_api'
}

export function resolveLockedUrl(baseUrl: string, rawPath: string, query?: Readonly<Record<string, string | number | boolean>>): { url: URL; normalizedPath: string } {
  const path = rawPath.trim()
  if (!path || /[\r\n\0]/.test(path) || /^[a-z][a-z0-9+.-]*:/i.test(path) || path.startsWith('//') || path.includes('@')) throw httpErr(400, `非法的相对 API 路径: ${rawPath}`)
  const rel = path.startsWith('/') ? path.slice(1) : path
  if (rel.split(/[/?#]/).includes('..')) throw httpErr(400, `禁止路径穿越: ${rawPath}`)
  const base = new URL(baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`), target = new URL(rel, base)
  if (target.origin !== base.origin || !target.pathname.startsWith(base.pathname.replace(/\/+$/, ''))) throw httpErr(400, `目标路径越出连接器域名/前缀边界: ${rawPath}`)
  if (query) for (const [k, v] of Object.entries(query)) target.searchParams.set(k, String(v))
  return { url: target, normalizedPath: `/${rel.split('?')[0] ?? ''}` }
}

export async function assertConnectorHostAllowed(url: URL, allowPrivateHost: boolean, lookupFn: LookupFn = h => dnsLookup(h, { all: true })): Promise<readonly LookupEntry[] | undefined> {
  if (allowPrivateHost) return undefined
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '')
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    throw httpErr(403, `已拦截私网/本机主机 ${host}（如为自建内网服务器请在连接器设置显式开启“允许内网”）`)
  }
  const ipKind = isIP(host)
  if (ipKind !== 0) {
    if (isBlockedIp(host)) throw httpErr(403, `已拦截私网 IP ${host}${isFakeIp(host) ? FAKE_IP_HINT : ''}`)
    return [{ address: host, family: ipKind }]
  }
  const addrs = await lookupFn(host)
  if (addrs.length === 0) throw httpErr(403, `域名 ${host} DNS 解析为空，已拦截`)
  for (const a of addrs) if (isBlockedIp(a.address)) throw httpErr(403, `域名 ${host} 解析到受限私网 IP ${a.address}${isFakeIp(a.address) ? FAKE_IP_HINT : ''}`)
  return addrs
}

export function resolvePendingMissingKeyPrereqs(
  rulings: RulingManager, savedConnectorId: string, isSecretReady: (targetId: string) => boolean,
): void {
  for (const r of rulings.list({ status: 'pending' })) {
    if (r.kind !== 'blocked_prereq' || r.prereqKind !== 'missing_key' || !r.assetId?.startsWith('connector:')) continue
    const targetId = r.assetId.slice('connector:'.length)
    if (targetId === savedConnectorId || isSecretReady(targetId)) {
      rulings.resolve(r.id, { decision: 'approve', note: '安全卡凭据已补齐' })
    }
  }
}

export async function runConnectorHttpPreflight(opts: {
  readonly cfg: StoredConnectorConfig
  readonly method: ConnectorHttpMethod
  readonly normalizedPath: string
  readonly originUrl: string
  readonly reason?: string
  readonly isRead: boolean
  readonly rulings: RulingManager
  readonly assetPolicy?: AssetPolicyStore
  readonly budgetGate?: BudgetGate
  readonly ctx: { readonly taskId?: string; readonly workspaceId?: string; readonly signal?: AbortSignal; readonly headless?: boolean; readonly bypassPolicy?: boolean; readonly bypassBudget?: boolean }
}): Promise<void> {
  const { cfg, method, normalizedPath, rulings, ctx } = opts
  const irreversible = isIrreversibleConnectorOp(method, normalizedPath)

  if (!ctx.bypassPolicy) {
    const tier = opts.assetPolicy?.resolveTier('connector', cfg.id) ?? 'standard'
    const verdict = evaluateAssetAccess({
      tier, isRead: opts.isRead, isIrreversible: irreversible, headless: ctx.headless,
      label: `连接器 ${cfg.name} (${method} ${normalizedPath})`,
    })
    if (verdict.action === 'deny') throw httpErr(403, verdict.reason)
    if (verdict.action === 'headless_suspend') {
      const held = rulings.enqueueHeadlessHold({
        toolName: `connector:${cfg.id}`, assetId: `connector:${cfg.id}`,
        question: `无头任务请求执行不可逆连接器操作：${cfg.name} ${method} ${normalizedPath}`,
        reason: verdict.reason, inputSummary: `${method} ${opts.originUrl}`,
        ...(ctx.taskId ? { taskId: ctx.taskId } : {}), ...(ctx.workspaceId ? { workspaceId: ctx.workspaceId } : {}),
      })
      throw httpErr(403, `${verdict.reason} (${held.id})`)
    }
    if (verdict.action === 'ask') {
      const grantKey = verdict.bypassGrants ? undefined : `connector:${cfg.id}:${method} ${deriveGrantPrefix(normalizedPath)}`
      const matched = grantKey ? rulings.grants.findMatch({ grantKey, maxScope: verdict.maxGrantScope, taskId: ctx.taskId, workspaceId: ctx.workspaceId }) : undefined
      if (!matched) {
        const res = await rulings.requestApproval({
          question: `连接器「${cfg.name}」请求执行 ${method} ${normalizedPath}${opts.reason ? `（${opts.reason}）` : ''}`,
          ...(ctx.taskId ? { taskId: ctx.taskId } : {}), ...(ctx.workspaceId ? { workspaceId: ctx.workspaceId } : {}),
          toolName: `connector:${cfg.id}`, reason: verdict.reason, inputSummary: `${method} ${opts.originUrl}`,
          ...(grantKey ? { grantKey } : {}), grantLabel: `连接器 ${cfg.id} · ${method} ${deriveGrantPrefix(normalizedPath)}`,
          maxGrantScope: verdict.maxGrantScope, signal: ctx.signal,
        })
        if (res.decision !== 'approve') throw httpErr(403, `老板拒绝连接器 ${method} ${normalizedPath}`)
      }
    }
  }

  if (!ctx.bypassBudget && opts.budgetGate) {
    const chk = opts.budgetGate.checkBeforeRequest({
      assetId: `connector:${cfg.id}`, category: connectorBudgetCategory(normalizedPath),
      ...(ctx.taskId ? { threadId: ctx.taskId } : {}), priced: false,
    })
    if (!chk.allowed) throw Object.assign(new Error(chk.reason ?? '连接器预算硬停'), { statusCode: 402, rulingId: chk.rulingId })
  }
}

export async function runConnectorExecPreflight(opts: {
  readonly cfg: StoredConnectorConfig
  readonly isRead: boolean
  readonly isIrreversible: boolean
  readonly label: string
  readonly question: string
  readonly inputSummary: string
  readonly grantKey?: string
  readonly grantLabel: string
  readonly rulings: RulingManager
  readonly assetPolicy?: AssetPolicyStore
  readonly ctx: { readonly taskId?: string; readonly workspaceId?: string; readonly signal?: AbortSignal; readonly headless?: boolean }
}): Promise<void> {
  const tier = opts.assetPolicy?.resolveTier('connector', opts.cfg.id) ?? 'standard'
  const verdict = evaluateAssetAccess({
    tier, isRead: opts.isRead, isIrreversible: opts.isIrreversible, headless: opts.ctx.headless, label: opts.label,
  })
  if (verdict.action === 'deny') throw httpErr(403, verdict.reason)
  if (verdict.action === 'headless_suspend') {
    const held = opts.rulings.enqueueHeadlessHold({
      toolName: `connector:${opts.cfg.id}`, assetId: `connector:${opts.cfg.id}`,
      question: opts.question, reason: verdict.reason, inputSummary: opts.inputSummary,
      ...(opts.ctx.taskId ? { taskId: opts.ctx.taskId } : {}), ...(opts.ctx.workspaceId ? { workspaceId: opts.ctx.workspaceId } : {}),
    })
    throw httpErr(403, `${verdict.reason} (${held.id})`)
  }
  if (verdict.action === 'ask') {
    const gKey = verdict.bypassGrants ? undefined : opts.grantKey
    if (gKey && opts.rulings.grants.findMatch({ grantKey: gKey, maxScope: verdict.maxGrantScope, taskId: opts.ctx.taskId, workspaceId: opts.ctx.workspaceId })) return
    const res = await opts.rulings.requestApproval({
      question: opts.question, ...(opts.ctx.taskId ? { taskId: opts.ctx.taskId } : {}), ...(opts.ctx.workspaceId ? { workspaceId: opts.ctx.workspaceId } : {}),
      toolName: `connector:${opts.cfg.id}`, reason: verdict.reason, inputSummary: opts.inputSummary,
      ...(gKey ? { grantKey: gKey } : {}), grantLabel: opts.grantLabel, maxGrantScope: verdict.maxGrantScope, signal: opts.ctx.signal,
    })
    if (res.decision !== 'approve') throw httpErr(403, `老板拒绝执行：${opts.inputSummary}`)
  }
}
