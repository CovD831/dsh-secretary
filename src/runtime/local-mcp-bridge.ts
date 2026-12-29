/** 外部 CLI 专用本机 Streamable HTTP MCP 桥 (/mcp)：严格按 gw_* 租约角色装配工具、防越权密级隔离与 M0 审计。 */
import { randomUUID } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'
import { assembleMemoryPrompt, buildExternalMemoryPreface, type MemoryFtsIndex } from '../memory/index.ts'
import type { Settings } from '../policy.ts'
import { redactValue } from '../spine/redact.ts'
import type { SpineAppender, StreamId } from '../spine/types.ts'
import { buildAssetsSummary, type AssetsSummaryResponse } from './assets-summary.ts'
import type { ConnectorGateway } from './connectors/gateway.ts'
import { scrubSecretsFromText } from './connectors/vault.ts'
import { buildEgoBrowserWorkerTools, EgoBrowserRunner } from './ego-browser/index.ts'
import type { GatewayLeaseInfo, GatewaySubHandler } from './loopback-gateway.ts'
import { executePlannerReadonlyTool, type PlannerReadonlyDeps } from './planner-readonly-tools.ts'
import type { AsyncJobRunner, MediaBlobStore } from './media/index.ts'
import { formatMediaOutcomeText } from './media/index.ts'
import type { RulingManager } from './rulings.ts'
import type { SkillRegistry } from './skill-registry.ts'

export const PLANNER_HOST_MCP_ALLOWLIST: ReadonlySet<string> = new Set([
  'mcp__dsh_host__ws_tree', 'mcp__dsh_host__ws_read', 'mcp__dsh_host__ws_grep', 'mcp__dsh_host__git_readonly',
  'mcp__dsh_host__asset_list', 'mcp__dsh_host__connector_read', 'mcp__dsh_host__memory_recall',
  'mcp__dsh_host__skill_read', 'mcp__dsh_host__ask_boss',
  'ws_tree', 'ws_read', 'ws_grep', 'git_readonly', 'asset_list', 'connector_read', 'memory_recall', 'skill_read', 'ask_boss',
])

export interface LocalMcpBridgeDeps {
  readonly stateDir: string
  readonly memoryDir: string
  readonly ftsIndex: MemoryFtsIndex
  readonly appender: SpineAppender
  readonly rulings: RulingManager
  readonly skills: SkillRegistry
  readonly connectors?: ConnectorGateway
  readonly media?: AsyncJobRunner
  readonly mediaStore?: MediaBlobStore
  readonly getSettings: () => Settings
  readonly getAssetsSummary?: () => AssetsSummaryResponse
  readonly getBlockedLocalPorts?: () => readonly number[]
  readonly getVaultSecrets?: () => readonly string[]
  readonly appendFeed?: (entry: { readonly id: string; readonly at: string; readonly role: 'secretary'; readonly kind: 'ruling'; readonly text: string; readonly rulingId: string; readonly meta: Record<string, unknown> }) => unknown
  readonly now?: () => Date
}

interface McpToolMeta { readonly name: string; readonly description: string; readonly inputSchema: Record<string, unknown> }
const S = { type: 'string' }, N = { type: 'number' }, B = { type: 'boolean' }
const OBJ = (properties: Record<string, unknown>, required?: readonly string[]) => ({ type: 'object', properties, ...(required?.length ? { required } : {}) })

