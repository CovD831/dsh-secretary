/** 受控 MCP 注册与 Pi 1.8.0 原生接入层：隔离存储于 <stateDir>/mcp.json、默认 deferred 按需检索、凭据脱敏与只读/审批风控分级。 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  createCodemodeExtension, createMcpExtension, createToolSearchExtension,
  type InlineExtension, type McpExtensionOptions,
} from '@earendil-works/pi-coding-agent'
import { redactValue } from '../spine/redact.ts'

export type McpExposure = 'codemode' | 'deferred' | 'direct' | 'hidden'
export type HostMcpOrigin = 'claude' | 'cursor' | 'codex' | 'pi'
export type McpTransportKind = 'stdio' | 'http'

type McpLoadConfigResult = ReturnType<NonNullable<McpExtensionOptions['loadConfig']>>
type McpEntry = McpLoadConfigResult['servers'][number]
type McpCredentialsOpt = NonNullable<McpExtensionOptions['credentials']>

export interface ManagedMcpServerConfig {
  readonly type?: 'stdio' | 'http' | 'streamable-http'
  readonly command?: string
  readonly args?: readonly string[]
  readonly env?: Readonly<Record<string, string>>
  readonly cwd?: string
  readonly url?: string
  readonly headers?: Readonly<Record<string, string>>
  readonly description?: string
  readonly enabled?: boolean
  readonly exposure?: McpExposure
  readonly toolExposure?: Readonly<Record<string, McpExposure>>
  readonly timeout?: number
}

export interface UpsertMcpServerInput {
  readonly type?: string
  readonly command?: string
  readonly args?: readonly string[]
  readonly env?: Readonly<Record<string, string>>
  readonly cwd?: string
  readonly url?: string
  readonly headers?: Readonly<Record<string, string>>
  readonly description?: string
  readonly enabled?: boolean
  readonly exposure?: McpExposure
  readonly timeout?: number
}

export interface PublicMcpServerView {
  readonly name: string
  readonly transport: McpTransportKind
  readonly command?: string
  readonly args?: readonly string[]
  readonly cwd?: string
  readonly url?: string
  readonly envMasked: Readonly<Record<string, string>>
  readonly headersMasked: Readonly<Record<string, string>>
  readonly description?: string
  readonly enabled: boolean
  readonly exposure: McpExposure
  readonly timeout?: number
}

export interface HostMcpCandidate {
  readonly name: string
  readonly origin: HostMcpOrigin
  readonly transport: McpTransportKind
  readonly summary: string
  readonly alreadyConfigured: boolean
}

export const HOST_ORIGINS = new Set<HostMcpOrigin>(['claude', 'cursor', 'codex', 'pi'])
const SERVER_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/
const EXPOSURES = new Set<McpExposure>(['codemode', 'deferred', 'direct', 'hidden'])
const MASK_PLACEHOLDER_RE = /^\*{3,}/
const READ_MCP_TOOL_RE = /^(?:get|list|read|search|find|query|describe|inspect|fetch|status|check|view|show|whoami)(?:$|_)/i
const RESOURCE_TOOLS = new Set(['tool_search', 'list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource'])
const httpErr = (statusCode: number, msg: string) => Object.assign(new Error(msg), { statusCode })
const isRec = (v: unknown): v is Record<string, unknown> => Boolean(v && typeof v === 'object' && !Array.isArray(v))

const NOOP_CREDS = {
  forServer: () => ({ load: () => undefined, save: () => undefined, clear: () => undefined }),
  tokens: () => undefined,
  remove: () => false,
} as unknown as McpCredentialsOpt

function maskVal(raw: string): string {
  const s = raw.trim()
  if (!s) return '***'
  return s.length > 8 ? `***${s.slice(-4)}` : '***'
}

function maskMap(m?: Readonly<Record<string, string>>): Record<string, string> {
  if (!m) return {}
  return Object.fromEntries(Object.entries(m).map(([k, v]) => [k, maskVal(String(v))]))
}

function mergeSecretMap(next: Readonly<Record<string, string>> | undefined, prev: Readonly<Record<string, string>> | undefined): Record<string, string> | undefined {
  if (!next) return prev ? { ...prev } : undefined
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(next)) {
    const key = k.trim(); if (!key) continue
    out[key] = MASK_PLACEHOLDER_RE.test(v) && prev?.[key] !== undefined ? prev[key]! : String(v)
  }
  return Object.keys(out).length ? out : undefined
}

function normalizeServerConfig(name: string, raw: UpsertMcpServerInput, prev?: ManagedMcpServerConfig): ManagedMcpServerConfig {
  if (!SERVER_NAME_RE.test(name)) throw httpErr(400, `非法 MCP 服务名: ${name}（仅允许字母/数字/_/-）`)
  if (raw.type === 'sse') throw httpErr(400, '不支持旧版 SSE 协议，请改用 stdio 或 streamable-http / http')
  const exposure: McpExposure = raw.exposure && EXPOSURES.has(raw.exposure) ? raw.exposure : (prev?.exposure ?? 'deferred')
  const enabled = raw.enabled !== undefined ? Boolean(raw.enabled) : (prev?.enabled ?? true)
  const desc = raw.description !== undefined ? raw.description.trim() : prev?.description
  const timeout = typeof raw.timeout === 'number' && Number.isFinite(raw.timeout) && raw.timeout > 0 ? Math.floor(raw.timeout) : prev?.timeout

  const cmd = raw.command?.trim() ?? prev?.command
  const urlStr = raw.url?.trim() ?? prev?.url
  if (raw.type === 'http' || raw.type === 'streamable-http' || (!raw.command?.trim() && urlStr)) {
    if (!urlStr) throw httpErr(400, 'HTTP MCP 服务必须提供 url')
    try { new URL(urlStr) } catch { throw httpErr(400, `非法 MCP URL: ${urlStr}`) }
    const headers = mergeSecretMap(raw.headers, prev?.headers)
    return {
      type: raw.type === 'http' ? 'http' : 'streamable-http',
      url: urlStr, enabled, exposure,
      ...(headers ? { headers } : {}), ...(desc ? { description: desc } : {}), ...(timeout ? { timeout } : {}),
      ...(prev?.toolExposure ? { toolExposure: prev.toolExposure } : {}),
    }
  }
  if (!cmd) throw httpErr(400, 'stdio MCP 服务必须提供 command 可执行命令')
  const args = Array.isArray(raw.args) ? raw.args.map(String) : (prev?.args ? [...prev.args] : [])
  const env = mergeSecretMap(raw.env, prev?.env)
  const cwd = raw.cwd?.trim() || prev?.cwd
  return {
    type: 'stdio', command: cmd, args, enabled, exposure,
    ...(env ? { env } : {}), ...(cwd ? { cwd } : {}), ...(desc ? { description: desc } : {}), ...(timeout ? { timeout } : {}),
    ...(prev?.toolExposure ? { toolExposure: prev.toolExposure } : {}),
  }
}

function toPublicView(name: string, c: ManagedMcpServerConfig): PublicMcpServerView {
  const transport: McpTransportKind = c.url && !c.command ? 'http' : 'stdio'
  return {
    name, transport,
    ...(c.command ? { command: c.command } : {}), ...(c.args?.length ? { args: [...c.args] } : {}),
    ...(c.cwd ? { cwd: c.cwd } : {}), ...(c.url ? { url: c.url } : {}),
    envMasked: maskMap(c.env), headersMasked: maskMap(c.headers),
    ...(c.description ? { description: c.description } : {}),
    enabled: c.enabled !== false,
    exposure: c.exposure && EXPOSURES.has(c.exposure) ? c.exposure : 'deferred',
    ...(c.timeout ? { timeout: c.timeout } : {}),
  }
}

function readRawMcpFile(filePath: string): { mcpServers: Record<string, ManagedMcpServerConfig>; errors: string[] } {
  if (!existsSync(filePath)) return { mcpServers: {}, errors: [] }
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'))
    if (!isRec(parsed) || (parsed['mcpServers'] !== undefined && !isRec(parsed['mcpServers']))) {
      return { mcpServers: {}, errors: [`${filePath}: mcpServers 必须为对象`] }
    }
    const mcpServers: Record<string, ManagedMcpServerConfig> = {}
    for (const [k, v] of Object.entries((parsed['mcpServers'] as Record<string, unknown>) ?? {})) {
      if (isRec(v)) mcpServers[k] = v as unknown as ManagedMcpServerConfig
    }
    return { mcpServers, errors: [] }
  } catch (err) {
    return { mcpServers: {}, errors: [`${filePath}: ${err instanceof Error ? err.message : String(err)}`] }
  }
}

function parseCodexTomlMcp(raw: string): Record<string, UpsertMcpServerInput> {
  const servers: Record<string, Record<string, unknown>> = {}
  let curName = '', inEnv = false
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim()
    if (!line) continue
    const sec = /^\[mcp_servers\.(?:"([^"]+)"|([A-Za-z0-9_-]+))(?:\.(env))?\]$/.exec(line)
    if (sec) { curName = sec[1] ?? sec[2] ?? ''; inEnv = sec[3] === 'env'; servers[curName] ??= {}; continue }
    if (line.startsWith('[')) { curName = ''; inEnv = false; continue }
    if (!curName) continue
    const kv = /^([A-Za-z0-9_-]+)\s*=\s*(.+)$/.exec(line)
    if (!kv) continue
    const k = kv[1]!, valRaw = kv[2]!.trim()
    let val: unknown = valRaw
    try { val = JSON.parse(valRaw.startsWith("'") && valRaw.endsWith("'") ? `"${valRaw.slice(1, -1)}"` : valRaw) } catch { /* keep string */ }
    if (inEnv) { const env = (servers[curName]!['env'] as Record<string, string>) ?? {}; env[k] = String(val); servers[curName]!['env'] = env }
    else servers[curName]![k] = val
  }
  return servers as Record<string, UpsertMcpServerInput>
}

