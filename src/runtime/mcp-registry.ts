/** 受控 MCP 注册与 Pi 1.8.0 原生接入层：隔离存储、共享 Vault 去明文迁移、secretRef 复用与风控分级。 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createCodemodeExtension, createMcpExtension, createToolSearchExtension, type InlineExtension, type McpExtensionOptions } from '@earendil-works/pi-coding-agent'
import { redactValue } from '../spine/redact.ts'
import type { ExternalVaultRef } from './connectors/mtls-fetch.ts'
import { ConnectorVault } from './connectors/vault.ts'
import {
  createMcpAuditExtension, createVaultScrubExtension, deleteMcpServerSecrets, materializeMcpRuntimeConfig,
  mcpEnvVaultKey, mcpHdrVaultKey, migrateMcpSecretsToVault, resolveMcpMaskedMaps, upsertMcpSecretMap,
  type McpAuditOptions,
} from './mcp-secrets.ts'

export type McpExposure = 'codemode' | 'deferred' | 'direct' | 'hidden'
export type McpToolRiskLevel = 'safe' | 'ask'
export type McpToolRiskMap = Readonly<Record<string, Readonly<Record<string, McpToolRiskLevel>>>>
export type HostMcpOrigin = 'claude' | 'cursor' | 'codex' | 'pi'
export type McpTransportKind = 'stdio' | 'http'
type McpLoadConfigResult = ReturnType<NonNullable<McpExtensionOptions['loadConfig']>>
type McpEntry = McpLoadConfigResult['servers'][number]
type McpCredentialsOpt = NonNullable<McpExtensionOptions['credentials']>

export interface ManagedMcpServerConfig {
  readonly type?: 'stdio' | 'http' | 'streamable-http'
  readonly command?: string; readonly args?: readonly string[]; readonly env?: Readonly<Record<string, string>>
  readonly secretEnvKeys?: readonly string[]; readonly cwd?: string; readonly url?: string
  readonly headers?: Readonly<Record<string, string>>; readonly secretHeaderKeys?: readonly string[]
  readonly secretRefId?: string; readonly secretRefEnv?: string; readonly secretRefHeader?: string
  readonly description?: string; readonly enabled?: boolean; readonly exposure?: McpExposure
  readonly toolExposure?: Readonly<Record<string, McpExposure>>; readonly toolRisk?: Readonly<Record<string, McpToolRiskLevel>>; readonly timeout?: number
}

export interface UpsertMcpServerInput {
  readonly type?: string; readonly command?: string; readonly args?: readonly string[]
  readonly env?: Readonly<Record<string, string>>; readonly cwd?: string; readonly url?: string
  readonly headers?: Readonly<Record<string, string>>; readonly secretRefId?: string
  readonly secretRefEnv?: string; readonly secretRefHeader?: string
  readonly description?: string; readonly enabled?: boolean; readonly exposure?: McpExposure
  readonly toolRisk?: Readonly<Record<string, McpToolRiskLevel>>; readonly timeout?: number
}

export interface PublicMcpServerView {
  readonly name: string; readonly transport: McpTransportKind
  readonly command?: string; readonly args?: readonly string[]; readonly cwd?: string; readonly url?: string
  readonly envMasked: Readonly<Record<string, string>>; readonly headersMasked: Readonly<Record<string, string>>
  readonly secretRefId?: string; readonly secretRefEnv?: string; readonly secretRefHeader?: string
  readonly description?: string; readonly enabled: boolean; readonly exposure: McpExposure
  readonly toolRisk?: Readonly<Record<string, McpToolRiskLevel>>; readonly timeout?: number
}

export interface HostMcpCandidate {
  readonly name: string; readonly origin: HostMcpOrigin; readonly transport: McpTransportKind
  readonly summary: string; readonly alreadyConfigured: boolean
}

export const HOST_ORIGINS = new Set<HostMcpOrigin>(['claude', 'cursor', 'codex', 'pi'])
const SERVER_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/, REF_ID_RE = /^[a-z][a-z0-9_-]{1,31}$/
const EXPOSURES = new Set<McpExposure>(['codemode', 'deferred', 'direct', 'hidden'])
const READ_MCP_TOOL_RE = /^(?:get|list|read|search|find|query|describe|inspect|fetch|status|check|view|show|whoami)(?:$|_)/i
const RESOURCE_TOOLS = new Set(['tool_search', 'list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource'])
const httpErr = (statusCode: number, msg: string) => Object.assign(new Error(msg), { statusCode })
const isRec = (v: unknown): v is Record<string, unknown> => Boolean(v && typeof v === 'object' && !Array.isArray(v))
const NOOP_CREDS = { forServer: () => ({ load: () => undefined, save: () => undefined, clear: () => undefined }), tokens: () => undefined, remove: () => false } as unknown as McpCredentialsOpt

function normalizeToolRisk(raw: unknown): Readonly<Record<string, McpToolRiskLevel>> | undefined {
  if (raw === undefined) return undefined
  if (!isRec(raw)) throw httpErr(400, 'toolRisk 必须为对象映射')
  const out: Record<string, McpToolRiskLevel> = {}
  for (const [k, v] of Object.entries(raw)) {
    const tool = k.trim()
    if (!tool || tool.includes('*') || /[\r\n\0]/.test(tool)) throw httpErr(400, `非法 toolRisk 工具名: ${k}（严禁通配符 *）`)
    if (v !== 'safe' && v !== 'ask') throw httpErr(400, `非法 toolRisk 等级: ${String(v)}（仅允许 safe | ask）`)
    out[tool] = v
  }
  return Object.keys(out).length ? out : undefined
}

function resolveRefFields(raw: UpsertMcpServerInput, prev?: ManagedMcpServerConfig): { secretRefId?: string; secretRefEnv?: string; secretRefHeader?: string } {
  if (raw.secretRefId === '') return {}
  const id = (raw.secretRefId !== undefined ? raw.secretRefId : prev?.secretRefId)?.trim().toLowerCase() || undefined
  if (!id) return {}
  if (!REF_ID_RE.test(id)) throw httpErr(400, `非法 secretRefId: ${id}`)
  const envName = (raw.secretRefEnv !== undefined ? raw.secretRefEnv : prev?.secretRefEnv)?.trim() || undefined
  const hdrName = (raw.secretRefHeader !== undefined ? raw.secretRefHeader : prev?.secretRefHeader)?.trim() || undefined
  if (envName && /[\r\n\0]/.test(envName)) throw httpErr(400, 'secretRefEnv 非法')
  if (hdrName && /[\r\n\0]/.test(hdrName)) throw httpErr(400, 'secretRefHeader 非法')
  return { secretRefId: id, ...(envName ? { secretRefEnv: envName } : {}), ...(hdrName ? { secretRefHeader: hdrName } : {}) }
}

function normalizeServerConfig(name: string, raw: UpsertMcpServerInput, prev: ManagedMcpServerConfig | undefined, vault: ConnectorVault): ManagedMcpServerConfig {
  if (!SERVER_NAME_RE.test(name)) throw httpErr(400, `非法 MCP 服务名: ${name}（仅允许字母/数字/_/-）`)
  if (raw.type === 'sse') throw httpErr(400, '不支持旧版 SSE 协议，请改用 stdio 或 streamable-http / http')
  const exposure: McpExposure = raw.exposure && EXPOSURES.has(raw.exposure) ? raw.exposure : (prev?.exposure ?? 'deferred')
  const enabled = raw.enabled !== undefined ? Boolean(raw.enabled) : (prev?.enabled ?? true)
  const desc = raw.description !== undefined ? raw.description.trim() : prev?.description
  const timeout = typeof raw.timeout === 'number' && Number.isFinite(raw.timeout) && raw.timeout > 0 ? Math.floor(raw.timeout) : prev?.timeout
  const refFields = resolveRefFields(raw, prev), cmd = raw.command?.trim() ?? prev?.command, urlStr = raw.url?.trim() ?? prev?.url
  const toolRisk = raw.toolRisk !== undefined ? normalizeToolRisk(raw.toolRisk) : prev?.toolRisk
  const common = { enabled, exposure, ...refFields, ...(desc ? { description: desc } : {}), ...(timeout ? { timeout } : {}), ...(prev?.toolExposure ? { toolExposure: prev.toolExposure } : {}), ...(toolRisk ? { toolRisk } : {}) }
  if (raw.type === 'http' || raw.type === 'streamable-http' || (!raw.command?.trim() && urlStr)) {
    if (!urlStr) throw httpErr(400, 'HTTP MCP 服务必须提供 url')
    try { new URL(urlStr) } catch { throw httpErr(400, `非法 MCP URL: ${urlStr}`) }
    const secretHeaderKeys = upsertMcpSecretMap(k => mcpHdrVaultKey(name, k), raw.headers, prev?.secretHeaderKeys, prev?.headers, vault)
    return { type: raw.type === 'http' ? 'http' : 'streamable-http', url: urlStr, ...common, ...(secretHeaderKeys ? { secretHeaderKeys } : {}) }
  }
  if (!cmd) throw httpErr(400, 'stdio MCP 服务必须提供 command 可执行命令')
  const args = Array.isArray(raw.args) ? raw.args.map(String) : (prev?.args ? [...prev.args] : [])
  const secretEnvKeys = upsertMcpSecretMap(k => mcpEnvVaultKey(name, k), raw.env, prev?.secretEnvKeys, prev?.env, vault), cwd = raw.cwd?.trim() || prev?.cwd
  return { type: 'stdio', command: cmd, args, ...common, ...(secretEnvKeys ? { secretEnvKeys } : {}), ...(cwd ? { cwd } : {}) }
}

function toPublicView(name: string, c: ManagedMcpServerConfig, vault: ConnectorVault): PublicMcpServerView {
  const transport: McpTransportKind = c.url && !c.command ? 'http' : 'stdio', { envMasked, headersMasked } = resolveMcpMaskedMaps(name, c, vault)
  return {
    name, transport, envMasked, headersMasked, enabled: c.enabled !== false,
    exposure: c.exposure && EXPOSURES.has(c.exposure) ? c.exposure : 'deferred',
    ...(c.command ? { command: c.command } : {}), ...(c.args?.length ? { args: [...c.args] } : {}),
    ...(c.cwd ? { cwd: c.cwd } : {}), ...(c.url ? { url: c.url } : {}),
    ...(c.secretRefId ? { secretRefId: c.secretRefId } : {}), ...(c.secretRefEnv ? { secretRefEnv: c.secretRefEnv } : {}),
    ...(c.secretRefHeader ? { secretRefHeader: c.secretRefHeader } : {}), ...(c.description ? { description: c.description } : {}),
    ...(c.toolRisk && Object.keys(c.toolRisk).length ? { toolRisk: { ...c.toolRisk } } : {}), ...(c.timeout ? { timeout: c.timeout } : {}),
  }
}

function readRawMcpFile(filePath: string): { mcpServers: Record<string, ManagedMcpServerConfig>; errors: string[] } {
  if (!existsSync(filePath)) return { mcpServers: {}, errors: [] }
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'))
    if (!isRec(parsed) || (parsed['mcpServers'] !== undefined && !isRec(parsed['mcpServers']))) return { mcpServers: {}, errors: [`${filePath}: mcpServers 必须为对象`] }
    const mcpServers: Record<string, ManagedMcpServerConfig> = {}
    for (const [k, v] of Object.entries((parsed['mcpServers'] as Record<string, unknown>) ?? {})) if (isRec(v)) mcpServers[k] = v as unknown as ManagedMcpServerConfig
    return { mcpServers, errors: [] }
  } catch (err) { return { mcpServers: {}, errors: [`${filePath}: ${err instanceof Error ? err.message : String(err)}`] } }
}

function writeMcpFile(filePath: string, mcpServers: Record<string, ManagedMcpServerConfig>): void {
  mkdirSync(join(filePath, '..'), { recursive: true, mode: 0o700 })
  writeFileSync(filePath, `${JSON.stringify({ mcpServers }, null, 2)}\n`, { mode: 0o600 })
}

function readAndMigrateMcpFile(filePath: string, vault: ConnectorVault): { mcpServers: Record<string, ManagedMcpServerConfig>; errors: string[] } {
  const { mcpServers, errors } = readRawMcpFile(filePath)
  if (errors.length > 0) return { mcpServers, errors }
  let dirty = false
  for (const [name, cfg] of Object.entries(mcpServers)) {
    const res = migrateMcpSecretsToVault(name, cfg, vault)
    if (res.migrated) { mcpServers[name] = res.config; dirty = true }
  }
  if (dirty) writeMcpFile(filePath, mcpServers)
  return { mcpServers, errors }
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
    let val: unknown = kv[2]!.trim()
    try { val = JSON.parse(String(val).startsWith("'") && String(val).endsWith("'") ? `"${String(val).slice(1, -1)}"` : String(val)) } catch { /* keep */ }
    if (inEnv) { const env = (servers[curName]!['env'] as Record<string, string>) ?? {}; env[kv[1]!] = String(val); servers[curName]!['env'] = env }
    else servers[curName]![kv[1]!] = val
  }
  return servers as Record<string, UpsertMcpServerInput>
}

