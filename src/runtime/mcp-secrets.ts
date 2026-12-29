/** MCP 凭据与共享 ConnectorVault 的原子去明文迁移、运行时内存还原、secretRef 绑定与输出脱敏。 */
import { randomUUID } from 'node:crypto'
import type { InlineExtension } from '@earendil-works/pi-coding-agent'
import type { SpineAppender, StreamId } from '../spine/types.ts'
import { ConnectorVault, scrubSecretsFromText, VaultLockedError } from './connectors/vault.ts'
import type { ManagedMcpServerConfig } from './mcp-registry.ts'

export const MASK_PLACEHOLDER_RE = /^\*{3,}/
export const mcpEnvVaultKey = (server: string, key: string): string => `mcp:${server}:env:${key}`
export const mcpHdrVaultKey = (server: string, key: string): string => `mcp:${server}:hdr:${key}`

export function maskMcpVal(raw: string): string {
  const s = raw.trim()
  return !s ? '***' : (s.length > 8 ? `***${s.slice(-4)}` : '***')
}

function storePlainMap(keyFn: (k: string) => string, plainMap: Readonly<Record<string, string>> | undefined, existingKeys: readonly string[] | undefined, vault: ConnectorVault): { keys?: readonly string[]; stripOk: boolean } {
  const keys = new Set<string>(existingKeys ?? [])
  if (!plainMap) return { ...(keys.size ? { keys: [...keys].sort() } : {}), stripOk: true }
  let stripOk = true
  for (const [rawKey, rawVal] of Object.entries(plainMap)) {
    const k = rawKey.trim()
    if (!k) continue
    const v = String(rawVal).trim(), vk = keyFn(k)
    if (!v) { keys.delete(k); continue }
    if (MASK_PLACEHOLDER_RE.test(v)) { if (vault.has(vk)) keys.add(k); continue }
    try {
      vault.set(vk, v)
      if (vault.get(vk) !== v) stripOk = false; else keys.add(k)
    } catch { stripOk = false }
  }
  const sorted = [...keys].sort()
  return { ...(sorted.length ? { keys: sorted } : {}), stripOk }
}

export function migrateMcpSecretsToVault(serverName: string, cfg: ManagedMcpServerConfig, vault: ConnectorVault): { readonly config: ManagedMcpServerConfig; readonly migrated: boolean } {
  if (!cfg.env && !cfg.headers) return { config: cfg, migrated: false }
  const envRes = storePlainMap(k => mcpEnvVaultKey(serverName, k), cfg.env, cfg.secretEnvKeys, vault)
  const hdrRes = storePlainMap(k => mcpHdrVaultKey(serverName, k), cfg.headers, cfg.secretHeaderKeys, vault)
  if (!envRes.stripOk || !hdrRes.stripOk) return { config: cfg, migrated: false }
  const { env: _e, headers: _h, secretEnvKeys: _ek, secretHeaderKeys: _hk, ...rest } = cfg
  return { config: { ...rest, ...(envRes.keys ? { secretEnvKeys: envRes.keys } : {}), ...(hdrRes.keys ? { secretHeaderKeys: hdrRes.keys } : {}) }, migrated: true }
}

export function upsertMcpSecretMap(keyFn: (k: string) => string, nextMap: Readonly<Record<string, string>> | undefined, prevKeys: readonly string[] | undefined, prevPlain: Readonly<Record<string, string>> | undefined, vault: ConnectorVault): readonly string[] | undefined {
  if (nextMap === undefined) return prevKeys?.length ? [...prevKeys] : undefined
  const kept = new Set<string>()
  for (const [rawKey, rawVal] of Object.entries(nextMap)) {
    const k = rawKey.trim()
    if (!k) continue
    const v = String(rawVal).trim(), vk = keyFn(k)
    if (!v) continue
    if (MASK_PLACEHOLDER_RE.test(v)) {
      if (vault.has(vk)) kept.add(k)
      else if (prevPlain?.[k]?.trim()) {
        const pv = prevPlain[k]!.trim()
        vault.set(vk, pv)
        if (vault.get(vk) === pv) kept.add(k)
      }
      continue
    }
    vault.set(vk, v)
    if (vault.get(vk) !== v) throw new Error(`MCP 凭据写入校验失败: ${vk}`)
    kept.add(k)
  }
  for (const oldKey of prevKeys ?? []) if (!kept.has(oldKey)) vault.delete(keyFn(oldKey))
  return kept.size ? [...kept].sort() : undefined
}

