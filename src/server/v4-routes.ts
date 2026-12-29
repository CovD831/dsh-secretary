/** v4 控制面路由：Direct Threads CRUD/流/队列/交接/Diff合并、本机历史会话导入、@文件模糊检索、图片附件与安全外部应用打开。 */
import type { IncomingMessage } from 'node:http'
import { existsSync } from 'node:fs'
import { CapabilityIdSchema, WorkerHarnessIdSchema, type CapabilityId } from '../policy.ts'
import type { DirectThreadManager, ThreadDeliveryMode, ThreadEditMode, ThreadRecord } from '../runtime/direct-threads/index.ts'
import { attachThreadDiffStats } from '../runtime/direct-threads/diff-stat.ts'
import { checkMergePreflight, collectStructuredTaskDiff, createPullRequestForTask, revertWorktreeFile } from '../runtime/git-delivery-ops.ts'
import type { SecretaryHost } from '../runtime/secretary-host.ts'
import type { TaskRecord } from '../runtime/worker-guard.ts'
import { cleanupWorktreeTask, mergeWorktreeTask } from '../runtime/worktree-delivery.ts'
import { openInExternalApp, searchWorkspaceFiles, type AttachmentStore, type ExternalAppTarget } from '../runtime/workspace-files.ts'
import type { ExtraRouteHandler } from './http-server.ts'
import { formatHttpError } from './workspace-helper.ts'

const MAX_ATTACHMENT_BODY_BYTES = 12 * 1024 * 1024
const httpErr = (statusCode: number, msg: string) => Object.assign(new Error(msg), { statusCode })
const parseLimit = (raw: string | null, fb: number) => { const n = Number(raw); return Number.isFinite(n) && n > 0 ? Math.trunc(n) : fb }
const optStr = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined)
const optStrArr = (v: unknown): string[] | undefined =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.trim().length > 0) : undefined

function safeDecode(raw: string): string {
  try { return decodeURIComponent(raw) } catch { throw httpErr(400, 'URL 参数编码非法') }
}

function sendCaught(sendJson: (status: number, body: unknown) => void, err: unknown): void {
  const { status, message } = formatHttpError(err)
  const blockers = err && typeof err === 'object' && Array.isArray((err as { blockers?: unknown }).blockers)
    ? ((err as { blockers: unknown[] }).blockers).map(String) : undefined
  sendJson(status, { error: message, ...(blockers ? { blockers } : {}) })
}

async function readLargeJson<T>(req: IncomingMessage): Promise<T> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buf.length
    if (size > MAX_ATTACHMENT_BODY_BYTES) throw httpErr(413, '附件请求体超出 12MB 限制')
    chunks.push(buf)
  }
  const text = Buffer.concat(chunks).toString('utf8').trim()
  return (text ? JSON.parse(text) : {}) as T
}

function threadAsTask(th: ThreadRecord): TaskRecord {
  return {
    id: th.id, title: th.title, mode: 'coding', status: th.status === 'running' ? 'running' : 'completed',
    harness: th.harness, workspaceId: th.workspaceId, workDir: th.workDir, editMode: th.editMode,
    branch: th.branch, prompt: '', createdAt: th.createdAt, worktreeMergedAt: th.worktreeMergedAt, worktreeCleanedAt: th.worktreeCleanedAt,
  }
}