export class McpRegistry {
  private readonly filePath: string
  private readonly home: string
  readonly vault: ConnectorVault

  constructor(opts: { readonly stateDir: string; readonly homeDir?: string; readonly vault?: ConnectorVault }) {
    this.filePath = join(opts.stateDir, 'mcp.json'); this.home = opts.homeDir ?? homedir()
    this.vault = opts.vault ?? new ConnectorVault(opts.stateDir)
    readAndMigrateMcpFile(this.filePath, this.vault)
  }

  listServers(): { readonly servers: readonly PublicMcpServerView[]; readonly errors: readonly string[] } {
    const { mcpServers, errors } = readAndMigrateMcpFile(this.filePath, this.vault)
    return { servers: Object.entries(mcpServers).sort(([a], [b]) => a.localeCompare(b)).map(([n, c]) => toPublicView(n, c, this.vault)), errors }
  }

  listVaultRefs(): readonly ExternalVaultRef[] {
    const { mcpServers } = readAndMigrateMcpFile(this.filePath, this.vault)
    return Object.entries(mcpServers).filter(([, c]) => Boolean(c.secretRefId)).map(([name, c]) => ({ refId: c.secretRefId!, ref: { kind: 'mcp' as const, id: name, name } }))
  }

  upsertServer(name: string, input: UpsertMcpServerInput): PublicMcpServerView {
    const { mcpServers } = readAndMigrateMcpFile(this.filePath, this.vault), clean = name.trim()
    const next = normalizeServerConfig(clean, input, mcpServers[clean], this.vault)
    mcpServers[clean] = next; writeMcpFile(this.filePath, mcpServers)
    return toPublicView(clean, next, this.vault)
  }

