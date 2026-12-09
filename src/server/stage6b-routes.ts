/** Stage 6B 后端控制面路由：思考期 Steer、结构化 Diff、批量批注、Git 交付操作、任务重试与治理徽标计数。 */
import { existsSync } from 'node:fs'
import { listMemoryPages, type LedgerPage } from '../memory/index.ts'
import type { ModuleManager } from '../modules/loader.ts'
import { WorkerHarnessIdSchema } from '../policy.ts'
import { clusterProblemEvents, readM0Events } from '../rsi/index.ts'
import type { WorkerHarnessId } from '../runtime/cli-adapters/types.ts'
import {
  checkMergePreflight, collectStructuredTaskDiff, createPullRequestForTask,
  revertWorktreeFile, rollbackToCheckpoint, type StructuredDiffFile, type StructuredTaskDiff,
} from '../runtime/git-delivery-ops.ts'
import type { SecretaryHost } from '../runtime/secretary-host.ts'
import type { TaskRecord } from '../runtime/worker-guard.ts'
import type { ExtraRouteHandler } from './http-server.ts'

export interface Stage6bRoutesDeps {
  readonly modules?: ModuleManager
  readonly ghCommand?: string
}

const httpErr = (statusCode: number, msg: string) => Object.assign(new Error(msg), { statusCode })
const isTaskActive = (rec: TaskRecord): boolean =>
  rec.status === 'running' || rec.status === 'queued' || rec.status === 'waiting_approval' || rec.status === 'waiting_quota'

function assertTaskIdle(host: SecretaryHost, rec: TaskRecord, action: string): void {
  if (isTaskActive(rec) || host.tasks.isTaskBusy(rec.id)) {
    throw httpErr(409, `任务仍在运行或处理中，请等待完成后再${action}`)
  }
}

function safeDecode(raw: string): string {
  try { return decodeURIComponent(raw) } catch { throw httpErr(400, 'URL 参数编码非法') }
}

function requireTask(host: SecretaryHost, rawId: string): TaskRecord {
  const id = safeDecode(rawId)
  const rec = host.tasks.get(id)
  if (!rec) throw httpErr(404, `未找到任务: ${id}`)
  return rec
}

function requireWorkspace(host: SecretaryHost, rec: TaskRecord) {
  const ws = host.getSettings().workspaces.find(w => w.id === rec.workspaceId)
  if (!ws) throw httpErr(400, '找不到该任务对应的工作区配置')
  return ws
}

function sendCaught(sendJson: (status: number, body: unknown) => void, err: unknown): void {
  if (err instanceof SyntaxError) { sendJson(400, { error: `JSON 请求体格式非法：${err.message}` }); return }
  const rec = err && typeof err === 'object' ? (err as { statusCode?: unknown; blockers?: unknown }) : undefined
  const status = typeof rec?.statusCode === 'number' && rec.statusCode >= 400 && rec.statusCode < 600 ? rec.statusCode : 500
  const message = err instanceof Error ? err.message : String(err)
  const blockers = Array.isArray(rec?.blockers) ? rec.blockers.map(String) : undefined
  sendJson(status, { error: message, ...(blockers ? { blockers } : {}) })
}

function buildFallbackDiff(rec: TaskRecord, baseBranch: string | null): StructuredTaskDiff & { readonly taskId: string } {
  const files: StructuredDiffFile[] = (rec.delivery?.patches ?? []).map(p => {
    const lines = p.patch.split(/\r?\n/)
    const additions = lines.filter(l => l.startsWith('+') && !l.startsWith('+++')).length
    const deletions = lines.filter(l => l.startsWith('-') && !l.startsWith('---')).length
    const status = /^--- \/dev\/null$/m.test(p.patch) || /^new file mode/m.test(p.patch) ? 'A'
      : /^\+\+\+ \/dev\/null$/m.test(p.patch) || /^deleted file mode/m.test(p.patch) ? 'D'
      : /^rename from /m.test(p.patch) ? 'R' : 'M'
    return {
      path: p.path, status, additions, deletions, patch: p.patch,
      truncated: p.patch.includes('…(单文件 Diff 超过 64KB 已截断)'),
    }
  })
  return {
    taskId: rec.id, forkPoint: null, baseBranch,
    totalAdditions: files.reduce((n, f) => n + f.additions, 0),
    totalDeletions: files.reduce((n, f) => n + f.deletions, 0),
    files,
  }
}

