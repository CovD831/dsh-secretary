/** 零依赖 mTLS HTTPS 客户端（强制独立连接池与证书校验）、动态引用扫描及托管凭据只读总览聚合。 */
import type { RequestOptions } from 'node:http'
import { isIP } from 'node:net'
import { outboundHttpRequest, type IpGuard, type LookupEntry } from '../outbound-http.ts'
import { isBlockedIp } from '../web-ssrf.ts'
import type { ConnectorRefTarget, PublicConnectorView, StoredConnectorConfig } from './presets.ts'
import { ConnectorVault, maskSecret } from './vault.ts'

export interface MtlsCredentials { readonly cert: string; readonly key: string; readonly ca?: string }
export interface MtlsFetchInit {
  readonly method: string; readonly headers: Record<string, string>; readonly body?: string | Buffer; readonly signal?: AbortSignal
  readonly mtls: MtlsCredentials; readonly lookup?: RequestOptions['lookup']; readonly addrs?: readonly LookupEntry[]
  readonly allowPrivateHost?: boolean; readonly validateRemoteIp?: IpGuard
}
export interface ExternalVaultRef { readonly refId: string; readonly ref: ConnectorRefTarget }
export interface ManagedVaultEntryView {
  readonly domain: 'vault' | 'connector' | 'provider' | 'mcp' | 'system'
  readonly ownerId: string; readonly ownerName: string; readonly slot: string; readonly masked: string; readonly configured: boolean
}

const httpErr = (statusCode: number, msg: string) => Object.assign(new Error(msg), { statusCode })

export function mtlsHttpsFetch(url: URL | string, init: MtlsFetchInit): Promise<Response> {
  const parsed = typeof url === 'string' ? new URL(url) : url
  if (parsed.protocol !== 'https:') return Promise.reject(httpErr(400, 'mTLS 连接器仅允许 HTTPS 协议，禁止明文降级'))
  const host = parsed.hostname.replace(/^\[|\]$/g, '')
  const validateIp: IpGuard | undefined = init.allowPrivateHost
    ? undefined
    : (init.validateRemoteIp ?? (ip => { if (isBlockedIp(ip)) throw httpErr(403, `已拦截私网 IP ${ip}`) }))
  return outboundHttpRequest(parsed, {
    method: init.method,
    headers: init.headers,
    ...(init.body !== undefined ? { body: init.body } : {}),
    ...(init.signal ? { signal: init.signal } : {}),
    ...(init.addrs ? { addrs: init.addrs } : {}),
    ...(init.lookup ? { lookup: init.lookup } : {}),
    ...(validateIp ? { validateIp } : {}),
    ...(init.mtls.ca ? { ca: init.mtls.ca } : {}),
    cert: init.mtls.cert,
    key: init.mtls.key,
    rejectUnauthorized: true,
    ...(isIP(host) === 0 ? { servername: host } : {}),
  })
}

export function collectVaultReferences(configs: readonly StoredConnectorConfig[], externalRefs?: readonly ExternalVaultRef[]): Map<string, ConnectorRefTarget[]> {
  const map = new Map<string, ConnectorRefTarget[]>()
  const add = (refId: string | undefined, ref: ConnectorRefTarget) => {
    if (!refId) return
    const list = map.get(refId)
    if (list) list.push(ref); else map.set(refId, [ref])
  }
  for (const c of configs) {
    const ref: ConnectorRefTarget = { kind: 'connector', id: c.id, name: c.name }
    if (c.secretRefId) add(c.secretRefId, ref)
    if (c.tlsRefId) add(c.tlsRefId, ref)
  }
  for (const ext of externalRefs ?? []) add(ext.refId, ext.ref)
  return map
}

function maskSystemValue(slot: string, raw: string | undefined): string {
  const s = raw?.trim() ?? ''
  if (!s) return '***'
  if (slot === 'url') {
    try { const u = new URL(s); return `${u.origin}/****${s.length > 4 ? s.slice(-4) : ''}` } catch { return '****' }
  }
  return maskSecret(s) ?? '***'
}

