/** 深谋（Planner）零 Shell 绝对只读工具集：ws_tree / ws_read / ws_grep / git_readonly / asset_list / connector_read。 */
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'
import { defineTool, type ToolDefinition } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import { redactValue } from '../spine/redact.ts'
import type { WorkspaceDef } from '../workspaces/types.ts'
import { buildAssetsSummary, type AssetsSummaryResponse } from './assets-summary.ts'
import type { ConnectorGateway } from './connectors/gateway.ts'
import { scrubSecretsFromText } from './connectors/vault.ts'
import { createGitReadonlyToolDefinition } from './git-readonly-tool.ts'
import { canonicalPath } from './process-control.ts'
import { isHardRedline } from './sandbox.ts'
import { listWorkspaceTree, readWorkspaceFile, resolveSafeWorkspacePath } from './workspace-explorer.ts'

export interface PlannerReadonlyDeps {
  readonly stateDir: string
  readonly getWorkspaces: () => readonly WorkspaceDef[]
  readonly connectors?: ConnectorGateway
  readonly getAssetsSummary?: () => AssetsSummaryResponse
  readonly getVaultSecrets?: () => readonly string[]
}

const SKIP_DIRS = new Set(['.git', 'node_modules', '.next', 'dist', 'lib', '.venv', '__pycache__'])
const SENSITIVE_REL_RE = /(?:^|\/)(?:\.env(?:\.[^/]+|rc)?|\.ssh|\.aws|\.dsh|\.pi|connectors\/vault\.(?:key|enc)|models\/byok-providers\.json)(?=$|\/)/i

const scrubOut = (text: string, deps: PlannerReadonlyDeps): string =>
  scrubSecretsFromText(String(redactValue(text).value), deps.getVaultSecrets?.() ?? deps.connectors?.vault.allValues() ?? [])

function resolvePlannerWorkspace(wsId: string | undefined, deps: PlannerReadonlyDeps): WorkspaceDef {
  const wss = deps.getWorkspaces()
  if (!wss.length) throw new Error('尚未配置已登记工作区')
  const clean = wsId?.trim()
  const ws = clean ? wss.find(w => w.id === clean) : (wss.length === 1 ? wss[0] : undefined)
  if (!ws) throw new Error(clean ? `未找到已登记工作区: ${clean}` : `存在多个工作区（${wss.map(w => w.id).join(', ')}），请显式指定 workspace`)
  if (!existsSync(ws.repository)) throw new Error(`工作区目录不存在: ${ws.repository}`)
  const realWs = canonicalPath(ws.repository), realState = canonicalPath(deps.stateDir)
  const rel = relative(realState, realWs)
  if (rel === '' || (!rel.startsWith('..') && !rel.startsWith(sep))) throw new Error('拒绝直接读取宿主状态目录')
  return ws
}

function assertSafeRelForRead(workDir: string, relPath: string, allowRoot: boolean): string {
  const res = resolveSafeWorkspacePath(workDir, relPath, { allowRoot })
  if (res.relPath && (SENSITIVE_REL_RE.test(res.relPath) || isHardRedline('read', { path: res.relPath }, workDir))) {
    throw new Error(`敏感路径被硬红线拦截: ${res.relPath}`)
  }
  return res.candidate
}

function walkTree(workDir: string, relDir: string, maxDepth: number, limit: number): { entries: string[]; truncated: boolean } {
  const out: string[] = []
  let truncated = false
  const visit = (curRel: string, depth: number) => {
    if (truncated || depth > maxDepth) return
    const { entries } = listWorkspaceTree(workDir, curRel)
    for (const ent of entries) {
      if (SKIP_DIRS.has(ent.name) || SENSITIVE_REL_RE.test(ent.path) || isHardRedline('read', { path: ent.path }, workDir)) continue
      if (out.length >= limit) { truncated = true; return }
      out.push(ent.kind === 'dir' ? `${ent.path}/` : ent.path)
      if (ent.kind === 'dir' && depth < maxDepth) visit(ent.path, depth + 1)
    }
  }
  visit(relDir, 1)
  return { entries: out, truncated }
}

