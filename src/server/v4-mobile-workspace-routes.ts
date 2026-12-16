/** 手机端工作区文件浏览器、Git 暂存提交与双向同步快捷指令 HTTP 路由。 */
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { isReadonlySshCommand } from '../runtime/connectors/ssh-exec.ts'
import { clearThreadDiffStatCache, collectThreadDiffStat } from '../runtime/direct-threads/diff-stat.ts'
import type { DirectThreadManager, ThreadRecord } from '../runtime/direct-threads/index.ts'
import { runSandboxedPrecheck } from '../runtime/patrol-scheduler.ts'
import { isOsSandboxAvailable } from '../runtime/sandbox.ts'
import type { SecretaryHost } from '../runtime/secretary-host.ts'
import {
  commitWorkspaceGit, getWorkspaceGitStatus, listWorkspaceTree,
  readWorkspaceFile, readWorkspaceFileRaw, stageWorkspaceGitFiles, writeWorkspaceTextFile,
} from '../runtime/workspace-explorer.ts'
import type { ExtraRouteHandler } from './http-server.ts'

export interface QuickCommandItem {
  readonly id: string
  readonly label: string
  readonly kind: 'prompt' | 'command'
  readonly body: string
  readonly workspaceId?: string
  readonly autoSend?: boolean
}

const KV_QUICK_COMMANDS = 'v4-quick-commands'
const MAX_QUICK_COMMANDS = 40
const RAW_FILE_CSP = "default-src 'none'; media-src 'self'; img-src 'self'; sandbox"

const DEFAULT_QUICK_COMMANDS: readonly QuickCommandItem[] = [
  { id: 'qc-typecheck-build', label: '跑类型与构建检查', kind: 'prompt', body: '请运行类型检查与构建检查，并汇报所有报错和修复建议。', autoSend: true },
  { id: 'qc-code-review', label: '代码审查当前改动', kind: 'prompt', body: '请审查当前工作区全部未提交改动，重点排查边界条件、安全隐患与代码规范。', autoSend: true },
  { id: 'qc-summary-next', label: '整理进展与下一步', kind: 'prompt', body: '请简明总结当前任务已完成进展、遗留风险以及最优先的下一步动作。', autoSend: true },
  { id: 'qc-git-status', label: 'Git 状态与最近提交', kind: 'command', body: 'git status -sb', autoSend: true },
]

const httpErr = (statusCode: number, msg: string) => Object.assign(new Error(msg), { statusCode })
const optStr = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined)
const safeDecode = (raw: string): string => {
  try { return decodeURIComponent(raw) } catch { throw httpErr(400, 'URL 参数编码非法') }
}

function sendCaught(sendJson: (status: number, body: unknown) => void, err: unknown): void {
  if (err instanceof SyntaxError) { sendJson(400, { error: `JSON 请求体格式非法：${err.message}` }); return }
  const rec = err && typeof err === 'object' ? (err as { statusCode?: unknown }) : undefined
  const status = typeof rec?.statusCode === 'number' && rec.statusCode >= 400 && rec.statusCode < 600 ? rec.statusCode : 500
  sendJson(status, { error: err instanceof Error ? err.message : String(err) })
}

