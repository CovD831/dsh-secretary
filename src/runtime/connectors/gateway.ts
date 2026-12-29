/** 零明文出站连接器网关：域名锁定、mTLS/secretRef 单跳复用、引用防误删、SSRF 防护、三档授权与回包脱敏。 */
import { randomBytes } from 'node:crypto'
import { lookup as dnsLookup } from 'node:dns/promises'
import type { RequestOptions } from 'node:http'
import { isIP } from 'node:net'
import type { SpineAppender } from '../../spine/types.ts'
import type { StateStore } from '../../storage/state-store.ts'
import type { ApprovalGrantScope } from '../approval-grants.ts'
import type { RuntimeEventBus } from '../event-bus.ts'
import { createPinnedLookup, type LookupEntry } from '../outbound-http.ts'
import type { RulingManager } from '../rulings.ts'
import { isBlockedIp, readStreamWithCap, type LookupFn } from '../web-ssrf.ts'
import { collectVaultReferences, type ExternalVaultRef, type MtlsCredentials } from './mtls-fetch.ts'
import { collectConnectorSecrets, dispatchPreparedHttp } from './proxy-helpers.ts'
import {
  buildStoredConnector, type ConnectorCallInput, type ConnectorCallResult, type ConnectorHttpMethod,
  type ConnectorKind, type ConnectorRefTarget, type PublicConnectorView, type StoredConnectorConfig, type UpsertConnectorInput,
} from './presets.ts'
import {
  formatSecretMask, runEnvConnectorCall, runSshConnectorCall,
  testNonHttpConnector, wrapUntrusted, type ExecOutputResult, type ExecToolContext, type SpawnLike,
} from './ssh-exec.ts'
import { validateConnectorHttpPayload } from './response-guard.ts'
import { ConnectorVault, scrubSecretsFromText, VaultLockedError } from './vault.ts'

export interface ConnectorCallContext {
  readonly readOnlyOnly?: boolean; readonly taskId?: string; readonly workspaceId?: string; readonly signal?: AbortSignal; readonly scopedSecretsOnly?: boolean
}

export interface PreparedConnectorHttpCall {
  readonly cfg: StoredConnectorConfig; readonly method: ConnectorHttpMethod; readonly url: URL; readonly normalizedPath: string
  readonly addrs?: readonly LookupEntry[]; readonly mtls?: MtlsCredentials; readonly headers: Record<string, string>
  readonly allSecrets: readonly string[]; readonly connectorSecrets: readonly string[]; readonly pinnedLookup?: RequestOptions['lookup']; readonly validateRemoteIp?: (ip: string) => void
}

export interface ConnectorGatewayDeps {
  readonly stateDir: string; readonly store: StateStore; readonly appender: SpineAppender
  readonly bus: RuntimeEventBus; readonly rulings: RulingManager; readonly vault?: ConnectorVault
  readonly fetchImpl?: typeof fetch; readonly lookupFn?: LookupFn; readonly spawnImpl?: SpawnLike
  readonly envVaultKey?: string; readonly now?: () => Date
  readonly getExternalRefs?: () => readonly ExternalVaultRef[]
}

const KV_CONNECTORS = 'v4-connectors'
const ID_RE = /^[a-z][a-z0-9_-]{1,31}$/
const DESTRUCTIVE_PATH_RE = /\/(?:tokens?|keys?|secrets?|billing|payments?|destroy|delete|purge|revoke)(?:\/|$)/i
const FORBIDDEN_CALLER_HEADERS = new Set(['authorization', 'cookie', 'host', 'proxy-authorization', 'x-api-key'])
const READ_METHODS = new Set<ConnectorHttpMethod>(['GET', 'HEAD'])
const MAX_BODY_READ_BYTES = 32 * 1024, MAX_RETURN_CHARS = 12_000, DEFAULT_TIMEOUT_MS = 12_000
const httpErr = (statusCode: number, msg: string) => Object.assign(new Error(msg), { statusCode })
const FAKE_IP_HINT = '（检测到 Clash/Surge Fake-IP 代理段，可在连接器高级选项勾选“允许内网/代理 IP”）'
const isFakeIp = (ip: string) => /^198\.1[89]\./.test(ip.trim())
const deriveConnectorGrantPrefix = (normalizedPath: string) => `/${normalizedPath.split('/').filter(Boolean).slice(0, 2).join('/')}`