function grepWorkspace(workDir: string, startAbs: string, pattern: string, limit: number): { matches: string[]; truncated: boolean } {
  const realRoot = realpathSync(workDir), needle = pattern.trim()
  if (!needle) throw new Error('pattern 不能为空')
  const matches: string[] = []
  let truncated = false, bytesOut = 0
  const walk = (abs: string) => {
    if (truncated) return
    let st
    try { st = statSync(abs) } catch { return }
    if (st.isFile()) {
      const rel = relative(realRoot, abs).replace(/\\/g, '/')
      if (!rel || st.size > 512 * 1024 || SENSITIVE_REL_RE.test(rel) || isHardRedline('read', { path: rel }, workDir)) return
      let raw: Buffer
      try { raw = readFileSync(abs) } catch { return }
      if (raw.subarray(0, 4096).includes(0)) return
      const lines = raw.toString('utf8').split(/\r?\n/)
      for (let i = 0; i < lines.length; i++) {
        if (!lines[i]!.toLowerCase().includes(needle.toLowerCase())) continue
        const row = `${rel}:${i + 1}:${lines[i]!.slice(0, 180)}`
        if (matches.length >= limit || bytesOut + row.length > 12_288) { truncated = true; return }
        matches.push(row); bytesOut += row.length
      }
      return
    }
    if (!st.isDirectory()) return
    for (const ent of readdirSync(abs, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (SKIP_DIRS.has(ent.name)) continue
      const childAbs = join(abs, ent.name)
      try {
        if (lstatSync(childAbs).isSymbolicLink()) continue
        walk(realpathSync(childAbs))
      } catch { /* skip broken link */ }
      if (truncated) break
    }
  }
  walk(realpathSync(startAbs))
  return { matches, truncated }
}

export async function executePlannerReadonlyTool(
  name: string,
  args: Record<string, unknown>,
  deps: PlannerReadonlyDeps,
): Promise<{ readonly ok: boolean; readonly text: string }> {
  const s = (v: unknown) => (typeof v === 'string' ? v : undefined)
  const n = (v: unknown, fb: number, max: number) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(1, Math.trunc(v))) : fb)
  try {
    if (name === 'ws_tree') {
      const ws = resolvePlannerWorkspace(s(args.workspace), deps), relDir = s(args.path)?.trim() ?? ''
      assertSafeRelForRead(ws.repository, relDir, true)
      const res = walkTree(ws.repository, relDir, n(args.maxDepth, 2, 4), n(args.limit, 120, 300))
      return { ok: true, text: scrubOut(JSON.stringify({ workspace: ws.id, ...res }), deps) }
    }
    if (name === 'ws_read') {
      const ws = resolvePlannerWorkspace(s(args.workspace), deps), relPath = s(args.path)?.trim() ?? ''
      assertSafeRelForRead(ws.repository, relPath, false)
      const file = readWorkspaceFile(ws.repository, relPath)
      if (file.kind !== 'text') return { ok: true, text: JSON.stringify({ path: file.path, kind: file.kind, size: file.size, note: '非文本文件，仅返回元信息' }) }
      const allLines = (file.content ?? '').split(/\r?\n/), offset = n(args.offset, 1, Math.max(1, allLines.length)), limit = n(args.limit, 200, 400)
      const slice = allLines.slice(offset - 1, offset - 1 + limit)
      const body = slice.map((l, i) => `${offset + i}|${l}`).join('\n')
      return { ok: true, text: scrubOut(`${file.path} (lines ${offset}-${offset + slice.length - 1}/${allLines.length})\n${body}`.slice(0, 16_000), deps) }
    }
    if (name === 'ws_grep') {
      const ws = resolvePlannerWorkspace(s(args.workspace), deps), relDir = s(args.path)?.trim() ?? ''
      const abs = assertSafeRelForRead(ws.repository, relDir, true)
      const res = grepWorkspace(ws.repository, abs, s(args.pattern) ?? '', n(args.limit, 50, 100))
      return { ok: true, text: scrubOut(JSON.stringify({ workspace: ws.id, ...res }), deps) }
    }
    if (name === 'git_readonly') {
      const ws = resolvePlannerWorkspace(s(args.workspace), deps)
      const tool = createGitReadonlyToolDefinition(ws.repository)
      const out = await tool.execute('planner-git', { subcommand: s(args.subcommand) as never, ...(Array.isArray(args.args) ? { args: args.args.map(String) } : {}) }, undefined, undefined, undefined as never)
      const txt = out.content.map(c => (c.type === 'text' ? c.text : '')).join('\n')
      return { ok: (out.details as { ok?: boolean } | undefined)?.ok !== false, text: scrubOut(txt, deps) }
    }
    if (name === 'asset_list') {
      const sum = deps.getAssetsSummary?.() ?? buildAssetsSummary({ stateDir: deps.stateDir, connectors: deps.connectors, workspaces: deps.getWorkspaces() })
      return { ok: true, text: scrubOut(JSON.stringify(sum), deps) }
    }
    if (name === 'connector_read') {
      if (!deps.connectors) return { ok: false, text: JSON.stringify({ ok: false, error: '连接器网关未就绪' }) }
      const method = s(args.method) === 'HEAD' ? 'HEAD' : 'GET'
      const res = await deps.connectors.call({ connectorId: s(args.connectorId) ?? '', method, path: s(args.path) ?? '/' }, { readOnlyOnly: true })
      return { ok: res.ok, text: scrubOut(`status=${res.status ?? 'err'} ok=${res.ok}\n${res.wrapped}`, deps) }
    }
    return { ok: false, text: JSON.stringify({ ok: false, error: `未知只读工具: ${name}` }) }
  } catch (err) {
    return { ok: false, text: scrubOut(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }), deps) }
  }
}