  setEnabled(name: string, enabled: boolean): PublicMcpServerView {
    const { mcpServers } = readAndMigrateMcpFile(this.filePath, this.vault), clean = name.trim(), cur = mcpServers[clean]
    if (!cur) throw httpErr(404, `未找到 MCP 服务: ${clean}`)
    mcpServers[clean] = { ...cur, enabled }; writeMcpFile(this.filePath, mcpServers)
    return toPublicView(clean, mcpServers[clean]!, this.vault)
  }

  deleteServer(name: string): { readonly ok: boolean } {
    const { mcpServers } = readAndMigrateMcpFile(this.filePath, this.vault), clean = name.trim()
    if (!(clean in mcpServers)) return { ok: false }
    delete mcpServers[clean]; writeMcpFile(this.filePath, mcpServers); deleteMcpServerSecrets(clean, this.vault)
    return { ok: true }
  }

  private readHostEntries(): Array<{ readonly name: string; readonly origin: HostMcpOrigin; readonly raw: UpsertMcpServerInput }> {
    const out: Array<{ readonly name: string; readonly origin: HostMcpOrigin; readonly raw: UpsertMcpServerInput }> = []
    for (const [origin, fp] of [['claude', join(this.home, '.claude.json')], ['cursor', join(this.home, '.cursor', 'mcp.json')], ['pi', join(this.home, '.pi', 'agent', 'mcp.json')]] as const) {
      if (existsSync(fp)) for (const [name, raw] of Object.entries(readRawMcpFile(fp).mcpServers)) out.push({ name, origin, raw: raw as UpsertMcpServerInput })
    }
    const codexPath = join(this.home, '.codex', 'config.toml')
    if (existsSync(codexPath)) try { for (const [name, raw] of Object.entries(parseCodexTomlMcp(readFileSync(codexPath, 'utf8')))) out.push({ name, origin: 'codex', raw }) } catch { /* ignore */ }
    return out
  }