function resolveLockedUrl(baseUrl: string, rawPath: string, query?: Readonly<Record<string, string | number | boolean>>): { url: URL; normalizedPath: string } {
  const path = rawPath.trim()
  if (!path || /[\r\n\0]/.test(path) || /^[a-z][a-z0-9+.-]*:/i.test(path) || path.startsWith('//') || path.includes('@')) throw httpErr(400, `非法的相对 API 路径: ${rawPath}`)
  const rel = path.startsWith('/') ? path.slice(1) : path
  if (rel.split(/[/?#]/).includes('..')) throw httpErr(400, `禁止路径穿越: ${rawPath}`)
  const base = new URL(baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`), target = new URL(rel, base)
  if (target.origin !== base.origin || !target.pathname.startsWith(base.pathname.replace(/\/+$/, ''))) throw httpErr(400, `目标路径越出连接器域名/前缀边界: ${rawPath}`)
  if (query) for (const [k, v] of Object.entries(query)) target.searchParams.set(k, String(v))
  return { url: target, normalizedPath: `/${rel.split('?')[0] ?? ''}` }
}

async function assertHostAllowed(url: URL, allowPrivateHost: boolean, lookupFn: LookupFn): Promise<readonly LookupEntry[] | undefined> {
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

export class ConnectorGateway {
  readonly vault: ConnectorVault
  private readonly now: () => Date
  private readonly lookupFn: LookupFn
  private externalRefsFn?: () => readonly ExternalVaultRef[]

  constructor(private readonly deps: ConnectorGatewayDeps) {
    this.vault = deps.vault ?? new ConnectorVault(deps.stateDir, deps.envVaultKey)
    this.now = deps.now ?? (() => new Date())
    this.lookupFn = deps.lookupFn ?? (h => dnsLookup(h, { all: true }))
    this.externalRefsFn = deps.getExternalRefs
  }

  setExternalRefsProvider(fn: () => readonly ExternalVaultRef[]): void { this.externalRefsFn = fn }
  private load(): StoredConnectorConfig[] { return this.deps.store.getRaw<StoredConnectorConfig[]>(KV_CONNECTORS) ?? [] }
  private save(list: readonly StoredConnectorConfig[]): void { this.deps.store.setRaw(KV_CONNECTORS, [...list]) }
  private buildRefMap(list: readonly StoredConnectorConfig[]): Map<string, ConnectorRefTarget[]> {
    return collectVaultReferences(list, this.externalRefsFn?.())
  }

  private resolveSecretRef(cfg: StoredConnectorConfig, list: readonly StoredConnectorConfig[]): string | undefined {
    const refId = cfg.secretRefId
    if (!refId) return undefined
    if (refId === cfg.id) throw httpErr(400, '禁止自引用 secretRefId')
    const target = list.find(x => x.id === refId)
    if (!target) throw httpErr(400, `引用的安全存储条目不存在: ${refId}`)
    if ((target.kind ?? 'http') !== 'token' && (target.kind ?? 'http') !== 'ssh') throw httpErr(400, `secretRefId 仅支持指向 token 或 ssh 类型条目: ${refId}`)
    if (target.secretRefId) throw httpErr(400, `secretRefId 仅支持单跳引用，目标「${target.id}」本身已是引用条目`)
    if (!target.enabled) throw httpErr(400, `引用的安全存储条目已停用: ${refId}`)
    return this.vault.get(target.id)
  }

  private resolveTlsRef(cfg: StoredConnectorConfig, list: readonly StoredConnectorConfig[]): MtlsCredentials | undefined {
    const refId = cfg.tlsRefId
    if (!refId) return undefined
    const target = list.find(x => x.id === refId)
    if (!target) throw httpErr(400, `引用的 TLS 证书条目不存在: ${refId}`)
    if ((target.kind ?? 'http') !== 'tls') throw httpErr(400, `tlsRefId 仅支持指向 tls 类型条目: ${refId}`)
    if (!target.enabled) throw httpErr(400, `引用的 TLS 证书条目已停用: ${refId}`)
    const key = this.vault.get(target.id), cert = this.vault.get(`${target.id}:key`), ca = this.vault.get(`${target.id}:ca`)
    if (!key || !cert) throw httpErr(400, `引用的 TLS 证书「${target.name}」未完整配置 cert/key`)
    return { key, cert, ...(ca ? { ca } : {}) }
  }

  private safeVaultGet(id: string): string | undefined {
    try { return this.vault.get(id) } catch (err) { if (err instanceof VaultLockedError) return undefined; throw err }
  }

  private toPublic(c: StoredConnectorConfig, list: readonly StoredConnectorConfig[], refMap: Map<string, ConnectorRefTarget[]>): PublicConnectorView {
    const kind: ConnectorKind = c.kind ?? 'http'
    const ownSec = this.safeVaultGet(c.id)
    const refTarget = !ownSec && c.secretRefId ? list.find(x => x.id === c.secretRefId && ((x.kind ?? 'http') === 'token' || (x.kind ?? 'http') === 'ssh')) : undefined
    const refSec = refTarget ? this.safeVaultGet(refTarget.id) : undefined
    const sec = ownSec ?? refSec
    const baseMasked = formatSecretMask(sec, kind, { sshAuthType: c.sshAuthType })
    const masked = ownSec ? baseMasked : (refSec ? (baseMasked ? `${baseMasked} (ref:${c.secretRefId})` : `ref:${c.secretRefId}`) : undefined)
    const keySec = this.safeVaultGet(`${c.id}:key`), caSec = kind === 'tls' ? this.safeVaultGet(`${c.id}:ca`) : undefined
    const hasDual = kind === 'tls' || c.authKind === 'basic' || c.authKind === 'key_secret_headers' || Boolean(keySec)
    const keyMasked = hasDual ? formatSecretMask(keySec, kind, { isSecondary: true }) : undefined
    const caMasked = kind === 'tls' ? formatSecretMask(caSec, kind, { isCa: true }) : undefined
    const referencedBy = refMap.get(c.id)
    return {
      ...c, kind, secretConfigured: Boolean(sec), ...(masked ? { secretMasked: masked } : {}),
      ...(hasDual ? { secondaryConfigured: Boolean(keySec), ...(keyMasked ? { secondaryMasked: keyMasked } : {}) } : {}),
      ...(kind === 'tls' ? { caConfigured: Boolean(caSec), ...(caMasked ? { caMasked } : {}) } : {}),
      ...(referencedBy?.length ? { referencedBy } : {}),
    }
  }

  listPublic(): PublicConnectorView[] {
    const list = this.load(), refMap = this.buildRefMap(list)
    return list.map(c => this.toPublic(c, list, refMap))
  }
  getPublic(id: string): PublicConnectorView | undefined {
    const list = this.load(), found = list.find(c => c.id === id)
    return found ? this.toPublic(found, list, this.buildRefMap(list)) : undefined
  }

  upsert(input: UpsertConnectorInput): PublicConnectorView {
    const id = input.id.trim().toLowerCase()
    if (!ID_RE.test(id)) throw httpErr(400, '连接器 ID 须为 2–32 位小写字母、数字、- 或 _ 且以字母开头')
    const list = this.load(), existing = list.find(c => c.id === id), nowIso = this.now().toISOString()
    const next = buildStoredConnector(id, input, existing, nowIso)
    if (next.secretRefId) {
      const t = list.find(x => x.id === next.secretRefId)
      if (!t || ((t.kind ?? 'http') !== 'token' && (t.kind ?? 'http') !== 'ssh')) throw httpErr(400, `secretRefId 目标不存在或非 token/ssh 类型: ${next.secretRefId}`)
      if (t.secretRefId) throw httpErr(400, `secretRefId 仅支持单跳引用，目标「${t.id}」本身已是引用条目`)
    }
    if (next.tlsRefId) {
      const t = list.find(x => x.id === next.tlsRefId)
      if (!t || (t.kind ?? 'http') !== 'tls') throw httpErr(400, `tlsRefId 目标不存在或非 tls 类型: ${next.tlsRefId}`)
    }
    if (input.clearSecret) this.vault.delete(id)
    else if (typeof input.secret === 'string' && input.secret.trim()) this.vault.set(id, input.secret.trim())
    if (input.clearSecondarySecret) this.vault.delete(`${id}:key`)
    else if (typeof input.secondarySecret === 'string' && input.secondarySecret.trim()) this.vault.set(`${id}:key`, input.secondarySecret.trim())
    if (input.clearCaSecret) this.vault.delete(`${id}:ca`)
    else if (typeof input.caSecret === 'string' && input.caSecret.trim()) this.vault.set(`${id}:ca`, input.caSecret.trim())
    const nextList = [...list.filter(c => c.id !== id), next]
    this.save(nextList)
    const refMap = this.buildRefMap(nextList), pub = this.toPublic(next, nextList, refMap)
    this.deps.bus.emit('connectors.updated', { items: nextList.map(c => this.toPublic(c, nextList, refMap)) }, nowIso)
    return pub
  }

  remove(id: string): boolean {
    const list = this.load()
    if (!list.some(c => c.id === id)) return false
    const refs = this.buildRefMap(list).get(id)
    if (refs?.length) throw httpErr(409, `无法删除「${id}」，正被以下资源引用：${refs.map(r => `${r.kind}:${r.name}`).join('、')}`)
    const next = list.filter(c => c.id !== id)
    this.save(next); this.vault.delete(id); this.vault.delete(`${id}:key`); this.vault.delete(`${id}:ca`)
    this.deps.bus.emit('connectors.updated', { items: this.listPublic() }, this.now().toISOString())
    return true
  }

  private requireEnabled(id: string): { cfg: StoredConnectorConfig; list: StoredConnectorConfig[] } {
    const list = this.load(), cfg = list.find(c => c.id === id.trim())
    if (!cfg) throw httpErr(404, `未找到连接器: ${id}`)
    if (!cfg.enabled) throw httpErr(403, `连接器「${cfg.name}」已停用`)
    return { cfg, list }
  }

  async testConnection(id: string): Promise<{ readonly ok: boolean; readonly status?: number; readonly latencyMs: number; readonly preview?: string; readonly error?: string }> {
    const list = this.load(), cfg = list.find(c => c.id === id)
    if (!cfg) throw httpErr(404, `未找到连接器: ${id}`)
    if ((cfg.kind ?? 'http') !== 'http') {
      const resolvedSecret = (cfg.kind ?? 'http') === 'ssh' && !this.vault.get(cfg.id) ? this.resolveSecretRef(cfg, list) : undefined
      return testNonHttpConnector(cfg, this.vault, this.now().getTime(), this.deps.spawnImpl, resolvedSecret)
    }
    const res = await this.call({ connectorId: id, method: 'GET', path: cfg.probePath || '/' }, { readOnlyOnly: true })
    return { ok: res.ok, ...(res.status !== undefined ? { status: res.status } : {}), latencyMs: res.latencyMs, ...(res.body ? { preview: res.body.slice(0, 240) } : {}), ...(res.error ? { error: res.error } : {}) }
  }

  async execSsh(input: { readonly connectorId: string; readonly command: string; readonly timeoutMs?: number; readonly reason?: string }, ctx: ExecToolContext = {}): Promise<ExecOutputResult> {
    const { cfg, list } = this.requireEnabled(input.connectorId)
    const resolvedSecret = !this.vault.get(cfg.id) ? this.resolveSecretRef(cfg, list) : undefined
    return runSshConnectorCall(cfg, input, ctx, { vault: this.vault, rulings: this.deps.rulings, appender: this.deps.appender, now: this.now, spawnImpl: this.deps.spawnImpl, resolvedSecret })
  }

  async execEnv(input: { readonly connectorId: string; readonly command: string; readonly args?: readonly string[]; readonly envVarName?: string; readonly reason?: string }, ctx: ExecToolContext = {}): Promise<ExecOutputResult> {
    const { cfg } = this.requireEnabled(input.connectorId)
    return runEnvConnectorCall(cfg, input, ctx, { vault: this.vault, rulings: this.deps.rulings, appender: this.deps.appender, now: this.now, spawnImpl: this.deps.spawnImpl })
  }

  async prepareHttpCall(input: ConnectorCallInput, ctx: ConnectorCallContext = {}): Promise<PreparedConnectorHttpCall> {
    const method = input.method.toUpperCase() as ConnectorHttpMethod
    const { cfg, list } = this.requireEnabled(input.connectorId)
    if ((cfg.kind ?? 'http') !== 'http' && (cfg.kind ?? 'http') !== 'token') throw httpErr(400, `连接器「${cfg.name}」为 ${cfg.kind} 安全卡，不支持 HTTP 请求`)
    if (cfg.baseUrl.startsWith('vault://')) throw httpErr(400, `连接器「${cfg.name}」未绑定 HTTP Base URL，请改用环境变量注入工具执行`)
    const isRead = READ_METHODS.has(method)
    if (ctx.readOnlyOnly && !isRead) throw httpErr(403, '主会话连接器工具严格限定只读（GET/HEAD）')
    if (cfg.readOnly && !isRead) throw httpErr(403, `连接器「${cfg.name}」已开启全局只读锁，拒绝 ${method} 写操作`)
    const { url, normalizedPath } = resolveLockedUrl(cfg.baseUrl, input.path, input.query)
    const addrs = await assertHostAllowed(url, cfg.allowPrivateHost, this.lookupFn)
    const mtls = (cfg.kind ?? 'http') === 'http' && cfg.tlsRefId ? this.resolveTlsRef(cfg, list) : undefined
    if (mtls && url.protocol !== 'https:') throw httpErr(400, `连接器「${cfg.name}」已绑定 tlsRefId，拒绝明文 HTTP 降级`)
    const needsDual = cfg.authKind === 'basic' || cfg.authKind === 'key_secret_headers'
    const secret = cfg.authKind === 'none' ? undefined : (this.vault.get(cfg.id) ?? this.resolveSecretRef(cfg, list))
    const key = needsDual ? this.vault.get(`${cfg.id}:key`) : undefined
    if (cfg.authKind !== 'none' && !secret) throw httpErr(400, `连接器「${cfg.name}」尚未配置 Token`)
    if (needsDual && !key) throw httpErr(400, `连接器「${cfg.name}」尚未配置 Key / 用户名`)

    if (!isRead) {
      const destructive = method === 'DELETE' || DESTRUCTIVE_PATH_RE.test(normalizedPath)
      const maxScope: ApprovalGrantScope = destructive ? 'once' : 'persistent'
      const grantKey = destructive ? undefined : `connector:${cfg.id}:${method} ${deriveConnectorGrantPrefix(normalizedPath)}`
      if (!this.deps.rulings.grants.findMatch({ grantKey, maxScope, taskId: ctx.taskId, workspaceId: ctx.workspaceId })) {
        const res = await this.deps.rulings.requestApproval({
          question: `连接器「${cfg.name}」请求执行 ${method} ${normalizedPath}${input.reason ? `（${input.reason}）` : ''}`,
          ...(ctx.taskId ? { taskId: ctx.taskId } : {}), ...(ctx.workspaceId ? { workspaceId: ctx.workspaceId } : {}),
          toolName: `connector:${cfg.id}`, reason: destructive ? '破坏性或凭据/计费敏感接口（仅允许单次确认）' : '外部连接器写入操作',
          inputSummary: `${method} ${url.origin}${url.pathname}`, ...(grantKey ? { grantKey } : {}),
          grantLabel: `连接器 ${cfg.id} · ${method} ${deriveConnectorGrantPrefix(normalizedPath)}`, maxGrantScope: maxScope, signal: ctx.signal,
        })
        if (res.decision !== 'approve') throw httpErr(403, `老板拒绝连接器 ${method} ${normalizedPath}`)
      }
    }

    const headers: Record<string, string> = { ...(cfg.defaultHeaders ?? {}) }
    if (input.headers) {
      for (const [k, v] of Object.entries(input.headers)) {
        if (FORBIDDEN_CALLER_HEADERS.has(k.toLowerCase())) continue
        for (const existing of Object.keys(headers)) if (existing.toLowerCase() === k.toLowerCase()) delete headers[existing]
        headers[k] = v
      }
    }
    if (secret) {
      if (cfg.authKind === 'bearer') headers['Authorization'] = `Bearer ${secret}`
      else if (cfg.authKind === 'header') headers[cfg.authHeaderName || 'X-API-Key'] = secret
      else if (cfg.authKind === 'query') url.searchParams.set(cfg.authQueryParam || 'token', secret)
      else if (cfg.authKind === 'basic' && key) headers['Authorization'] = `Basic ${Buffer.from(`${key}:${secret}`).toString('base64')}`
      else if (cfg.authKind === 'key_secret_headers' && key) { headers[cfg.authKeyHeaderName || 'X-API-Key'] = key; headers[cfg.authSecretHeaderName || 'X-API-Secret'] = secret }
    }
    const connectorSecrets = collectConnectorSecrets(cfg.authKind, secret, key, mtls?.key)
    const allSecrets = ctx.scopedSecretsOnly ? [...connectorSecrets] : this.vault.allValues()
    if (!ctx.scopedSecretsOnly && cfg.authKind === 'basic' && key && secret) allSecrets.push(`${key}:${secret}`, Buffer.from(`${key}:${secret}`).toString('base64'))
    const pinnedLookup = addrs?.length ? (createPinnedLookup(addrs) as unknown as RequestOptions['lookup']) : undefined
    const validateRemoteIp = cfg.allowPrivateHost ? undefined : (ip: string) => {
      if (isBlockedIp(ip)) throw httpErr(403, `已拦截私网 IP ${ip}${isFakeIp(ip) ? FAKE_IP_HINT : ''}`)
    }
    return { cfg, method, url, normalizedPath, addrs, mtls, headers, allSecrets, connectorSecrets, pinnedLookup, validateRemoteIp }
  }

  async call(input: ConnectorCallInput, ctx: ConnectorCallContext = {}): Promise<ConnectorCallResult> {
    const t0 = Date.now()
    const prep = await this.prepareHttpCall(input, ctx)
    let bodyStr: string | undefined
    if (!READ_METHODS.has(prep.method) && input.body !== undefined) {
      bodyStr = typeof input.body === 'string' ? input.body : JSON.stringify(input.body)
      if (!Object.keys(prep.headers).some(k => k.toLowerCase() === 'content-type')) prep.headers['Content-Type'] = 'application/json'
    }
    const signal = ctx.signal ? AbortSignal.any([ctx.signal, AbortSignal.timeout(DEFAULT_TIMEOUT_MS)]) : AbortSignal.timeout(DEFAULT_TIMEOUT_MS)
    try {
      const resp = await dispatchPreparedHttp(prep, { ...(bodyStr !== undefined ? { body: bodyStr } : {}), signal, fetchImpl: this.deps.fetchImpl })
      if (resp.status >= 300 && resp.status < 400) {
        const err = `已拒绝 ${resp.status} 重定向以防止 Token 泄露至第三方域名`
        this.recordAudit(prep.cfg.id, prep.method, prep.normalizedPath, resp.status, false, err)
        return { ok: false, connectorId: prep.cfg.id, method: prep.method, path: prep.normalizedPath, status: resp.status, latencyMs: Date.now() - t0, body: '', wrapped: wrapUntrusted(prep.cfg.id, err), error: err }
      }
      const { body: streamedBody, truncated } = await readStreamWithCap(resp, MAX_BODY_READ_BYTES)
      const contentType = resp.headers.get('content-type') ?? undefined
      const verdict = validateConnectorHttpPayload({ method: prep.method, status: resp.status, ...(contentType ? { contentType } : {}), body: streamedBody, truncated })
      const cleanBody = scrubSecretsFromText(streamedBody, prep.allSecrets).slice(0, MAX_RETURN_CHARS)
      this.recordAudit(prep.cfg.id, prep.method, prep.normalizedPath, resp.status, verdict.ok, verdict.error)
      return { ok: verdict.ok, connectorId: prep.cfg.id, method: prep.method, path: prep.normalizedPath, status: resp.status, contentType, latencyMs: Date.now() - t0, body: cleanBody, wrapped: wrapUntrusted(prep.cfg.id, cleanBody), ...(verdict.error ? { error: verdict.error } : {}) }
    } catch (err) {
      const msg = scrubSecretsFromText(err instanceof Error ? err.message : String(err), prep.allSecrets)
      this.recordAudit(prep.cfg.id, prep.method, prep.normalizedPath, undefined, false, msg)
      return { ok: false, connectorId: prep.cfg.id, method: prep.method, path: prep.normalizedPath, latencyMs: Date.now() - t0, body: '', wrapped: wrapUntrusted(prep.cfg.id, msg), error: msg }
    }
  }

  recordAudit(connectorId: string, method: ConnectorHttpMethod, path: string, status: number | undefined, ok: boolean, error?: string, extra?: { readonly via?: string; readonly threadId?: string }): void {
    this.deps.appender.append({
      id: `conn:${connectorId}:${Date.now()}:${randomBytes(3).toString('hex')}`, at: this.now().toISOString(), stream: `connector:${connectorId}`,
      type: 'connector.called', source: { kind: 'system', ref: 'connector-gateway' }, evidence: [], taint: 'untrusted',
      payload: { connectorId, method, path, ...(status !== undefined ? { status } : {}), ok, ...(error ? { error } : {}), ...(extra?.via ? { via: extra.via } : {}), ...(extra?.threadId ? { threadId: extra.threadId } : {}) },
    })
  }
}
