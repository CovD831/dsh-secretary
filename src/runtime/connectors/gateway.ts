/** 零明文出站连接器网关：域名锁定、禁 3xx 重定向带凭据、SSRF 防护、三档授权接轨与回包三重脱敏。 */
import { randomBytes } from 'node:crypto'
import { lookup as dnsLookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import type { SpineAppender } from '../../spine/types.ts'
import type { StateStore } from '../../storage/state-store.ts'
import type { ApprovalGrantScope } from '../approval-grants.ts'
import type { RuntimeEventBus } from '../event-bus.ts'
import type { RulingManager } from '../rulings.ts'
import { isBlockedIp, readStreamWithCap, type LookupFn } from '../web-ssrf.ts'
import {
  buildStoredConnector, type ConnectorCallInput, type ConnectorCallResult, type ConnectorHttpMethod,
  type ConnectorKind, type PublicConnectorView, type StoredConnectorConfig, type UpsertConnectorInput,
} from './presets.ts'
import {
  formatSecretMask, runEnvConnectorCall, runSshConnectorCall,
  testNonHttpConnector, wrapUntrusted, type ExecOutputResult, type ExecToolContext, type SpawnLike,
} from './ssh-exec.ts'
import { ConnectorVault, scrubSecretsFromText } from './vault.ts'

export interface ConnectorCallContext {
  readonly readOnlyOnly?: boolean
  readonly taskId?: string
  readonly workspaceId?: string
  readonly signal?: AbortSignal
}

export interface ConnectorGatewayDeps {
  readonly stateDir: string
  readonly store: StateStore
  readonly appender: SpineAppender
  readonly bus: RuntimeEventBus
  readonly rulings: RulingManager
  readonly vault?: ConnectorVault
  readonly fetchImpl?: typeof fetch
  readonly lookupFn?: LookupFn
  readonly spawnImpl?: SpawnLike
  readonly envVaultKey?: string
  readonly now?: () => Date
}

const KV_CONNECTORS = 'v4-connectors'
const ID_RE = /^[a-z][a-z0-9_-]{1,31}$/
const DESTRUCTIVE_PATH_RE = /\/(?:tokens?|keys?|secrets?|billing|payments?|destroy|delete|purge|revoke)(?:\/|$)/i
const FORBIDDEN_CALLER_HEADERS = new Set(['authorization', 'cookie', 'host', 'proxy-authorization', 'x-api-key'])
const READ_METHODS = new Set<ConnectorHttpMethod>(['GET', 'HEAD'])
const MAX_BODY_READ_BYTES = 32 * 1024
const MAX_RETURN_CHARS = 12_000
const DEFAULT_TIMEOUT_MS = 12_000
const httpErr = (statusCode: number, msg: string) => Object.assign(new Error(msg), { statusCode })

function resolveLockedUrl(baseUrl: string, rawPath: string, query?: Readonly<Record<string, string | number | boolean>>): { url: URL; normalizedPath: string } {
  const path = rawPath.trim()
  if (!path || /[\r\n\0]/.test(path) || /^[a-z][a-z0-9+.-]*:/i.test(path) || path.startsWith('//') || path.includes('@')) {
    throw httpErr(400, `非法的相对 API 路径: ${rawPath}`)
  }
  const rel = path.startsWith('/') ? path.slice(1) : path
  if (rel.split(/[/?#]/).includes('..')) throw httpErr(400, `禁止路径穿越: ${rawPath}`)
  const base = new URL(baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`)
  const target = new URL(rel, base)
  if (target.origin !== base.origin || !target.pathname.startsWith(base.pathname.replace(/\/+$/, ''))) {
    throw httpErr(400, `目标路径越出连接器域名/前缀边界: ${rawPath}`)
  }
  if (query) {
    for (const [k, v] of Object.entries(query)) target.searchParams.set(k, String(v))
  }
  return { url: target, normalizedPath: `/${rel.split('?')[0] ?? ''}` }
}

const FAKE_IP_HINT = '（检测到 Clash/Surge Fake-IP 代理段，可在连接器高级选项勾选“允许内网/代理 IP”）'
const isFakeIp = (ip: string) => /^198\.1[89]\./.test(ip.trim())

async function assertHostAllowed(url: URL, allowPrivateHost: boolean, lookupFn: LookupFn): Promise<void> {
  if (allowPrivateHost) return
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '')
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    throw httpErr(403, `已拦截私网/本机主机 ${host}（如为自建内网服务器请在连接器设置显式开启“允许内网”）`)
  }
  if (isIP(host) !== 0) {
    if (isBlockedIp(host)) throw httpErr(403, `已拦截私网 IP ${host}${isFakeIp(host) ? FAKE_IP_HINT : ''}`)
    return
  }
  const addrs = await lookupFn(host)
  if (addrs.length === 0) throw httpErr(403, `域名 ${host} DNS 解析为空，已拦截`)
  for (const a of addrs) {
    if (isBlockedIp(a.address)) throw httpErr(403, `域名 ${host} 解析到受限私网 IP ${a.address}${isFakeIp(a.address) ? FAKE_IP_HINT : ''}`)
  }
}

function deriveConnectorGrantPrefix(normalizedPath: string): string {
  const segs = normalizedPath.split('/').filter(Boolean).slice(0, 2)
  return `/${segs.join('/')}`
}

export class ConnectorGateway {
  readonly vault: ConnectorVault
  private readonly now: () => Date
  private readonly fetchImpl: typeof fetch
  private readonly lookupFn: LookupFn

  constructor(private readonly deps: ConnectorGatewayDeps) {
    this.vault = deps.vault ?? new ConnectorVault(deps.stateDir, deps.envVaultKey)
    this.now = deps.now ?? (() => new Date())
    this.fetchImpl = deps.fetchImpl ?? fetch
    this.lookupFn = deps.lookupFn ?? (h => dnsLookup(h, { all: true }))
  }

  private load(): StoredConnectorConfig[] { return this.deps.store.getRaw<StoredConnectorConfig[]>(KV_CONNECTORS) ?? [] }
  private save(list: readonly StoredConnectorConfig[]): void { this.deps.store.setRaw(KV_CONNECTORS, [...list]) }

  private toPublic(c: StoredConnectorConfig): PublicConnectorView {
    const kind: ConnectorKind = c.kind ?? 'http'
    const sec = this.vault.get(c.id), masked = formatSecretMask(sec, kind, { sshAuthType: c.sshAuthType })
    const keySec = this.vault.get(`${c.id}:key`)
    const hasDual = kind === 'tls' || c.authKind === 'basic' || c.authKind === 'key_secret_headers' || Boolean(keySec)
    const keyMasked = hasDual ? formatSecretMask(keySec, kind, { isSecondary: true }) : undefined
    return {
      ...c,
      kind,
      secretConfigured: Boolean(sec),
      ...(masked ? { secretMasked: masked } : {}),
      ...(hasDual ? { secondaryConfigured: Boolean(keySec), ...(keyMasked ? { secondaryMasked: keyMasked } : {}) } : {}),
    }
  }

  listPublic(): PublicConnectorView[] { return this.load().map(c => this.toPublic(c)) }
  getPublic(id: string): PublicConnectorView | undefined {
    const found = this.load().find(c => c.id === id)
    return found ? this.toPublic(found) : undefined
  }

  upsert(input: UpsertConnectorInput): PublicConnectorView {
    const id = input.id.trim().toLowerCase()
    if (!ID_RE.test(id)) throw httpErr(400, '连接器 ID 须为 2–32 位小写字母、数字、- 或 _ 且以字母开头')
    const list = this.load()
    const existing = list.find(c => c.id === id)
    const nowIso = this.now().toISOString()
    const next = buildStoredConnector(id, input, existing, nowIso)

    if (input.clearSecret) this.vault.delete(id)
    else if (typeof input.secret === 'string' && input.secret.trim()) this.vault.set(id, input.secret.trim())
    if (input.clearSecondarySecret) this.vault.delete(`${id}:key`)
    else if (typeof input.secondarySecret === 'string' && input.secondarySecret.trim()) this.vault.set(`${id}:key`, input.secondarySecret.trim())

    this.save([...list.filter(c => c.id !== id), next])
    const pub = this.toPublic(next)
    this.deps.bus.emit('connectors.updated', { items: this.listPublic() }, nowIso)
    return pub
  }

  remove(id: string): boolean {
    const list = this.load()
    const next = list.filter(c => c.id !== id)
    if (next.length === list.length) return false
    this.save(next)
    this.vault.delete(id)
    this.vault.delete(`${id}:key`)
    this.deps.bus.emit('connectors.updated', { items: this.listPublic() }, this.now().toISOString())
    return true
  }

  private requireEnabled(id: string): StoredConnectorConfig {
    const cfg = this.load().find(c => c.id === id.trim())
    if (!cfg) throw httpErr(404, `未找到连接器: ${id}`)
    if (!cfg.enabled) throw httpErr(403, `连接器「${cfg.name}」已停用`)
    return cfg
  }

  async testConnection(id: string): Promise<{ readonly ok: boolean; readonly status?: number; readonly latencyMs: number; readonly preview?: string; readonly error?: string }> {
    const cfg = this.load().find(c => c.id === id)
    if (!cfg) throw httpErr(404, `未找到连接器: ${id}`)
    if ((cfg.kind ?? 'http') !== 'http') return testNonHttpConnector(cfg, this.vault, this.now().getTime(), this.deps.spawnImpl)
    const res = await this.call({ connectorId: id, method: 'GET', path: cfg.probePath || '/' }, { readOnlyOnly: true })
    return {
      ok: res.ok,
      ...(res.status !== undefined ? { status: res.status } : {}),
      latencyMs: res.latencyMs,
      ...(res.body ? { preview: res.body.slice(0, 240) } : {}),
      ...(res.error ? { error: res.error } : {}),
    }
  }

  async execSsh(input: { readonly connectorId: string; readonly command: string; readonly timeoutMs?: number; readonly reason?: string }, ctx: ExecToolContext = {}): Promise<ExecOutputResult> {
    return runSshConnectorCall(this.requireEnabled(input.connectorId), input, ctx, { vault: this.vault, rulings: this.deps.rulings, appender: this.deps.appender, now: this.now, spawnImpl: this.deps.spawnImpl })
  }

  async execEnv(input: { readonly connectorId: string; readonly command: string; readonly args?: readonly string[]; readonly envVarName?: string; readonly reason?: string }, ctx: ExecToolContext = {}): Promise<ExecOutputResult> {
    return runEnvConnectorCall(this.requireEnabled(input.connectorId), input, ctx, { vault: this.vault, rulings: this.deps.rulings, appender: this.deps.appender, now: this.now, spawnImpl: this.deps.spawnImpl })
  }

  async call(input: ConnectorCallInput, ctx: ConnectorCallContext = {}): Promise<ConnectorCallResult> {
    const t0 = Date.now()
    const method = input.method.toUpperCase() as ConnectorHttpMethod
    const cfg = this.requireEnabled(input.connectorId)
    if ((cfg.kind ?? 'http') !== 'http' && (cfg.kind ?? 'http') !== 'token') throw httpErr(400, `连接器「${cfg.name}」为 ${cfg.kind} 安全卡，不支持 HTTP 请求`)
    if (cfg.baseUrl.startsWith('vault://')) throw httpErr(400, `连接器「${cfg.name}」未绑定 HTTP Base URL，请改用环境变量注入工具执行`)

    const isRead = READ_METHODS.has(method)
    if (ctx.readOnlyOnly && !isRead) throw httpErr(403, '主会话连接器工具严格限定只读（GET/HEAD）')
    if (cfg.readOnly && !isRead) throw httpErr(403, `连接器「${cfg.name}」已开启全局只读锁，拒绝 ${method} 写操作`)

    const { url, normalizedPath } = resolveLockedUrl(cfg.baseUrl, input.path, input.query)
    await assertHostAllowed(url, cfg.allowPrivateHost, this.lookupFn)

    const needsDual = cfg.authKind === 'basic' || cfg.authKind === 'key_secret_headers'
    const secret = cfg.authKind === 'none' ? undefined : this.vault.get(cfg.id)
    const key = needsDual ? this.vault.get(`${cfg.id}:key`) : undefined
    if (cfg.authKind !== 'none' && !secret) throw httpErr(400, `连接器「${cfg.name}」尚未配置 Token`)
    if (needsDual && !key) throw httpErr(400, `连接器「${cfg.name}」尚未配置 Key / 用户名`)

    // 写/删操作接轨 Phase 2 三档授权门禁（DELETE 或敏感凭据/计费路径强制 once）
    if (!isRead) {
      const destructive = method === 'DELETE' || DESTRUCTIVE_PATH_RE.test(normalizedPath)
      const maxScope: ApprovalGrantScope = destructive ? 'once' : 'persistent'
      const grantKey = destructive ? undefined : `connector:${cfg.id}:${method} ${deriveConnectorGrantPrefix(normalizedPath)}`
      const matched = this.deps.rulings.grants.findMatch({
        grantKey, maxScope, taskId: ctx.taskId, workspaceId: ctx.workspaceId,
      })
      if (!matched) {
        const res = await this.deps.rulings.requestApproval({
          question: `连接器「${cfg.name}」请求执行 ${method} ${normalizedPath}${input.reason ? `（${input.reason}）` : ''}`,
          ...(ctx.taskId ? { taskId: ctx.taskId } : {}),
          ...(ctx.workspaceId ? { workspaceId: ctx.workspaceId } : {}),
          toolName: `connector:${cfg.id}`,
          reason: destructive ? '破坏性或凭据/计费敏感接口（仅允许单次确认）' : '外部连接器写入操作',
          inputSummary: `${method} ${url.origin}${url.pathname}`,
          ...(grantKey ? { grantKey } : {}),
          grantLabel: `连接器 ${cfg.id} · ${method} ${deriveConnectorGrantPrefix(normalizedPath)}`,
          maxGrantScope: maxScope,
          signal: ctx.signal,
        })
        if (res.decision !== 'approve') throw httpErr(403, `老板拒绝连接器 ${method} ${normalizedPath}`)
      }
    }

    const headers: Record<string, string> = { ...(cfg.defaultHeaders ?? {}) }
    if (input.headers) {
      for (const [k, v] of Object.entries(input.headers)) {
        if (!FORBIDDEN_CALLER_HEADERS.has(k.toLowerCase())) headers[k] = v
      }
    }
    if (secret) {
      if (cfg.authKind === 'bearer') headers['Authorization'] = `Bearer ${secret}`
      else if (cfg.authKind === 'header') headers[cfg.authHeaderName || 'X-API-Key'] = secret
      else if (cfg.authKind === 'query') url.searchParams.set(cfg.authQueryParam || 'token', secret)
      else if (cfg.authKind === 'basic' && key) headers['Authorization'] = `Basic ${Buffer.from(`${key}:${secret}`).toString('base64')}`
      else if (cfg.authKind === 'key_secret_headers' && key) {
        headers[cfg.authKeyHeaderName || 'X-API-Key'] = key
        headers[cfg.authSecretHeaderName || 'X-API-Secret'] = secret
      }
    }
    let bodyStr: string | undefined
    if (!isRead && input.body !== undefined) {
      bodyStr = typeof input.body === 'string' ? input.body : JSON.stringify(input.body)
      if (!Object.keys(headers).some(k => k.toLowerCase() === 'content-type')) headers['Content-Type'] = 'application/json'
    }

    const allSecrets = this.vault.allValues()
    if (cfg.authKind === 'basic' && key && secret) {
      allSecrets.push(`${key}:${secret}`, Buffer.from(`${key}:${secret}`).toString('base64'))
    }
    try {
      const resp = await this.fetchImpl(url.toString(), {
        method, headers, ...(bodyStr !== undefined ? { body: bodyStr } : {}),
        redirect: 'manual',
        signal: ctx.signal ? AbortSignal.any([ctx.signal, AbortSignal.timeout(DEFAULT_TIMEOUT_MS)]) : AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
      })
      if (resp.status >= 300 && resp.status < 400) {
        const err = `已拒绝 ${resp.status} 重定向以防止 Token 泄露至第三方域名`
        this.audit(cfg.id, method, normalizedPath, resp.status, false, err)
        return { ok: false, connectorId: cfg.id, method, path: normalizedPath, status: resp.status, latencyMs: Date.now() - t0, body: '', wrapped: wrapUntrusted(cfg.id, err), error: err }
      }
      const { body: streamedBody } = await readStreamWithCap(resp, MAX_BODY_READ_BYTES)
      const cleanBody = scrubSecretsFromText(streamedBody, allSecrets).slice(0, MAX_RETURN_CHARS)
      const ok = resp.status >= 200 && resp.status < 300
      this.audit(cfg.id, method, normalizedPath, resp.status, ok)
      return {
        ok, connectorId: cfg.id, method, path: normalizedPath, status: resp.status,
        contentType: resp.headers.get('content-type') ?? undefined,
        latencyMs: Date.now() - t0, body: cleanBody, wrapped: wrapUntrusted(cfg.id, cleanBody),
        ...(!ok ? { error: `HTTP ${resp.status}` } : {}),
      }
    } catch (err) {
      const msg = scrubSecretsFromText(err instanceof Error ? err.message : String(err), allSecrets)
      this.audit(cfg.id, method, normalizedPath, undefined, false, msg)
      return { ok: false, connectorId: cfg.id, method, path: normalizedPath, latencyMs: Date.now() - t0, body: '', wrapped: wrapUntrusted(cfg.id, msg), error: msg }
    }
  }

  private audit(connectorId: string, method: ConnectorHttpMethod, path: string, status: number | undefined, ok: boolean, error?: string): void {
    const at = this.now().toISOString()
    this.deps.appender.append({
      id: `conn:${connectorId}:${Date.now()}:${randomBytes(3).toString('hex')}`, at, stream: `connector:${connectorId}`,
      type: 'connector.called', source: { kind: 'system', ref: 'connector-gateway' }, evidence: [], taint: 'untrusted',
      payload: { connectorId, method, path, ...(status !== undefined ? { status } : {}), ok, ...(error ? { error } : {}) },
    })
  }
}