export function createV4MobileWorkspaceRoutes(host: SecretaryHost, threads: DirectThreadManager): ExtraRouteHandler {
  const resolveWorkDir = (wsId: string, threadId?: string): { readonly workDir: string; readonly thread?: ThreadRecord } => {
    if (threadId) {
      const th = threads.get(threadId)
      if (!th) throw httpErr(404, `未找到线程: ${threadId}`)
      if (th.workspaceId !== wsId) throw httpErr(403, '线程不属于当前工作区，禁止跨区读取')
      if (!th.workDir || !existsSync(th.workDir)) throw httpErr(404, '线程工作目录不存在')
      return { workDir: th.workDir, thread: th }
    }
    const ws = host.getSettings().workspaces.find(w => w.id === wsId)
    if (!ws?.repository) throw httpErr(404, `找不到工作区: ${wsId}`)
    if (!existsSync(ws.repository)) throw httpErr(404, '工作区目录不存在')
    return { workDir: ws.repository }
  }

  const loadQuickCommands = (): QuickCommandItem[] => {
    const existing = host.store.getRaw<QuickCommandItem[]>(KV_QUICK_COMMANDS)
    if (existing !== undefined) return existing
    const seeded = [...DEFAULT_QUICK_COMMANDS]
    host.store.setRaw(KV_QUICK_COMMANDS, seeded)
    return seeded
  }

  return async (req, res, url, readJson, sendJson) => {
    const method = (req.method ?? 'GET').toUpperCase()
    const path = url.pathname

    try {
      const wsMatch = /^\/api\/workspaces\/([^/]+)\/(tree|file|git-status|git-stage|git-commit)$/.exec(path)
      if (wsMatch) {
        const wsId = safeDecode(wsMatch[1]!), action = wsMatch[2]!
        if (method === 'GET' && action === 'tree') {
          const { workDir } = resolveWorkDir(wsId, optStr(url.searchParams.get('threadId')))
          sendJson(200, listWorkspaceTree(workDir, url.searchParams.get('dir') ?? ''))
          return true
        }
        if (method === 'GET' && action === 'file') {
          const { workDir } = resolveWorkDir(wsId, optStr(url.searchParams.get('threadId')))
          const filePath = url.searchParams.get('path') ?? ''
          const rawFlag = url.searchParams.get('raw')
          if (rawFlag === '1' || rawFlag === 'true') {
            const file = readWorkspaceFileRaw(workDir, filePath)
            res.writeHead(200, {
              'content-type': file.mimeType,
              'content-length': String(file.data.length),
              'cache-control': 'no-store',
              'x-content-type-options': 'nosniff',
              'content-security-policy': RAW_FILE_CSP,
            })
            res.end(file.data)
            return true
          }
          const includeBase64 = url.searchParams.get('includeBase64') === '1' || url.searchParams.get('includeBase64') === 'true'
          sendJson(200, readWorkspaceFile(workDir, filePath, { includeBase64 }))
          return true
        }
        if (method === 'PUT' && action === 'file') {
          const b = await readJson<Record<string, unknown>>()
          if (typeof b.path !== 'string' || typeof b.content !== 'string') throw httpErr(400, '缺少有效的 path 或 content')
          const threadId = optStr(b.threadId)
          const { workDir } = resolveWorkDir(wsId, threadId)
          const saved = writeWorkspaceTextFile(workDir, b.path, b.content)
          host.appender.append({
            id: `ws-save-${randomUUID().slice(0, 10)}`, stream: 'workspace:files', type: 'workspace.file_saved',
            source: { kind: 'human', ref: 'mobile' }, evidence: [{ kind: 'file', ref: saved.path }], taint: 'trusted',
            payload: { workspaceId: wsId, ...(threadId ? { threadId } : {}), path: saved.path, size: saved.size },
          })
          sendJson(200, saved)
          return true
        }
        if (method === 'GET' && action === 'git-status') {
          const { workDir } = resolveWorkDir(wsId, optStr(url.searchParams.get('threadId')))
          sendJson(200, await getWorkspaceGitStatus(workDir))
          return true
        }
        if (method === 'POST' && action === 'git-stage') {
          const b = await readJson<Record<string, unknown>>()
          const { workDir } = resolveWorkDir(wsId, optStr(b.threadId))
          if (b.paths !== undefined && (!Array.isArray(b.paths) || b.paths.some(p => typeof p !== 'string'))) {
            throw httpErr(400, 'paths 必须为字符串数组')
          }
          sendJson(200, await stageWorkspaceGitFiles(workDir, {
            action: b.action as 'stage' | 'unstage',
            paths: b.paths as string[] | undefined,
            all: b.all === true,
          }))
          return true
        }
        if (method === 'POST' && action === 'git-commit') {
          const b = await readJson<Record<string, unknown>>()
          const { workDir, thread } = resolveWorkDir(wsId, optStr(b.threadId))
          const result = await commitWorkspaceGit(workDir, {
            message: typeof b.message === 'string' ? b.message : '',
            stageAll: b.stageAll === true,
          })
          host.appender.append({
            id: `ws-git-${randomUUID().slice(0, 10)}`, stream: 'workspace:git', type: 'workspace.git_committed',
            source: { kind: 'human', ref: 'mobile' }, evidence: [{ kind: 'commit', ref: result.commitHash }], taint: 'trusted',
            payload: { workspaceId: wsId, ...(thread ? { threadId: thread.id } : {}), commitHash: result.commitHash, branch: result.branch },
          })
          if (thread) {
            clearThreadDiffStatCache()
            const diffStat = await collectThreadDiffStat(thread.workDir, thread.baseBranch) ?? { additions: 0, deletions: 0, files: 0 }
            const updated = threads.threadStore.upsertThread({ ...thread, updatedAt: new Date().toISOString() })
            host.bus.emit('thread.updated', { ...updated, diffStat })
          }
          sendJson(200, result)
          return true
        }
      }

      if (method === 'GET' && path === '/api/quick-commands') {
        sendJson(200, { items: loadQuickCommands() })
        return true
      }

      if (method === 'POST' && path === '/api/quick-commands') {
        const b = await readJson<Record<string, unknown>>()
        const label = optStr(b.label), body = optStr(b.body)
        if (!label || label.length > 60) throw httpErr(400, '快捷指令标题需为 1–60 个字符')
        if (b.kind !== 'prompt' && b.kind !== 'command') throw httpErr(400, 'kind 仅支持 prompt 或 command')
        if (!body || body.length > 4000) throw httpErr(400, '快捷指令内容需为 1–4000 个字符')
        const items = loadQuickCommands()
        const reqId = optStr(b.id)
        const idx = reqId ? items.findIndex(i => i.id === reqId) : -1
        if (idx < 0 && items.length >= MAX_QUICK_COMMANDS) throw httpErr(400, `快捷指令数量已达 ${MAX_QUICK_COMMANDS} 条上限`)
        const item: QuickCommandItem = {
          id: idx >= 0 ? items[idx]!.id : (reqId ?? `qc-${randomUUID().slice(0, 8)}`),
          label, kind: b.kind, body,
          ...(optStr(b.workspaceId) ? { workspaceId: optStr(b.workspaceId) } : {}),
          ...(typeof b.autoSend === 'boolean' ? { autoSend: b.autoSend } : {}),
        }
        const next = idx >= 0 ? items.map((x, i) => (i === idx ? item : x)) : [...items, item]
        host.store.setRaw(KV_QUICK_COMMANDS, next)
        sendJson(200, { item, items: next })
        return true
      }

      const qcDelMatch = /^\/api\/quick-commands\/([^/]+)$/.exec(path)
      if (method === 'DELETE' && qcDelMatch) {
        const id = safeDecode(qcDelMatch[1]!)
        const items = loadQuickCommands()
        const next = items.filter(i => i.id !== id)
        if (next.length === items.length) throw httpErr(404, `未找到快捷指令: ${id}`)
        host.store.setRaw(KV_QUICK_COMMANDS, next)
        sendJson(200, { ok: true, items: next })
        return true
      }

      const qcRunMatch = /^\/api\/quick-commands\/([^/]+)\/run$/.exec(path)
      if (method === 'POST' && qcRunMatch) {
        const id = safeDecode(qcRunMatch[1]!)
        const item = loadQuickCommands().find(i => i.id === id)
        if (!item) throw httpErr(404, `未找到快捷指令: ${id}`)
        if (item.kind !== 'command') throw httpErr(400, '仅 command 类型快捷指令支持直跑')
        const b = await readJson<Record<string, unknown>>()
        const threadId = optStr(b.threadId)
        const wsId = optStr(b.workspaceId) ?? (!threadId ? (item.workspaceId ?? host.getSettings().workspaces[0]?.id) : undefined)
        if (!wsId && !threadId) throw httpErr(400, '缺少可执行的工作区上下文')
        const workDir = wsId
          ? resolveWorkDir(wsId, threadId).workDir
          : (() => {
              const th = threads.get(threadId!)
              if (!th) throw httpErr(404, `未找到线程: ${threadId}`)
              if (!th.workDir || !existsSync(th.workDir)) throw httpErr(404, '线程工作目录不存在')
              return th.workDir
            })()
        if (!isReadonlySshCommand(item.body, workDir)) {
          throw httpErr(403, '快捷命令直跑仅支持只读检查命令，写操作请发往工位会话经审批执行')
        }
        const ac = new AbortController(), t0 = Date.now()
        const out = await runSandboxedPrecheck({
          command: item.body, cwd: workDir, stateDir: host.stateDir,
          signal: ac.signal, timeoutMs: 10_000, checkSandbox: isOsSandboxAvailable,
        })
        const output = [out.stdout, out.stderr].filter(Boolean).join('\n').trim()
        sendJson(200, { ok: out.exitCode === 0, exitCode: out.exitCode, output, durationMs: Date.now() - t0 })
        return true
      }

      return false
    } catch (err) {
      sendCaught(sendJson, err)
      return true
    }
  }
}