export class McpRegistry {
  private readonly filePath: string
  private readonly home: string

  constructor(opts: { readonly stateDir: string; readonly homeDir?: string }) {
    this.filePath = join(opts.stateDir, 'mcp.json')
    this.home = opts.homeDir ?? homedir()
  }

  private writeServers(mcpServers: Record<string, ManagedMcpServerConfig>): void {
    mkdirSync(join(this.filePath, '..'), { recursive: true, mode: 0o700 })
    writeFileSync(this.filePath, `${JSON.stringify({ mcpServers }, null, 2)}\n`, { mode: 0o600 })
  }

  listServers(): { readonly servers: readonly PublicMcpServerView[]; readonly errors: readonly string[] } {
    const { mcpServers, errors } = readRawMcpFile(this.filePath)
    const servers = Object.entries(mcpServers).sort(([a], [b]) => a.localeCompare(b)).map(([n, c]) => toPublicView(n, c))
    return { servers, errors }
  }

  upsertServer(name: string, input: UpsertMcpServerInput): PublicMcpServerView {
    const { mcpServers } = readRawMcpFile(this.filePath)
    const clean = name.trim(), next = normalizeServerConfig(clean, input, mcpServers[clean])
    mcpServers[clean] = next; this.writeServers(mcpServers)
    return toPublicView(clean, next)
  }