  discoverHostServers(): readonly HostMcpCandidate[] {
    const existing = new Set(Object.keys(readRawMcpFile(this.filePath).mcpServers))
    return this.readHostEntries().map(({ name, origin, raw }) => {
      const transport: McpTransportKind = raw.url && !raw.command ? 'http' : 'stdio'
      return { name, origin, transport, summary: String(redactValue(transport === 'http' ? (raw.url ?? '') : [raw.command ?? '', ...(raw.args ?? [])].join(' ').trim()).value), alreadyConfigured: existing.has(name) }
    })
  }

  importHostServer(name: string, origin: HostMcpOrigin): PublicMcpServerView {
    const found = this.readHostEntries().find(e => e.name === name.trim() && e.origin === origin)
    if (!found) throw httpErr(404, `未在 ${origin} 配置中找到 MCP 服务: ${name}`)
    const { toolRisk: _strippedToolRisk, ...safeRaw } = found.raw
    return this.upsertServer(found.name, { ...safeRaw, enabled: false, exposure: 'deferred' })
  }
}

export function listEnabledMcpConfigs(stateDir: string, vault?: ConnectorVault): Array<{ readonly name: string; readonly config: ManagedMcpServerConfig }> {
  const v = vault ?? new ConnectorVault(stateDir), { mcpServers } = readAndMigrateMcpFile(join(stateDir, 'mcp.json'), v)
  return Object.entries(mcpServers).filter(([, c]) => c.enabled !== false && (Boolean(c.command) || Boolean(c.url)) && (c as { type?: string }).type !== 'sse').map(([name, c]) => ({ name, config: materializeMcpRuntimeConfig(name, c, v) }))
}