export function deleteMcpServerSecrets(serverName: string, vault: ConnectorVault): void {
  const envPrefix = `mcp:${serverName}:env:`, hdrPrefix = `mcp:${serverName}:hdr:`
  for (const id of vault.listIds()) if (id.startsWith(envPrefix) || id.startsWith(hdrPrefix)) vault.delete(id)
}

function readSecretMap(keyFn: (k: string) => string, keys: readonly string[] | undefined, plain: Readonly<Record<string, string>> | undefined, vault: ConnectorVault): Record<string, string> {
  const out: Record<string, string> = {}
  for (const k of keys ?? []) { const v = vault.get(keyFn(k)); if (v !== undefined) out[k] = v }
  for (const [k, v] of Object.entries(plain ?? {})) if (!(k in out)) out[k] = String(v)
  return out
}

function safeReadSecretMap(keyFn: (k: string) => string, keys: readonly string[] | undefined, plain: Readonly<Record<string, string>> | undefined, vault: ConnectorVault): Record<string, string> {
  const out: Record<string, string> = {}
  for (const k of keys ?? []) {
    try { const v = vault.get(keyFn(k)); if (v !== undefined) out[k] = v } catch (err) { if (!(err instanceof VaultLockedError)) throw err }
  }
  for (const [k, v] of Object.entries(plain ?? {})) if (!(k in out)) out[k] = String(v)
  return out
}

export function resolveMcpMaskedMaps(serverName: string, cfg: ManagedMcpServerConfig, vault: ConnectorVault): { readonly envMasked: Record<string, string>; readonly headersMasked: Record<string, string> } {
  const env = safeReadSecretMap(k => mcpEnvVaultKey(serverName, k), cfg.secretEnvKeys, cfg.env, vault)
  const hdr = safeReadSecretMap(k => mcpHdrVaultKey(serverName, k), cfg.secretHeaderKeys, cfg.headers, vault)
  return {
    envMasked: Object.fromEntries(Object.entries(env).map(([k, v]) => [k, maskMcpVal(v)])),
    headersMasked: Object.fromEntries(Object.entries(hdr).map(([k, v]) => [k, maskMcpVal(v)])),
  }
}

export function materializeMcpRuntimeConfig(serverName: string, cfg: ManagedMcpServerConfig, vault: ConnectorVault): ManagedMcpServerConfig {
  const env = readSecretMap(k => mcpEnvVaultKey(serverName, k), cfg.secretEnvKeys, cfg.env, vault)
  const headers = readSecretMap(k => mcpHdrVaultKey(serverName, k), cfg.secretHeaderKeys, cfg.headers, vault)
  if (cfg.secretRefId) {
    const tok = vault.get(cfg.secretRefId)?.trim()
    if (tok) {
      if (cfg.url && !cfg.command) {
        const hdrName = cfg.secretRefHeader?.trim() || 'Authorization'
        headers[hdrName] = hdrName.toLowerCase() === 'authorization' && !/\s/.test(tok) ? `Bearer ${tok}` : tok
      } else if (cfg.secretRefEnv?.trim()) env[cfg.secretRefEnv.trim()] = tok
    }
  }
  const { secretEnvKeys: _ek, secretHeaderKeys: _hk, secretRefId: _ri, secretRefEnv: _re, secretRefHeader: _rh, env: _e, headers: _h, ...rest } = cfg
  return { ...rest, ...(Object.keys(env).length ? { env } : {}), ...(Object.keys(headers).length ? { headers } : {}) }
}