  setEnabled(name: string, enabled: boolean): PublicMcpServerView {
    const { mcpServers } = readRawMcpFile(this.filePath), clean = name.trim(), cur = mcpServers[clean]
    if (!cur) throw httpErr(404, `未找到 MCP 服务: ${clean}`)
    mcpServers[clean] = { ...cur, enabled }; this.writeServers(mcpServers)
    return toPublicView(clean, mcpServers[clean]!)
  }

  deleteServer(name: string): { readonly ok: boolean } {
    const { mcpServers } = readRawMcpFile(this.filePath), clean = name.trim()
    if (!(clean in mcpServers)) return { ok: false }
    delete mcpServers[clean]; this.writeServers(mcpServers)
    return { ok: true }
  }

  private readHostEntries(): Array<{ readonly name: string; readonly origin: HostMcpOrigin; readonly raw: UpsertMcpServerInput }> {
    const out: Array<{ readonly name: string; readonly origin: HostMcpOrigin; readonly raw: UpsertMcpServerInput }> = []
    for (const [origin, fp] of [
      ['claude', join(this.home, '.claude.json')], ['cursor', join(this.home, '.cursor', 'mcp.json')], ['pi', join(this.home, '.pi', 'agent', 'mcp.json')],
    ] as const) {
      if (!existsSync(fp)) continue
      for (const [name, raw] of Object.entries(readRawMcpFile(fp).mcpServers)) out.push({ name, origin, raw: raw as UpsertMcpServerInput })
    }
    const codexPath = join(this.home, '.codex', 'config.toml')
    if (existsSync(codexPath)) {
      try { for (const [name, raw] of Object.entries(parseCodexTomlMcp(readFileSync(codexPath, 'utf8')))) out.push({ name, origin: 'codex', raw }) } catch { /* ignore */ }
    }
    return out
  }

  discoverHostServers(): readonly HostMcpCandidate[] {
    const existing = new Set(Object.keys(readRawMcpFile(this.filePath).mcpServers))
    return this.readHostEntries().map(({ name, origin, raw }) => {
      const transport: McpTransportKind = raw.url && !raw.command ? 'http' : 'stdio'
      const summary = String(redactValue(transport === 'http' ? (raw.url ?? '') : [raw.command ?? '', ...(raw.args ?? [])].join(' ').trim()).value)
      return { name, origin, transport, summary, alreadyConfigured: existing.has(name) }
    })
  }

  importHostServer(name: string, origin: HostMcpOrigin): PublicMcpServerView {
    const found = this.readHostEntries().find(e => e.name === name.trim() && e.origin === origin)
    if (!found) throw httpErr(404, `未在 ${origin} 配置中找到 MCP 服务: ${name}`)
    return this.upsertServer(found.name, { ...found.raw, enabled: false, exposure: 'deferred' })
  }
}