export interface VaultOverviewInput {
  readonly vault: ConnectorVault
  readonly connectors: readonly PublicConnectorView[]
  readonly vaultItems?: readonly {
    readonly id: string; readonly name: string; readonly kind: 'login' | 'note'; readonly secretMasked?: string
  }[]
  readonly providers?: readonly {
    readonly id: string; readonly name: string; readonly keyConfigured: boolean; readonly keyMasked?: string
    readonly keys?: readonly { readonly id: string; readonly name?: string; readonly keyConfigured: boolean; readonly keyMasked?: string }[]
  }[]
  readonly mcpServers?: readonly {
    readonly name: string; readonly envMasked: Readonly<Record<string, string>>; readonly headersMasked: Readonly<Record<string, string>>; readonly secretRefId?: string
  }[]
}

export function buildVaultOverview(input: VaultOverviewInput): ManagedVaultEntryView[] {
  const entries: ManagedVaultEntryView[] = []
  for (const c of input.connectors) {
    const domain = c.kind === 'token' || c.kind === 'tls' ? 'vault' : 'connector'
    if (c.secretConfigured) entries.push({ domain, ownerId: c.id, ownerName: c.name, slot: c.kind === 'tls' ? 'key.pem' : 'secret', masked: c.secretMasked ?? '***', configured: true })
    if (c.secondaryConfigured) entries.push({ domain, ownerId: c.id, ownerName: c.name, slot: c.kind === 'tls' ? 'cert.pem' : 'secondary', masked: c.secondaryMasked ?? '***', configured: true })
    if (c.caConfigured) entries.push({ domain, ownerId: c.id, ownerName: c.name, slot: 'ca.pem', masked: c.caMasked ?? '***', configured: true })
  }
  for (const p of input.providers ?? []) {
    if (p.keyConfigured && p.keyMasked) entries.push({ domain: 'provider', ownerId: p.id, ownerName: p.name, slot: 'apiKey', masked: p.keyMasked, configured: true })
    for (const k of p.keys ?? []) if (k.keyConfigured) entries.push({ domain: 'provider', ownerId: p.id, ownerName: p.name, slot: `key:${k.id}`, masked: k.keyMasked ?? '***', configured: true })
  }
  for (const s of input.mcpServers ?? []) {
    for (const [k, v] of Object.entries(s.envMasked)) entries.push({ domain: 'mcp', ownerId: s.name, ownerName: s.name, slot: `env:${k}`, masked: v, configured: true })
    for (const [k, v] of Object.entries(s.headersMasked)) entries.push({ domain: 'mcp', ownerId: s.name, ownerName: s.name, slot: `hdr:${k}`, masked: v, configured: true })
    if (s.secretRefId) entries.push({ domain: 'mcp', ownerId: s.name, ownerName: s.name, slot: `ref:${s.secretRefId}`, masked: `ref:${s.secretRefId}`, configured: true })
  }
  const vaultItemMap = new Map((input.vaultItems ?? []).map(i => [i.id, i]))
  for (const id of input.vault.listIds().sort()) {
    if (id.startsWith('vault_item:')) {
      const rest = id.slice('vault_item:'.length), sep = rest.indexOf(':')
      const ownerId = sep >= 0 ? rest.slice(0, sep) : rest, slot = sep >= 0 ? rest.slice(sep + 1) : 'secret'
      const item = vaultItemMap.get(ownerId), raw = input.vault.get(id)
      const masked = slot === 'totp' ? 'TOTP · ***'
        : slot === 'notes' ? `NOTE · ${raw?.length ?? 0} chars`
          : (item?.secretMasked ?? (item?.kind === 'note' ? `NOTE · ${raw?.length ?? 0} chars` : (maskSecret(raw) ?? '***')))
      entries.push({ domain: 'vault', ownerId, ownerName: item?.name ?? ownerId, slot, masked, configured: true })
    } else if (id.startsWith('notif:')) {
      const parts = id.split(':'), ownerId = parts[1] ?? id, slot = parts.slice(2).join(':') || 'secret'
      entries.push({ domain: 'system', ownerId, ownerName: `notif:${ownerId}`, slot, masked: maskSystemValue(slot, input.vault.get(id)), configured: true })
    } else if (id.startsWith('mobile:')) {
      const slot = id.slice(7)
      entries.push({ domain: 'system', ownerId: 'mobile', ownerName: 'Mobile WAN', slot, masked: maskSystemValue(slot, input.vault.get(id)), configured: true })
    }
  }
  return entries
}