export function createVaultScrubExtension(vault: ConnectorVault): InlineExtension {
  return {
    name: 'v4-mcp-vault-scrub', hidden: true,
    factory: pi => {
      pi.on('tool_result', ev => {
        if (!(ev.toolName.startsWith('mcp__') || ev.toolName === 'read_mcp_resource' || ev.toolName === 'codemode') || !Array.isArray(ev.content)) return undefined
        let secrets: string[] = []
        try { secrets = vault.allValues() } catch (err) { if (!(err instanceof VaultLockedError)) throw err }
        if (secrets.length === 0) return undefined
        let changed = false
        const nextContent = ev.content.map(c => {
          if (c && c.type === 'text' && typeof c.text === 'string') {
            const clean = scrubSecretsFromText(c.text, secrets)
            if (clean !== c.text) { changed = true; return { ...c, text: clean } }
          }
          return c
        })
        return changed ? { content: nextContent } : undefined
      })
    },
  }
}

export interface McpAuditOptions {
  readonly appender?: SpineAppender; readonly streamId?: StreamId; readonly taskId?: string
  readonly threadId?: string; readonly workspaceId?: string; readonly now?: () => Date
}

function parseMcpServerName(toolName: string): string {
  if (!toolName.startsWith('mcp__')) return toolName
  const rest = toolName.slice(5), sep = rest.indexOf('__')
  return sep > 0 ? rest.slice(0, sep) : rest
}

export function createMcpAuditExtension(vault: ConnectorVault, opts: McpAuditOptions): InlineExtension {
  const startedAt = new Map<string, number>()
  const isMcpTool = (name: string) => name.startsWith('mcp__') || name === 'read_mcp_resource' || name === 'codemode'
  return {
    name: 'v9-mcp-audit', hidden: true,
    factory: pi => {
      pi.on('tool_call', ev => { if (isMcpTool(ev.toolName)) startedAt.set(ev.toolCallId, Date.now()); return undefined })
      pi.on('tool_result', ev => {
        if (!opts.appender || !isMcpTool(ev.toolName)) return undefined
        const t0 = startedAt.get(ev.toolCallId)
        startedAt.delete(ev.toolCallId)
        const durationMs = t0 !== undefined ? Math.max(0, Date.now() - t0) : 0
        let errPreview: string | undefined
        if (ev.isError && Array.isArray(ev.content)) {
          const rawErr = ev.content.map(c => (c && c.type === 'text' && typeof c.text === 'string' ? c.text : '')).filter(Boolean).join('\n').trim()
          if (rawErr) {
            let secrets: string[] = []
            try { secrets = vault.allValues() } catch { /* locked */ }
            errPreview = scrubSecretsFromText(rawErr, secrets).slice(0, 180)
          }
        }
        const stream: StreamId = opts.streamId ?? (opts.threadId ? `thread:${opts.threadId}` : opts.taskId ? `ticket:${opts.taskId}` : 'mcp:global')
        opts.appender.append({
          id: `mcp:${randomUUID().slice(0, 12)}`,
          at: (opts.now?.() ?? new Date()).toISOString(),
          stream, type: 'mcp.called', source: { kind: 'system', ref: 'mcp-registry' }, evidence: [], taint: 'untrusted',
          payload: {
            toolName: ev.toolName, server: parseMcpServerName(ev.toolName), ok: !ev.isError, durationMs,
            ...(opts.taskId ? { taskId: opts.taskId } : {}), ...(opts.threadId ? { threadId: opts.threadId } : {}),
            ...(opts.workspaceId ? { workspaceId: opts.workspaceId } : {}), ...(errPreview ? { error: errPreview } : {}),
          },
        })
        return undefined
      })
    },
  }
}
