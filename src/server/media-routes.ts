/** 媒体生成与素材库 HTTP 路由：任务提交/查询/取消、只读安全内容流、置顶/删除与引用 GC。 */
import type { DirectThreadManager } from '../runtime/direct-threads/index.ts'
import type { AsyncJobRunner, MediaArtifactRecord, MediaBlobStore, MediaKind, MediaProtocol } from '../runtime/media/index.ts'
import type { TaskRunner } from '../runtime/workers.ts'
import type { ExtraRouteHandler } from './http-server.ts'

const VALID_KINDS = new Set<MediaKind>(['image', 'video', 'audio'])
const VALID_PROTOS = new Set<MediaProtocol>(['openai-images', 'openai-videos', 'openai-audio', 'gemini-image', 'fal-queue'])

function toArtifactView(a: MediaArtifactRecord) {
  return {
    id: a.id, kind: a.kind, title: a.title, prompt: a.prompt,
    url: `/api/media/artifacts/${encodeURIComponent(a.id)}/content`,
    ref: `@media:${a.id}`, mimeType: a.mimeType, ext: a.ext,
    provider: a.providerId, protocol: a.protocol, model: a.model, jobId: a.jobId,
    sizeBytes: a.sizeBytes, costStatus: a.costStatus,
    ...(a.costUsd !== undefined ? { costUsd: a.costUsd } : {}),
    ...(a.unit ? { unit: a.unit } : {}),
    pinned: Boolean(a.pinned), refs: a.refs, createdAt: a.createdAt,
  }
}

export function createMediaRoutes(deps: {
  readonly store: MediaBlobStore
  readonly runner: AsyncJobRunner
  readonly getThreads?: () => DirectThreadManager | undefined
  readonly getTasks?: () => TaskRunner | undefined
}): ExtraRouteHandler {
  return async (req, res, url, readJson, sendJson) => {
    const method = (req.method ?? 'GET').toUpperCase(), path = url.pathname
    if (path !== '/api/media' && !path.startsWith('/api/media/')) return false

    if (method === 'GET' && path === '/api/media/artifacts') {
      const rawKind = url.searchParams.get('kind') as MediaKind | null
      const kind = rawKind && VALID_KINDS.has(rawKind) ? rawKind : undefined
      const items = deps.store.listArtifacts({ ...(kind ? { kind } : {}), limit: 100 }).map(toArtifactView)
      const jobs = deps.store.listJobs({ limit: 50 })
      sendJson(200, { ok: true, items, jobs, stats: deps.store.stats() })
      return true
    }

    const contentMatch = /^\/api\/media\/artifacts\/([^/]+)\/content$/.exec(path)
    if (method === 'GET' && contentMatch) {
      const id = decodeURIComponent(contentMatch[1]!)
      const loaded = deps.store.readBlob(id)
      if (!loaded) { sendJson(404, { error: `未找到素材或文件不存在: ${id}` }); return true }
      res.writeHead(200, {
        'content-type': loaded.artifact.mimeType,
        'content-length': String(loaded.bytes.byteLength),
        'x-content-type-options': 'nosniff',
        'content-security-policy': "default-src 'none'",
        'cache-control': 'private, max-age=3600',
      })
      res.end(loaded.bytes)
      return true
    }

    const pinMatch = /^\/api\/media\/artifacts\/([^/]+)\/pin$/.exec(path)
    if (method === 'POST' && pinMatch) {
      const id = decodeURIComponent(pinMatch[1]!)
      const b = await readJson<{ pinned?: unknown }>()
      const updated = deps.store.setPinned(id, b.pinned !== false)
      if (!updated) { sendJson(404, { error: `未找到素材: ${id}` }); return true }
      sendJson(200, { ok: true, item: toArtifactView(updated) })
      return true
    }

    const artMatch = /^\/api\/media\/artifacts\/([^/]+)$/.exec(path)
    if (method === 'DELETE' && artMatch) {
      const id = decodeURIComponent(artMatch[1]!)
      const ok = deps.store.deleteArtifact(id)
      if (!ok) { sendJson(404, { error: `未找到素材: ${id}` }); return true }
      sendJson(200, { ok: true })
      return true
    }

    if (method === 'GET' && path === '/api/media/jobs') {
      sendJson(200, { ok: true, items: deps.store.listJobs({ limit: 100 }) })
      return true
    }

    if (method === 'POST' && path === '/api/media/jobs') {
      const b = await readJson<Record<string, unknown>>()
      const prompt = typeof b.prompt === 'string' ? b.prompt.trim() : ''
      if (!prompt) { sendJson(400, { error: 'prompt 不能为空' }); return true }
      const kind = VALID_KINDS.has(b.kind as MediaKind) ? (b.kind as MediaKind) : 'image'
      const protocol = VALID_PROTOS.has(b.protocol as MediaProtocol) ? (b.protocol as MediaProtocol) : undefined
      const outcome = await deps.runner.submit({
        kind, prompt,
        ...(typeof b.providerId === 'string' && b.providerId.trim() ? { providerId: b.providerId.trim() } : {}),
        ...(typeof b.model === 'string' && b.model.trim() ? { model: b.model.trim() } : {}),
        ...(protocol ? { protocol } : {}),
        ...(b.params && typeof b.params === 'object' && !Array.isArray(b.params) ? { params: b.params as Record<string, unknown> } : {}),
        ...(typeof b.threadId === 'string' && b.threadId.trim() ? { threadId: b.threadId.trim() } : {}),
        ...(typeof b.workspaceId === 'string' && b.workspaceId.trim() ? { workspaceId: b.workspaceId.trim() } : {}),
        origin: 'boss',
        wait: b.wait === true,
      })
      const status = outcome.status === 'blocked_prereq' ? 402
        : outcome.status === 'unmeasured' ? 400
          : outcome.status === 'polling' ? 202
            : outcome.ok ? 200 : 502
      sendJson(status, {
        ...outcome,
        ...(outcome.artifacts ? { artifacts: outcome.artifacts.map(toArtifactView) } : {}),
      })
      return true
    }

    const cancelMatch = /^\/api\/media\/jobs\/([^/]+)\/cancel$/.exec(path)
    if (method === 'POST' && cancelMatch) {
      const job = deps.runner.cancel(decodeURIComponent(cancelMatch[1]!))
      if (!job) { sendJson(404, { error: '未找到生成任务' }); return true }
      sendJson(200, { ok: true, job })
      return true
    }

    const jobMatch = /^\/api\/media\/jobs\/([^/]+)$/.exec(path)
    if (method === 'GET' && jobMatch) {
      const job = deps.store.getJob(decodeURIComponent(jobMatch[1]!))
      if (!job) { sendJson(404, { error: '未找到生成任务' }); return true }
      sendJson(200, { ok: true, job })
      return true
    }

    if (method === 'POST' && path === '/api/media/gc') {
      const b = await readJson<Record<string, unknown>>()
      const activeThreadIds = (deps.getThreads?.()?.list({ includeArchived: false }) ?? []).map(t => t.id)
      const activeTaskIds = (deps.getTasks?.()?.list() ?? []).filter(t => t.status === 'running' || t.status === 'queued' || t.status === 'waiting_approval').map(t => t.id)
      const retentionDays = typeof b.retentionDays === 'number' && Number.isFinite(b.retentionDays) ? b.retentionDays : 30
      const res = deps.store.gc({
        dryRun: b.dryRun !== false, retentionDays, force: b.force === true,
        activeThreadIds, activeTaskIds, actorRef: 'api:media-gc',
      })
      sendJson(200, { ok: true, ...res, stats: deps.store.stats() })
      return true
    }

    return false
  }
}