async function computeGovernanceBadges(host: SecretaryHost, modules?: ModuleManager): Promise<{ readonly m6AttentionCount: number; readonly rsiProposalCount: number }> {
  let m6AttentionCount = 0
  try {
    const pages = await listMemoryPages(host.memoryDir, ['m6'])
    for (const p of pages) {
      if (p.page.layer !== 'm6') continue
      m6AttentionCount += (p.page as LedgerPage).items.filter(i => i.status === 'pending' || i.status === 'asked').length
    }
  } catch { m6AttentionCount = 0 }

  let rsiProposalCount = 0
  try {
    const events = await readM0Events({ db: host.store.db, memoryDir: host.memoryDir })
    const clusters = clusterProblemEvents(events, { mode: 'e2e', minSeen: 2, minDistinctDays: 1 })
    rsiProposalCount += clusters.filter(c => c.refs.length >= 2).length
    if (modules) {
      const wouldBlocks = new Map<string, number>()
      for (const ev of events) {
        if (ev.type !== 'module.invoked') continue
        const pay = (ev.payload ?? {}) as Record<string, unknown>
        const mid = typeof pay['moduleId'] === 'string' ? pay['moduleId'] : ''
        if (mid && pay['wouldBlock'] === true) wouldBlocks.set(mid, (wouldBlocks.get(mid) ?? 0) + 1)
      }
      for (const [mid, cnt] of wouldBlocks) {
        const loaded = modules.get(mid)
        if (loaded && (loaded.stage === 'observe' || loaded.stage === 'shadow') && cnt >= 2) rsiProposalCount += 1
      }
    }
  } catch { rsiProposalCount = 0 }

  return { m6AttentionCount, rsiProposalCount }
}

function parseBatchCommentsBody(body: Record<string, unknown>) {
  const rawList = body.comments !== undefined ? body.comments : [body]
  if (!Array.isArray(rawList)) throw httpErr(400, 'comments 必须是数组')
  return rawList.map(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw httpErr(400, '每条批注必须是对象')
    const r = item as Record<string, unknown>
    return {
      path: typeof r.path === 'string' ? r.path : '',
      line: typeof r.line === 'number' ? r.line : NaN,
      ...(r.side !== undefined ? { side: r.side as 'old' | 'new' } : {}),
      comment: typeof r.comment === 'string' ? r.comment : '',
    }
  })
}