const ALL_BRIDGE_TOOLS: Readonly<Record<string, McpToolMeta>> = {
  ws_tree: { name: 'ws_tree', description: '只读列出工作区目录树（零 Shell）', inputSchema: OBJ({ workspace: S, path: S, maxDepth: N, limit: N }) },
  ws_read: { name: 'ws_read', description: '只读分片读取工作区文本文件', inputSchema: OBJ({ workspace: S, path: S, offset: N, limit: N }, ['path']) },
  ws_grep: { name: 'ws_grep', description: '只读检索工作区文本（零 Shell）', inputSchema: OBJ({ workspace: S, pattern: S, path: S, limit: N }, ['pattern']) },
  git_readonly: { name: 'git_readonly', description: '只读 Git 查询 (status/log/diff/show/branch/rev-parse)', inputSchema: OBJ({ workspace: S, subcommand: S, args: { type: 'array', items: S } }, ['subcommand']) },
  asset_list: { name: 'asset_list', description: '只读查看可用模型/连接器/MCP/网页账号/工作区摘要（零明文）', inputSchema: OBJ({}) },
  connector_read: { name: 'connector_read', description: '只读请求外部连接器 HTTP GET/HEAD', inputSchema: OBJ({ connectorId: S, path: S, method: S }, ['connectorId', 'path']) },
  memory_recall: { name: 'memory_recall', description: '检索持久化记忆（工位严格限定工作区密级，禁止读取私密层）', inputSchema: OBJ({ query: S }, ['query']) },
  skill_read: { name: 'skill_read', description: '按名称只读拉取中央/本机已启用技能全文', inputSchema: OBJ({ name: S }, ['name']) },
  ask_boss: { name: 'ask_boss', description: '向老板发起带选项的结构化决策卡（≤3 项）', inputSchema: OBJ({ question: S, options: { type: 'array', items: OBJ({ id: S, label: S, consequence: S, recommended: B }, ['id', 'label', 'consequence']) } }, ['question', 'options']) },
  generate_media: { name: 'generate_media', description: '生成图像/视频/音频并落盘到 media-blobs 素材库，返回 @media:<id> 引用与只读路径', inputSchema: OBJ({ kind: S, prompt: S, providerId: S, model: S, protocol: S, wait: B }, ['prompt']) },
  ego_browser: { name: 'ego_browser', description: '受控隔离浏览器执行（open/snapshot/screenshot/act/finish）', inputSchema: OBJ({ operation: S, action: S, url: S, target: S, value: S, path: S, account: S, slug: S }) },
}

const PLANNER_TOOL_NAMES = ['ws_tree', 'ws_read', 'ws_grep', 'git_readonly', 'asset_list', 'connector_read', 'memory_recall', 'skill_read', 'ask_boss'] as const
const WORKER_BASE_TOOL_NAMES = ['ask_boss', 'asset_list', 'memory_recall', 'skill_read', 'generate_media'] as const

function allowedToolNamesForLease(lease: GatewayLeaseInfo): string[] {
  if (lease.scope.role === 'planner') return [...PLANNER_TOOL_NAMES]
  if (lease.scope.readOnlyOnly) return ['ask_boss', 'asset_list', 'memory_recall', 'skill_read']
  return lease.scope.capabilities?.includes('ego') ? [...WORKER_BASE_TOOL_NAMES, 'ego_browser'] : [...WORKER_BASE_TOOL_NAMES]
}

async function readJsonReq(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  let bytes = 0
  for await (const chunk of req) {
    const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    bytes += b.length
    if (bytes > 1024 * 1024) throw new Error('MCP request body exceeds 1MB')
    chunks.push(b)
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  return raw ? JSON.parse(raw) as Record<string, unknown> : {}
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent || res.writableEnded) return
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(body))
}

async function callEgoBridgeTool(args: Record<string, unknown>, lease: GatewayLeaseInfo, deps: LocalMcpBridgeDeps): Promise<string> {
  const op = String(args.operation ?? args.action ?? '').trim()
  const toolName = `ego_${op}`
  const runner = new EgoBrowserRunner({ workDir: lease.scope.workDir ?? deps.stateDir, blockedLocalPorts: deps.getBlockedLocalPorts?.() ?? [], getVaultSecrets: deps.getVaultSecrets })
  const tools = buildEgoBrowserWorkerTools({
    taskId: lease.scope.threadId ?? lease.scope.taskId ?? 'mcp-worker', taskTitle: lease.scope.threadId ?? 'external-worker',
    ...(lease.scope.workspaceId ? { workspaceId: lease.scope.workspaceId } : {}), workDir: lease.scope.workDir ?? deps.stateDir,
    mode: lease.scope.readOnlyOnly ? 'readonly' : 'coding', runner, rulings: deps.rulings, stateDir: deps.stateDir, appender: deps.appender, now: deps.now, getVaultSecrets: deps.getVaultSecrets,
  })
  const hit = tools.find(t => t.name === toolName)
  if (!hit) return JSON.stringify({ ok: false, error: `不支持的 ego_browser 动作: ${op}` })
  const res = await hit.execute('mcp-ego', args as never, undefined, undefined, undefined as never)
  return res.content.map(c => (c.type === 'text' ? c.text : '')).join('\n')
}