export function createV4Routes(host: SecretaryHost, threads: DirectThreadManager, attachments: AttachmentStore): ExtraRouteHandler {
  const requireThread = (rawId: string): ThreadRecord => {
    const th = threads.get(safeDecode(rawId))
    if (!th) throw httpErr(404, `未找到线程: ${rawId}`)
    return th
  }
  const requireWs = (th: ThreadRecord) => {
    const ws = host.getSettings().workspaces.find(w => w.id === th.workspaceId)
    if (!ws) throw httpErr(400, '找不到该线程对应的工作区配置')
    return ws
  }

  return async (req, res, url, readJson, sendJson) => {
    const method = (req.method ?? 'GET').toUpperCase()
    const path = url.pathname

    try {
      if (method === 'GET' && path === '/api/threads') {
        const includeArchived = url.searchParams.get('includeArchived') === '1' || url.searchParams.get('includeArchived') === 'true'
        const workspaceId = optStr(url.searchParams.get('workspaceId'))
        const limit = parseLimit(url.searchParams.get('limit'), 200)
        const enriched = await attachThreadDiffStats(threads.list({ includeArchived, workspaceId, limit }))
        sendJson(200, { threads: enriched })
        return true
      }

      if (method === 'POST' && path === '/api/threads') {
        const b = await readJson<Record<string, unknown>>()
        const harnessRaw = optStr(b.harness)
        const harness = harnessRaw ? WorkerHarnessIdSchema.parse(harnessRaw) : undefined
        const editRaw = optStr(b.editMode)
        if (editRaw && editRaw !== 'worktree' && editRaw !== 'in-place') throw httpErr(400, 'editMode 仅支持 worktree 或 in-place')
        const rec = await threads.create({
          title: optStr(b.title), workspaceId: optStr(b.workspaceId), profileId: optStr(b.profileId), harness,
          provider: optStr(b.provider), model: optStr(b.model), effort: optStr(b.effort),
          capabilities: Array.isArray(b.capabilities) ? b.capabilities.map(c => CapabilityIdSchema.parse(c)) : undefined,
          strictIsolation: typeof b.strictIsolation === 'boolean' ? b.strictIsolation : undefined,
          headless: typeof b.headless === 'boolean' ? b.headless : undefined,
          editMode: editRaw as ThreadEditMode | undefined, cwd: optStr(b.cwd),
        })
        sendJson(201, { thread: rec })
        return true
      }

      if (method === 'GET' && path === '/api/sessions/importable') {
        const prov = optStr(url.searchParams.get('provider'))
        if (prov && prov !== 'claude' && prov !== 'codex') throw httpErr(400, 'provider 仅支持 claude 或 codex')
        const workspaceId = optStr(url.searchParams.get('workspaceId'))
        const query = optStr(url.searchParams.get('q'))
        const limit = Number(url.searchParams.get('limit') || 50)
        const sessions = threads.listImportable({ provider: prov as 'claude' | 'codex' | undefined, workspaceId, query, limit })
        sendJson(200, { sessions })
        return true
      }

      if (method === 'POST' && path === '/api/threads/import') {
        const b = await readJson<Record<string, unknown>>()
        const provider = optStr(b.provider)
        const sessionId = optStr(b.sessionId)
        if ((provider !== 'claude' && provider !== 'codex') || !sessionId) throw httpErr(400, '需要有效的 provider (claude/codex) 与 sessionId')
        sendJson(201, await threads.importSession({ provider, sessionId, workspaceId: optStr(b.workspaceId) }))
        return true
      }

      if (method === 'POST' && path === '/api/attachments') {
        const b = await readLargeJson<{ name?: unknown; mimeType?: unknown; dataBase64?: unknown }>(req)
        const mimeType = optStr(b.mimeType)
        const dataBase64 = typeof b.dataBase64 === 'string' ? b.dataBase64 : ''
        if (!mimeType || !dataBase64) throw httpErr(400, '缺少 mimeType 或 dataBase64')
        const saved = attachments.saveBase64({ name: optStr(b.name), mimeType, dataBase64 })
        sendJson(201, { attachment: attachments.toRef(saved) })
        return true
      }

      const attMatch = /^\/api\/attachments\/([^/]+)$/.exec(path)
      if (method === 'GET' && attMatch) {
        const found = attachments.readBytes(safeDecode(attMatch[1]!))
        if (!found) { sendJson(404, { error: '附件不存在' }); return true }
        const isImg = found.mimeType.startsWith('image/')
        res.writeHead(200, {
          'content-type': isImg ? found.mimeType : 'text/plain; charset=utf-8',
          'content-length': String(found.data.length),
          'cache-control': 'private, max-age=3600',
          'x-content-type-options': 'nosniff',
          ...(!isImg ? { 'content-disposition': 'attachment', 'content-security-policy': "default-src 'none'; sandbox" } : {}),
        })
        res.end(found.data)
        return true
      }

      if (method === 'POST' && path === '/api/open-external') {
        const b = await readJson<{ app?: unknown; path?: unknown; threadId?: unknown; workspaceId?: unknown }>()
        const app = optStr(b.app) as ExternalAppTarget | undefined
        if (!app) throw httpErr(400, '缺少 app 参数')
        let targetPath = optStr(b.path)
        if (!targetPath && optStr(b.threadId)) targetPath = requireThread(optStr(b.threadId)!).workDir
        if (!targetPath && optStr(b.workspaceId)) {
          targetPath = host.getSettings().workspaces.find(w => w.id === optStr(b.workspaceId))?.repository
        }
        if (!targetPath) throw httpErr(400, '未指定打开目录')
        sendJson(200, await openInExternalApp({
          app, targetPath, workspaces: host.getSettings().workspaces, stateDir: host.stateDir,
        }))
        return true
      }

      const wsFilesMatch = /^\/api\/workspaces\/([^/]+)\/files$/.exec(path)
      if (method === 'GET' && wsFilesMatch) {
        const wsId = safeDecode(wsFilesMatch[1]!)
        const threadId = optStr(url.searchParams.get('threadId'))
        const th = threadId ? threads.get(threadId) : undefined
        const ws = host.getSettings().workspaces.find(w => w.id === wsId)
        const workDir = th?.workDir ?? ws?.repository
        if (!workDir) throw httpErr(404, `找不到工作区目录: ${wsId}`)
        const q = url.searchParams.get('q') ?? ''
        const limit = Number(url.searchParams.get('limit') || 40)
        sendJson(200, { files: await searchWorkspaceFiles(workDir, q, limit) })
        return true
      }

      const thSingle = /^\/api\/threads\/([^/]+)$/.exec(path)
      if (thSingle) {
        const id = safeDecode(thSingle[1]!)
        if (method === 'GET') {
          const thread = requireThread(id)
          const timeline = threads.getTimeline(id, { limit: parseLimit(url.searchParams.get('limit'), 150) })
          sendJson(200, { thread, ...timeline })
          return true
        }
        if (method === 'PATCH') {
          const b = await readJson<Record<string, unknown>>()
          const harnessRaw = optStr(b.harness)
          const harness = harnessRaw ? WorkerHarnessIdSchema.parse(harnessRaw) : undefined
          const caps = Array.isArray(b.capabilities) ? b.capabilities.map(c => CapabilityIdSchema.parse(c) as CapabilityId) : undefined
          sendJson(200, {
            thread: threads.update(id, {
              ...(typeof b.title === 'string' ? { title: b.title } : {}),
              ...(typeof b.archived === 'boolean' ? { archived: b.archived } : {}),
              ...(typeof b.profileId === 'string' ? { profileId: b.profileId } : {}),
              ...(typeof b.provider === 'string' ? { provider: b.provider } : {}),
              ...(typeof b.model === 'string' ? { model: b.model } : {}),
              ...(typeof b.effort === 'string' ? { effort: b.effort } : {}),
              ...(caps ? { capabilities: caps } : {}),
              ...(typeof b.strictIsolation === 'boolean' ? { strictIsolation: b.strictIsolation } : {}),
              ...(harness ? { harness } : {}),
            }),
          })
          return true
        }
        if (method === 'DELETE') {
          const d = url.searchParams.get('discardUnmerged')
          sendJson(200, { ok: await threads.delete(id, d === '1' || d === 'true' ? { discardUnmerged: true } : undefined) })
          return true
        }
      }

      const tlMatch = /^\/api\/threads\/([^/]+)\/timeline$/.exec(path)
      if (method === 'GET' && tlMatch) {
        const id = safeDecode(tlMatch[1]!)
        const beforeSeq = Number(url.searchParams.get('beforeSeq') || 0)
        const limit = parseLimit(url.searchParams.get('limit'), 150)
        sendJson(200, threads.getTimeline(id, { limit, ...(beforeSeq > 0 ? { beforeSeq } : {}) }))
        return true
      }

      const msgMatch = /^\/api\/threads\/([^/]+)\/messages$/.exec(path)
      if (method === 'POST' && msgMatch) {
        const id = safeDecode(msgMatch[1]!)
        const b = await readJson<Record<string, unknown>>()
        const text = typeof b.text === 'string' ? b.text : ''
        const deliveryRaw = optStr(b.delivery)
        if (deliveryRaw && !['auto', 'steer', 'queue', 'interrupt'].includes(deliveryRaw)) throw httpErr(400, '非法 delivery 模式')
        const resBody = await threads.sendMessage(id, {
          text,
          delivery: deliveryRaw as ThreadDeliveryMode | undefined,
          files: optStrArr(b.files),
          attachmentIds: optStrArr(b.attachmentIds),
        })
        sendJson(202, resBody)
        return true
      }

      const abortMatch = /^\/api\/threads\/([^/]+)\/abort$/.exec(path)
      if (method === 'POST' && abortMatch) {
        sendJson(200, { ok: await threads.abort(safeDecode(abortMatch[1]!)) })
        return true
      }

      const queueMatch = /^\/api\/threads\/([^/]+)\/queue\/([^/]+)(?:\/(promote))?$/.exec(path)
      if (queueMatch) {
        const tid = safeDecode(queueMatch[1]!), qid = safeDecode(queueMatch[2]!), action = queueMatch[3]
        if (method === 'POST' && action === 'promote') { sendJson(202, await threads.promoteQueued(tid, qid)); return true }
        if (method === 'DELETE' && !action) { sendJson(200, { thread: threads.removeQueued(tid, qid) }); return true }
      }

      const handoffMatch = /^\/api\/threads\/([^/]+)\/handoff$/.exec(path)
      if (method === 'POST' && handoffMatch) {
        const b = await readJson<Record<string, unknown>>()
        const target = WorkerHarnessIdSchema.parse(optStr(b.harness) ?? '')
        sendJson(200, { thread: await threads.handoff(safeDecode(handoffMatch[1]!), target, optStr(b.note)) })
        return true
      }

      const diffMatch = /^\/api\/threads\/([^/]+)\/diff$/.exec(path)
      if (method === 'GET' && diffMatch) {
        const th = requireThread(diffMatch[1]!)
        if (!existsSync(th.workDir)) { sendJson(200, { threadId: th.id, forkPoint: null, baseBranch: th.baseBranch ?? null, totalAdditions: 0, totalDeletions: 0, files: [] }); return true }
        const diff = await collectStructuredTaskDiff(th.workDir, th.baseBranch)
        sendJson(200, { threadId: th.id, ...diff })
        return true
      }

      const preflightMatch = /^\/api\/threads\/([^/]+)\/merge-preflight$/.exec(path)
      if (method === 'GET' && preflightMatch) {
        const th = requireThread(preflightMatch[1]!)
        sendJson(200, await checkMergePreflight(threadAsTask(th), requireWs(th)))
        return true
      }

      const mergeMatch = /^\/api\/threads\/([^/]+)\/merge$/.exec(path)
      if (method === 'POST' && mergeMatch) {
        const th = requireThread(mergeMatch[1]!)
        if (th.status === 'running') throw httpErr(409, '请等待当前回复完成后再合并')
        const rep = th.persistent?.latestAcceptanceReport
        if (th.persistent?.acceptance && (rep?.overall === 'fail' || (rep?.tamperBlockers?.length ?? 0) > 0)) {
          throw httpErr(409, rep?.tamperBlockers?.length ? `验收文件曾被篡改，禁止合并：${rep.tamperBlockers.join('；')}` : '验收尚未通过，禁止合并到目标分支')
        }
        const outcome = await mergeWorktreeTask(threadAsTask(th), requireWs(th))
        const nowIso = new Date().toISOString()
        threads.threadStore.upsertThread({ ...th, worktreeMergedAt: nowIso, ...(outcome.worktreeRemoved ? { worktreeCleanedAt: nowIso } : {}), updatedAt: nowIso })
        sendJson(200, outcome)
        return true
      }

      const cleanupMatch = /^\/api\/threads\/([^/]+)\/cleanup$/.exec(path)
      if (method === 'POST' && cleanupMatch) {
        const th = requireThread(cleanupMatch[1]!)
        const b = await readJson<{ discardUnmerged?: unknown }>()
        const outcome = await cleanupWorktreeTask(threadAsTask(th), requireWs(th), b.discardUnmerged === true)
        threads.threadStore.upsertThread({ ...th, worktreeCleanedAt: new Date().toISOString(), updatedAt: new Date().toISOString() })
        sendJson(200, outcome)
        return true
      }

      const revertMatch = /^\/api\/threads\/([^/]+)\/revert-file$/.exec(path)
      if (method === 'POST' && revertMatch) {
        const th = requireThread(revertMatch[1]!)
        const b = await readJson<{ path?: unknown }>()
        sendJson(200, await revertWorktreeFile(threadAsTask(th), optStr(b.path) ?? ''))
        return true
      }

      const prMatch = /^\/api\/threads\/([^/]+)\/pr$/.exec(path)
      if (method === 'POST' && prMatch) {
        const th = requireThread(prMatch[1]!)
        const b = await readJson<{ push?: unknown; title?: unknown; body?: unknown; draft?: unknown }>()
        sendJson(201, await createPullRequestForTask(threadAsTask(th), requireWs(th), {
          push: b.push === true, title: optStr(b.title), body: optStr(b.body), draft: b.draft === true,
        }))
        return true
      }

      return false
    } catch (err) {
      sendCaught(sendJson, err)
      return true
    }
  }
}