export function listEnabledMcpConfigs(stateDir: string): Array<{ readonly name: string; readonly config: ManagedMcpServerConfig }> {
  const { mcpServers } = readRawMcpFile(join(stateDir, 'mcp.json'))
  return Object.entries(mcpServers)
    .filter(([, c]) => c.enabled !== false && (Boolean(c.command) || Boolean(c.url)) && (c as { type?: string }).type !== 'sse')
    .map(([name, config]) => ({ name, config }))
}

export function resolveSessionMcpWiring(stateDir: string, mode: 'readonly' | 'coding'): {
  readonly enabledCount: number; readonly extensions: readonly InlineExtension[]; readonly extraToolNames: readonly string[]
} {
  const fp = join(stateDir, 'mcp.json'), { mcpServers, errors } = readRawMcpFile(fp)
  const enabled = Object.entries(mcpServers).filter(([, c]) => c.enabled !== false && (Boolean(c.command) || Boolean(c.url)) && (c as { type?: string }).type !== 'sse')
  if (enabled.length === 0) return { enabledCount: 0, extensions: [], extraToolNames: [] }

  let hasDeferred = false, hasCodemode = false
  const entries: McpEntry[] = enabled.map(([name, c]) => {
    const rawExp = c.exposure && EXPOSURES.has(c.exposure) ? c.exposure : 'deferred'
    const exposure: McpExposure = mode === 'readonly' && rawExp === 'codemode' ? 'deferred' : rawExp
    if (exposure === 'deferred') hasDeferred = true
    if (exposure === 'codemode') hasCodemode = true
    return { name, source: fp, scope: 'global', config: { ...c, exposure } as McpEntry['config'] }
  })
  const loaded: McpLoadConfigResult = { servers: entries, autoEnableCodemode: mode === 'coding' && hasCodemode, errors: [...errors] }
  const extensions: InlineExtension[] = [
    { name: 'v4-mcp', hidden: true, factory: createMcpExtension({ loadConfig: () => loaded, logPath: join(stateDir, 'mcp.log'), startupWaitMs: 8000, credentials: NOOP_CREDS }) },
    ...(hasDeferred ? [{ name: 'v4-tool-search', hidden: true, factory: createToolSearchExtension() }] : []),
    ...(mode === 'coding' && hasCodemode ? [{ name: 'v4-codemode', hidden: true, factory: createCodemodeExtension({ mode: 'on' }) }] : []),
  ]
  const extraToolNames = [
    ...(hasDeferred ? ['tool_search'] : []), ...(mode === 'coding' && hasCodemode ? ['codemode'] : []),
    'mcp__*', 'list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource',
  ]
  return { enabledCount: entries.length, extensions, extraToolNames }
}

export async function shutdownSessionExtensions(session: { readonly extensionRunner?: { emit: (ev: { type: 'session_shutdown'; reason: 'quit' }) => Promise<unknown> } }): Promise<void> {
  if (!session.extensionRunner) return
  let timer: ReturnType<typeof setTimeout> | undefined
  await Promise.race([
    session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' }).catch(() => undefined),
    new Promise<void>(r => { timer = setTimeout(r, 1500); timer.unref?.() }),
  ]).finally(() => { if (timer) clearTimeout(timer) })
}

export function classifyMcpToolRisk(toolName: string): { readonly allowedInReadonly: boolean; readonly risk: 'safe' | 'ask'; readonly rawScore: number; readonly reason?: string } | undefined {
  if (RESOURCE_TOOLS.has(toolName)) return { allowedInReadonly: true, risk: 'safe', rawScore: 0.06 }
  if (toolName === 'codemode') return { allowedInReadonly: false, risk: 'ask', rawScore: 0.72, reason: '执行 MCP Codemode 脚本需审批确认' }
  if (!toolName.startsWith('mcp__')) return undefined
  const rest = toolName.slice(5), sep = rest.indexOf('__'), rawTool = sep >= 0 ? rest.slice(sep + 2) : rest
  if (READ_MCP_TOOL_RE.test(rawTool)) return { allowedInReadonly: true, risk: 'safe', rawScore: 0.1 }
  return { allowedInReadonly: false, risk: 'ask', rawScore: 0.85, reason: `调用外部 MCP 工具 ${toolName} 需审批确认` }
}

export function inspectMcpConfigForDoctor(stateDir: string): { readonly total: number; readonly enabled: number; readonly disabled: number; readonly errors: readonly string[] } {
  const { mcpServers, errors } = readRawMcpFile(join(stateDir, 'mcp.json')), all = Object.values(mcpServers)
  const enabled = all.filter(c => c.enabled !== false).length
  return { total: all.length, enabled, disabled: all.length - enabled, errors }
}