export function createLocalMcpGatewayHandler(deps: LocalMcpBridgeDeps): GatewaySubHandler {
  const readonlyDeps: PlannerReadonlyDeps = {
    stateDir: deps.stateDir, connectors: deps.connectors, getWorkspaces: () => deps.getSettings().workspaces,
    getAssetsSummary: deps.getAssetsSummary, getVaultSecrets: deps.getVaultSecrets,
  }
  const scrub = (s: string) => scrubSecretsFromText(String(redactValue(s).value), deps.getVaultSecrets?.() ?? deps.connectors?.vault.allValues() ?? [])

  return async (req, res, lease) => {
    if ((req.method ?? 'POST').toUpperCase() !== 'POST') { sendJson(res, 405, { error: 'Method Not Allowed' }); return }
    let rpc: Record<string, unknown>
    try { rpc = await readJsonReq(req) } catch (err) {
      sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: err instanceof Error ? err.message : 'Invalid JSON' } }); return
    }
    const id = rpc.id ?? null, method = typeof rpc.method === 'string' ? rpc.method : '', params = (rpc.params && typeof rpc.params === 'object' ? rpc.params : {}) as Record<string, unknown>
    if (method === 'notifications/initialized' && rpc.id === undefined) { res.writeHead(202); res.end(); return }
    if (method === 'initialize') { sendJson(res, 200, { jsonrpc: '2.0', id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'dsh-host-mcp', version: '1.0.0' } } }); return }
    if (method === 'ping' || method === 'notifications/initialized') { sendJson(res, 200, { jsonrpc: '2.0', id, result: {} }); return }
    const allowed = allowedToolNamesForLease(lease)
    if (method === 'tools/list') { sendJson(res, 200, { jsonrpc: '2.0', id, result: { tools: allowed.map(n => ALL_BRIDGE_TOOLS[n]!) } }); return }
    if (method !== 'tools/call') { sendJson(res, 200, { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } }); return }

    const rawName = typeof params.name === 'string' ? params.name.trim() : ''
    const name = rawName.startsWith('mcp__dsh_host__') ? rawName.slice(15) : rawName
    const args = (params.arguments && typeof params.arguments === 'object' ? params.arguments : {}) as Record<string, unknown>
    const t0 = Date.now(), role = lease.scope.role === 'planner' ? 'planner' : 'worker'
    let ok = true, text = '', errMsg: string | undefined
    try {
      if (!allowed.includes(name)) {
        ok = false; errMsg = `工具 ${rawName} 不在 ${role} MCP 允许集内（禁止越权或递归派蜂群）`; text = JSON.stringify({ ok: false, error: errMsg })
      } else if (name === 'skill_read') {
        const resSkill = deps.skills.readSkillContent(String(args.name ?? ''), lease.scope.workDir)
        ok = resSkill.ok; if (!ok) errMsg = resSkill.error
        text = JSON.stringify(resSkill)
      } else if (name === 'memory_recall') {
        const caller = role === 'planner'
          ? { role: 'secretary' as const, maxClearance: 'private' as const }
          : { role: 'worker' as const, maxClearance: 'workspace' as const, ...(lease.scope.workspaceId ? { workspaceId: lease.scope.workspaceId } : {}) }
        const mem = await assembleMemoryPrompt({ dir: deps.memoryDir, caller, query: String(args.query ?? ''), ftsIndex: deps.ftsIndex, now: deps.now?.() })
        text = mem.text || '未检索到相关记忆'
      } else if (name === 'ask_boss') {
        const optsList = Array.isArray(args.options) ? args.options.slice(0, 3) : []
        const r = deps.rulings.enqueueQuestion({ question: String(args.question ?? '请确认下一步'), options: optsList as never })
        deps.appendFeed?.({ id: `ask-${r.id}`, at: r.createdAt, role: 'secretary', kind: 'ruling', text: r.question, rulingId: r.id, meta: { options: r.options } })
        text = JSON.stringify({ rulingId: r.id, status: r.status })
      } else if (name === 'generate_media') {
        if (!deps.media) {
          ok = false; errMsg = 'unmeasured: 媒体生成器尚未挂载'; text = JSON.stringify({ ok: false, status: 'unmeasured', message: '媒体生成器尚未挂载' })
        } else {
          const kind = args.kind === 'video' || args.kind === 'audio' ? args.kind : 'image'
          const res = await deps.media.submit({
            kind, prompt: String(args.prompt ?? ''),
            ...(typeof args.providerId === 'string' && args.providerId.trim() ? { providerId: args.providerId.trim() } : {}),
            ...(typeof args.model === 'string' && args.model.trim() ? { model: args.model.trim() } : {}),
            ...(typeof args.protocol === 'string' && args.protocol.trim() ? { protocol: args.protocol.trim() as never } : {}),
            ...(lease.scope.threadId ? { threadId: lease.scope.threadId } : {}),
            ...(lease.scope.taskId ? { taskId: lease.scope.taskId } : {}),
            ...(lease.scope.workspaceId ? { workspaceId: lease.scope.workspaceId } : {}),
            ...(lease.scope.headless ? { headless: true } : {}),
            wait: args.wait !== false,
          })
          ok = res.ok; if (!ok) errMsg = res.error ?? res.status
          text = formatMediaOutcomeText(res, deps.mediaStore)
        }
      } else if (name === 'ego_browser') {
        text = await callEgoBridgeTool(args, lease, deps)
      } else {
        const r = await executePlannerReadonlyTool(name, args, readonlyDeps)
        ok = r.ok; text = r.text; if (!ok) errMsg = r.text.slice(0, 160)
      }
    } catch (err) {
      ok = false; errMsg = err instanceof Error ? err.message : String(err); text = JSON.stringify({ ok: false, error: errMsg })
    } finally {
      const stream: StreamId = lease.scope.threadId ? `thread:${lease.scope.threadId}` : lease.scope.taskId ? `ticket:${lease.scope.taskId}` : 'mcp:bridge'
      deps.appender.append({
        id: `mcp:${randomUUID().slice(0, 12)}`, at: (deps.now?.() ?? new Date()).toISOString(), stream, type: 'mcp.called',
        source: { kind: 'system', ref: 'local-mcp-bridge' }, evidence: [], taint: 'untrusted',
        payload: {
          toolName: `mcp__dsh_host__${name || rawName}`, server: 'dsh_host', role, ok, durationMs: Math.max(0, Date.now() - t0),
          ...(lease.scope.taskId ? { taskId: lease.scope.taskId } : {}), ...(lease.scope.threadId ? { threadId: lease.scope.threadId } : {}),
          ...(lease.scope.workspaceId ? { workspaceId: lease.scope.workspaceId } : {}), ...(errMsg ? { error: scrub(errMsg).slice(0, 180) } : {}),
        },
      })
    }
    sendJson(res, 200, { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: scrub(text) }], ...(ok ? {} : { isError: true }) } })
  }
}

