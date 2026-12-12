/** 本地模型网关（Magpie / 任意 OpenAI 兼容中转站）只读探测与模型清单同步；绝不触碰任何凭据文件。 */
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { redactValue } from '../spine/redact.ts'
import type { ProviderApiProtocol, ProviderManager, PublicProviderView, StoredProviderModel } from './providers.ts'

export const DEFAULT_MAGPIE_ORIGIN = 'http://127.0.0.1:3425'
const DEFAULT_DISCOVER_TIMEOUT_MS = 2500

export interface DiscoveredGateway {
  readonly ok: boolean
  readonly kind: 'magpie' | 'custom'
  readonly origin: string
  readonly apiBaseUrl: string
  readonly reachable: boolean
  readonly source: 'explicit' | 'magpie-gateway-json' | 'magpie-default'
  readonly models: readonly StoredProviderModel[]
  readonly error?: string
}

export interface DiscoverGatewayOptions {
  readonly baseUrl?: string
  readonly apiKey?: string
  readonly configDir?: string
  readonly timeoutMs?: number
  readonly fetchImpl?: typeof fetch
}

function normalizeOriginAndApiBase(raw: string): { readonly origin: string; readonly apiBaseUrl: string } {
  const trimmed = raw.trim().replace(/\/+$/, '')
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`
  if (/\/v1$/i.test(withScheme)) {
    return { origin: withScheme.replace(/\/v1$/i, ''), apiBaseUrl: withScheme }
  }
  return { origin: withScheme, apiBaseUrl: `${withScheme}/v1` }
}

/** 仅读取非敏感的 ~/.config/magpie/gateway.json（端口/监听地址），严禁触碰 providers.json / logins.json。 */
export function readMagpieGatewayAddress(configDir = join(homedir(), '.config', 'magpie')): string | undefined {
  const gwPath = join(configDir, 'gateway.json')
  if (!existsSync(gwPath)) return undefined
  try {
    const raw = JSON.parse(readFileSync(gwPath, 'utf8')) as { addr?: unknown; port?: unknown }
    if (typeof raw.addr === 'string' && raw.addr.trim()) {
      const addr = raw.addr.trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '')
      return `http://${addr}`
    }
    if (typeof raw.port === 'number' && Number.isInteger(raw.port) && raw.port > 0 && raw.port <= 65535) {
      return `http://127.0.0.1:${raw.port}`
    }
  } catch {
    /* ignore malformed gateway.json */
  }
  return undefined
}

function parseModelsPayload(body: unknown): StoredProviderModel[] {
  if (!body || typeof body !== 'object') return []
  const rec = body as { data?: unknown; models?: unknown }
  const rawList = Array.isArray(rec.data) ? rec.data : (Array.isArray(rec.models) ? rec.models : [])
  const seen = new Set<string>()
  const out: StoredProviderModel[] = []
  for (const item of rawList) {
    if (typeof item === 'string' && item.trim()) {
      const id = item.trim()
      if (!seen.has(id)) { seen.add(id); out.push({ id, name: id }) }
      continue
    }
    if (!item || typeof item !== 'object') continue
    const obj = item as { id?: unknown; name?: unknown }
    const id = typeof obj.id === 'string' ? obj.id.trim() : ''
    if (!id || seen.has(id)) continue
    seen.add(id)
    const name = typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim() : id
    out.push({ id, name })
  }
  return out
}

export async function discoverLocalGateway(opts: DiscoverGatewayOptions = {}): Promise<DiscoveredGateway> {
  const explicit = opts.baseUrl?.trim()
  const fromFile = !explicit ? readMagpieGatewayAddress(opts.configDir) : undefined
  const source: DiscoveredGateway['source'] = explicit ? 'explicit' : (fromFile ? 'magpie-gateway-json' : 'magpie-default')
  const rawTarget = explicit || fromFile || DEFAULT_MAGPIE_ORIGIN
  const { origin, apiBaseUrl } = normalizeOriginAndApiBase(rawTarget)
  const kind: DiscoveredGateway['kind'] = source === 'explicit' && !/^http:\/\/(?:127\.0\.0\.1|localhost):3425$/i.test(origin)
    ? 'custom'
    : 'magpie'

  const fetchFn = opts.fetchImpl ?? fetch
  const timeoutMs = opts.timeoutMs ?? DEFAULT_DISCOVER_TIMEOUT_MS
  const headers: Record<string, string> = { accept: 'application/json' }
  if (opts.apiKey?.trim()) headers.authorization = `Bearer ${opts.apiKey.trim()}`

  try {
    const res = await fetchFn(`${apiBaseUrl}/models`, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!res.ok) {
      return {
        ok: false, kind, origin, apiBaseUrl, reachable: true, source, models: [],
        error: `HTTP ${res.status}`,
      }
    }
    const body = await res.json().catch(() => ({}))
    const models = parseModelsPayload(body)
    return { ok: true, kind, origin, apiBaseUrl, reachable: true, source, models }
  } catch (err) {
    const msg = String(redactValue(err instanceof Error ? err.message : String(err)).value)
    return { ok: false, kind, origin, apiBaseUrl, reachable: false, source, models: [], error: msg }
  }
}

export interface SyncGatewayProviderOptions extends DiscoverGatewayOptions {
  readonly providerId?: string
  readonly name?: string
  readonly api?: ProviderApiProtocol
}

/** 一键探测网关并把模型清单同步写入 ProviderManager（默认注册为 magpie / openai-completions）。 */
export async function syncGatewayProvider(
  providers: ProviderManager,
  opts: SyncGatewayProviderOptions = {},
): Promise<{ readonly discovery: DiscoveredGateway; readonly provider?: PublicProviderView }> {
  const discovery = await discoverLocalGateway(opts)
  if (!discovery.ok) return { discovery }
  const id = (opts.providerId?.trim() || (discovery.kind === 'magpie' ? 'magpie' : 'custom-gateway')).toLowerCase()
  const name = opts.name?.trim() || (discovery.kind === 'magpie' ? 'Magpie 本地网关' : `中转站 (${discovery.origin})`)
  const api: ProviderApiProtocol = opts.api ?? 'openai-completions'
  const provider = providers.upsertProvider({
    id,
    name,
    api,
    baseUrl: discovery.apiBaseUrl,
    ...(opts.apiKey !== undefined ? { apiKey: opts.apiKey } : {}),
    models: discovery.models,
  })
  return { discovery, provider }
}