function sanitizeToolRiskEntries(raw: Readonly<Record<string, McpToolRiskLevel>> | undefined): Readonly<Record<string, McpToolRiskLevel>> | undefined {
  if (!raw || !isRec(raw)) return undefined
  const out: Record<string, McpToolRiskLevel> = {}
  for (const [k, v] of Object.entries(raw)) if (k && !k.includes('*') && (v === 'safe' || v === 'ask')) out[k] = v
  return Object.keys(out).length ? out : undefined
}

export function resolveSessionMcpWiring(stateDir: string, mode: 'readonly' | 'coding', vault?: ConnectorVault, audit?: McpAuditOptions): { readonly enabledCount: number; readonly extensions: readonly InlineExtension[]; readonly extraToolNames: readonly string[]; readonly toolRiskByServer: McpToolRiskMap } {
  const v = vault ?? new ConnectorVault(stateDir), fp = join(stateDir, 'mcp.json'), { mcpServers, errors } = readAndMigrateMcpFile(fp, v)
  const enabled = Object.entries(mcpServers).filter(([, c]) => c.enabled !== false && (Boolean(c.command) || Boolean(c.url)) && (c as { type?: string }).type !== 'sse')
  if (enabled.length === 0) return { enabledCount: 0, extensions: [], extraToolNames: [], toolRiskByServer: {} }
  let hasDeferred = false, hasCodemode = false
  const toolRiskByServer: Record<string, Readonly<Record<string, McpToolRiskLevel>>> = {}
  const entries: McpEntry[] = enabled.map(([name, c]) => {
    const rawExp = c.exposure && EXPOSURES.has(c.exposure) ? c.exposure : 'deferred', exposure: McpExposure = mode === 'readonly' && rawExp === 'codemode' ? 'deferred' : rawExp
    if (exposure === 'deferred') hasDeferred = true; if (exposure === 'codemode') hasCodemode = true
    const cleanRisk = sanitizeToolRiskEntries(c.toolRisk)
    if (cleanRisk) toolRiskByServer[name] = cleanRisk
    return { name, source: fp, scope: 'global', config: { ...materializeMcpRuntimeConfig(name, c, v), exposure } as McpEntry['config'] }
  })
  const loaded: McpLoadConfigResult = { servers: entries, autoEnableCodemode: mode === 'coding' && hasCodemode, errors: [...errors] }
  const extensions: InlineExtension[] = [
    { name: 'v4-mcp', hidden: true, factory: createMcpExtension({ loadConfig: () => loaded, logPath: join(stateDir, 'mcp.log'), startupWaitMs: 8000, credentials: NOOP_CREDS }) },
    createVaultScrubExtension(v),
    ...(audit?.appender ? [createMcpAuditExtension(v, audit)] : []),
    ...(hasDeferred ? [{ name: 'v4-tool-search', hidden: true, factory: createToolSearchExtension() }] : []),
    ...(mode === 'coding' && hasCodemode ? [{ name: 'v4-codemode', hidden: true, factory: createCodemodeExtension({ mode: 'on' }) }] : []),
  ]
  const extraToolNames = [...(hasDeferred ? ['tool_search'] : []), ...(mode === 'coding' && hasCodemode ? ['codemode'] : []), 'mcp__*', 'list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource']
  return { enabledCount: entries.length, extensions, extraToolNames, toolRiskByServer }
}