export async function prepareExternalThreadContext(opts: {
  readonly memoryDir?: string; readonly skills?: SkillRegistry; readonly workDir: string
  readonly workspaceId?: string; readonly promptHint: string; readonly capPrompt?: string; readonly leaseHint?: string
}): Promise<string> {
  const memPreface = opts.memoryDir
    ? await buildExternalMemoryPreface({ memoryDir: opts.memoryDir, workspaceId: opts.workspaceId, maxChars: 800 })
    : ''
  const skillIdx = opts.skills ? opts.skills.buildSkillIndexPrompt(opts.workDir, opts.promptHint, 3) : ''
  return [opts.capPrompt, opts.leaseHint, memPreface, skillIdx].filter(Boolean).join('\n\n')
}

export function buildHostAcpMcpEntry(origin: string, token: string): Record<string, unknown> {
  return { type: 'http', name: 'dsh_host', url: `${origin}/mcp`, headers: [{ name: 'Authorization', value: `Bearer ${token}` }] }
}

export function buildCodexHostMcpArgs(origin: string): string[] {
  return ['-c', `mcp_servers.dsh_host.url="${origin}/mcp"`, '-c', 'mcp_servers.dsh_host.bearer_token_env_var="DSH_CONNECTOR_TOKEN"']
}

export function writeClaudeHostMcpConfig(dir: string, origin: string, token: string): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const filePath = join(dir, 'mcp-host.json')
  writeFileSync(filePath, JSON.stringify({ mcpServers: { dsh_host: { type: 'http', url: `${origin}/mcp`, headers: { Authorization: `Bearer ${token}` } } } }), { mode: 0o600 })
  return filePath
}