export function buildPiPlannerReadonlyTools(deps: PlannerReadonlyDeps): ToolDefinition[] {
  const wrap = (name: string, label: string, description: string, parameters: ReturnType<typeof Type.Object>) => defineTool({
    name, label, description, parameters, annotations: { readOnlyHint: true },
    execute: async (_id, params) => {
      const res = await executePlannerReadonlyTool(name, params as Record<string, unknown>, deps)
      return { content: [{ type: 'text' as const, text: res.text }], details: { ok: res.ok } }
    },
  }) as unknown as ToolDefinition
  return [
    wrap('ws_tree', 'Workspace Tree', '只读列出已登记工作区目录树（零 Shell，硬拒 .env/密钥/宿主状态目录）。', Type.Object({ workspace: Type.Optional(Type.String()), path: Type.Optional(Type.String()), maxDepth: Type.Optional(Type.Number()), limit: Type.Optional(Type.Number()) })),
    wrap('ws_read', 'Workspace Read', '只读分片读取工作区文本文件（按行号 offset/limit 读取，自动脱敏）。', Type.Object({ workspace: Type.Optional(Type.String()), path: Type.String(), offset: Type.Optional(Type.Number()), limit: Type.Optional(Type.Number()) })),
    wrap('ws_grep', 'Workspace Grep', '只读递归文本检索工作区（纯 Node 检索零 Shell，上限 100 条/12KB）。', Type.Object({ workspace: Type.Optional(Type.String()), pattern: Type.String(), path: Type.Optional(Type.String()), limit: Type.Optional(Type.Number()) })),
    wrap('git_readonly', 'Git Read-Only', '只读 Git 查询（仅 status/log/diff/show/branch/rev-parse，严禁写操作）。', Type.Object({ workspace: Type.Optional(Type.String()), subcommand: Type.Union([Type.Literal('status'), Type.Literal('log'), Type.Literal('diff'), Type.Literal('show'), Type.Literal('branch'), Type.Literal('rev-parse')]), args: Type.Optional(Type.Array(Type.String())) })),
    wrap('asset_list', 'Asset List', '只读查看全部可用模型、连接器、MCP、网页账号、工作区与素材库摘要（零明文）。', Type.Object({})),
    wrap('connector_read', 'Connector Read', '只读查询外部连接器 HTTP API（严格限定 GET/HEAD，响应已包裹不可信隔离标签）。', Type.Object({ connectorId: Type.String(), path: Type.String(), method: Type.Optional(Type.Union([Type.Literal('GET'), Type.Literal('HEAD')])) })),
  ]
}