export function createStage6bRoutes(host: SecretaryHost, deps?: Stage6bRoutesDeps): ExtraRouteHandler {
  return async (req, _res, url, readJson, sendJson) => {
    const method = (req.method ?? 'GET').toUpperCase()
    const path = url.pathname

    try {
      if (method === 'POST' && path === '/api/chat/steer') {
        const body = await readJson<{ text?: unknown; mode?: unknown }>()
        const text = typeof body.text === 'string' ? body.text : ''
        const mode = (body.mode === undefined ? 'steer' : body.mode) as 'steer' | 'followUp'
        sendJson(202, await host.steerChat(text, mode))
        return true
      }

      if (method === 'GET' && path === '/api/governance/badges') {
        sendJson(200, await computeGovernanceBadges(host, deps?.modules))
        return true
      }

      const diffMatch = /^\/api\/tasks\/([^/]+)\/diff$/.exec(path)
      if (method === 'GET' && diffMatch) {
        const rec = requireTask(host, diffMatch[1]!)
        const ws = rec.workspaceId ? host.getSettings().workspaces.find(w => w.id === rec.workspaceId) : undefined
        if (rec.editMode === 'worktree' && !rec.worktreeMergedAt && !rec.worktreeCleanedAt && rec.workDir && existsSync(rec.workDir)) {
          const diff = await collectStructuredTaskDiff(rec.workDir, ws?.baseBranch)
          if (diff.forkPoint !== null || diff.files.length > 0 || !rec.delivery?.patches?.length) {
            sendJson(200, { taskId: rec.id, ...diff })
            return true
          }
        }
        sendJson(200, buildFallbackDiff(rec, ws?.baseBranch ?? null))
        return true
      }

      const commentsMatch = /^\/api\/tasks\/([^/]+)\/comments$/.exec(path)
      if (method === 'POST' && commentsMatch) {
        const rec = requireTask(host, commentsMatch[1]!)
        assertTaskIdle(host, rec, '提交批注返工')
        const body = await readJson<Record<string, unknown>>()
        assertTaskIdle(host, requireTask(host, commentsMatch[1]!), '提交批注返工')
        sendJson(202, await host.tasks.batchCommentAndRework(rec.id, parseBatchCommentsBody(body)))
        return true
      }

      const resolveCommentMatch = /^\/api\/tasks\/([^/]+)\/comments\/([^/]+)$/.exec(path)
      if (method === 'PATCH' && resolveCommentMatch) {
        const id = safeDecode(resolveCommentMatch[1]!)
        const commentId = safeDecode(resolveCommentMatch[2]!)
        const body = await readJson<{ resolved?: unknown }>()
        if (typeof body.resolved !== 'boolean') throw httpErr(400, 'resolved 必须为布尔值')
        sendJson(200, host.tasks.resolveComment(id, commentId, body.resolved))
        return true
      }

      const revertMatch = /^\/api\/tasks\/([^/]+)\/revert-file$/.exec(path)
      if (method === 'POST' && revertMatch) {
        const rec = requireTask(host, revertMatch[1]!)
        assertTaskIdle(host, rec, '回滚文件')
        const body = await readJson<{ path?: unknown }>()
        if (typeof body.path !== 'string' || !body.path.trim()) throw httpErr(400, '文件路径 path 不能为空')
        assertTaskIdle(host, requireTask(host, revertMatch[1]!), '回滚文件')
        const ws = rec.workspaceId ? host.getSettings().workspaces.find(w => w.id === rec.workspaceId) : undefined
        sendJson(200, await revertWorktreeFile(rec, body.path, ws?.baseBranch))
        return true
      }

      const mergeCheckMatch = /^\/api\/tasks\/([^/]+)\/merge-check$/.exec(path)
      if (method === 'GET' && mergeCheckMatch) {
        const rec = requireTask(host, mergeCheckMatch[1]!)
        sendJson(200, await checkMergePreflight(rec, requireWorkspace(host, rec)))
        return true
      }

      const rebaseMatch = /^\/api\/tasks\/([^/]+)\/rebase-resolve$/.exec(path)
      if (method === 'POST' && rebaseMatch) {
        const rec = requireTask(host, rebaseMatch[1]!)
        assertTaskIdle(host, rec, '变基解决冲突')
        sendJson(202, await host.tasks.rebaseResolveConflicts(rec.id))
        return true
      }

      const prMatch = /^\/api\/tasks\/([^/]+)\/pr$/.exec(path)
      if (method === 'POST' && prMatch) {
        const rec = requireTask(host, prMatch[1]!)
        assertTaskIdle(host, rec, '创建 PR')
        const ws = requireWorkspace(host, rec)
        const b = await readJson<{ title?: unknown; body?: unknown; draft?: unknown; push?: unknown }>()
        if (b.title !== undefined && typeof b.title !== 'string') throw httpErr(400, 'title 必须为字符串')
        if (b.body !== undefined && typeof b.body !== 'string') throw httpErr(400, 'body 必须为字符串')
        if (b.draft !== undefined && typeof b.draft !== 'boolean') throw httpErr(400, 'draft 必须为布尔值')
        if (b.push !== undefined && typeof b.push !== 'boolean') throw httpErr(400, 'push 必须为布尔值')
        const outcome = await createPullRequestForTask(rec, ws, {
          ...(b.title !== undefined ? { title: b.title } : {}),
          ...(b.body !== undefined ? { body: b.body } : {}),
          ...(b.draft !== undefined ? { draft: b.draft } : {}),
          ...(b.push !== undefined ? { push: b.push } : {}),
          ...(deps?.ghCommand ? { ghCommand: deps.ghCommand } : {}),
        })
        if (outcome.prUrl && rec.prUrl !== outcome.prUrl) host.tasks.patchRecord(rec.id, { prUrl: outcome.prUrl })
        sendJson(200, outcome)
        return true
      }

      const rollbackMatch = /^\/api\/tasks\/([^/]+)\/rollback$/.exec(path)
      if (method === 'POST' && rollbackMatch) {
        const rec = requireTask(host, rollbackMatch[1]!)
        assertTaskIdle(host, rec, '回退检查点')
        const body = await readJson<{ ref?: unknown }>()
        const ref = typeof body.ref === 'string' ? body.ref.trim() : ''
        if (!ref) throw httpErr(400, '检查点引用 ref 不能为空')
        assertTaskIdle(host, requireTask(host, rollbackMatch[1]!), '回退检查点')
        sendJson(200, await rollbackToCheckpoint(rec, ref))
        return true
      }

      const retryMatch = /^\/api\/tasks\/([^/]+)\/retry$/.exec(path)
      if (method === 'POST' && retryMatch) {
        const id = safeDecode(retryMatch[1]!)
        const body = await readJson<{ harness?: unknown }>()
        let harness: WorkerHarnessId | undefined
        if (body.harness !== undefined) {
          const parsed = WorkerHarnessIdSchema.safeParse(body.harness)
          if (!parsed.success) throw httpErr(400, `非法的 harness 取值：${String(body.harness)}`)
          harness = parsed.data
        }
        sendJson(202, await host.tasks.retryTask(id, harness ? { harness } : {}))
        return true
      }

      return false
    } catch (err) {
      sendCaught(sendJson, err)
      return true
    }
  }
}