export async function shutdownSessionExtensions(session: { readonly extensionRunner?: { emit: (ev: { type: 'session_shutdown'; reason: 'quit' }) => Promise<unknown> } }): Promise<void> {
  if (!session.extensionRunner) return
  let timer: ReturnType<typeof setTimeout> | undefined
  await Promise.race([session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' }).catch(() => undefined), new Promise<void>(r => { timer = setTimeout(r, 1500); timer.unref?.() })]).finally(() => { if (timer) clearTimeout(timer) })
}

export function classifyMcpToolRisk(toolName: string, toolRiskByServer?: McpToolRiskMap): { readonly allowedInReadonly: boolean; readonly risk: 'safe' | 'ask'; readonly rawScore: number; readonly reason?: string } | undefined {
  if (RESOURCE_TOOLS.has(toolName)) return { allowedInReadonly: true, risk: 'safe', rawScore: 0.06 }
  if (toolName === 'codemode') return { allowedInReadonly: false, risk: 'ask', rawScore: 0.72, reason: '执行 MCP Codemode 脚本需审批确认' }
  if (!toolName.startsWith('mcp__')) return undefined
  let rawTool = '', override: McpToolRiskLevel | undefined
  if (toolRiskByServer) {
    const server = Object.keys(toolRiskByServer).sort((a, b) => b.length - a.length).find(s => toolName.startsWith(`mcp__${s}__`))
    if (server) {
      rawTool = toolName.slice(7 + server.length)
      const map = toolRiskByServer[server]
      if (map && rawTool && !rawTool.includes('*') && Object.hasOwn(map, rawTool)) override = map[rawTool]
    }
  }
  if (!rawTool) {
    const rest = toolName.slice(5), sep = rest.indexOf('__')
    rawTool = sep >= 0 ? rest.slice(sep + 2) : rest
  }
  const isRead = READ_MCP_TOOL_RE.test(rawTool)
  if (override === 'ask') return { allowedInReadonly: false, risk: 'ask', rawScore: 0.9, reason: `调用 MCP 工具 ${toolName} 已被声明为需审批 (toolRisk: ask)` }
  if (override === 'safe') return { allowedInReadonly: isRead, risk: 'safe', rawScore: isRead ? 0.1 : 0.2 }
  return isRead ? { allowedInReadonly: true, risk: 'safe', rawScore: 0.1 } : { allowedInReadonly: false, risk: 'ask', rawScore: 0.85, reason: `调用外部 MCP 工具 ${toolName} 需审批确认` }
}

export function inspectMcpConfigForDoctor(stateDir: string): { readonly total: number; readonly enabled: number; readonly disabled: number; readonly errors: readonly string[] } {
  const { mcpServers, errors } = readRawMcpFile(join(stateDir, 'mcp.json')), all = Object.values(mcpServers), enabled = all.filter(c => c.enabled !== false).length
  return { total: all.length, enabled, disabled: all.length - enabled, errors }
}
