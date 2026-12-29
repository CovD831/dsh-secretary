/** 内容寻址媒体素材库与生成任务存储：严格落盘于 <stateDir>/media-blobs/（绝不入 memory/ Git 仓），支持谱系与引用 GC。 */
import { createHash, randomBytes } from 'node:crypto'
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { SpineAppender } from '../../spine/types.ts'
import type { StateStore } from '../../storage/state-store.ts'
import { scrubSecretsFromText } from '../connectors/vault.ts'
import { canonicalPath } from '../process-control.ts'
import type { MediaArtifactRecord, MediaBillingUnit, MediaJobRecord, MediaKind, MediaProtocol } from './types.ts'

const KV_MEDIA_ARTIFACTS = 'v9-media-artifacts'
const KV_MEDIA_JOBS = 'v9-media-jobs'
const MAX_ARTIFACTS = 500
const MAX_JOBS = 300
const DAY_MS = 86_400_000

export interface MediaGcOptions {
  readonly dryRun?: boolean
  readonly retentionDays?: number
  readonly force?: boolean
  readonly activeThreadIds?: readonly string[]
  readonly activeTaskIds?: readonly string[]
  readonly referencedIds?: readonly string[]
  readonly actorRef?: string
}

export interface MediaGcResult {
  readonly dryRun: boolean
  readonly removedArtifactIds: readonly string[]
  readonly keptArtifactIds: readonly string[]
  readonly removedOrphanFiles: readonly string[]
  readonly reclaimedBytes: number
  readonly totalArtifactsBefore: number
  readonly totalArtifactsAfter: number
}

function sanitizeExt(ext: string | undefined, mimeType: string): string {
  const raw = (ext ?? '').replace(/[^a-z0-9]/gi, '').toLowerCase()
  if (raw) return raw.slice(0, 8)
  const m = mimeType.toLowerCase()
  if (m.includes('png')) return 'png'
  if (m.includes('jpeg') || m.includes('jpg')) return 'jpg'
  if (m.includes('webp')) return 'webp'
  if (m.includes('mp4')) return 'mp4'
  if (m.includes('webm')) return 'webm'
  if (m.includes('mpeg') || m.includes('mp3')) return 'mp3'
  if (m.includes('wav')) return 'wav'
  if (m.includes('ogg')) return 'ogg'
  if (m.includes('flac')) return 'flac'
  return 'bin'
}

export class MediaBlobStore {
  readonly mediaDir: string
  readonly blobsDir: string
  private readonly now: () => Date

  constructor(private readonly deps: {
    readonly stateDir: string
    readonly store: StateStore
    readonly appender?: SpineAppender
    readonly getVaultSecrets?: () => readonly string[]
    readonly now?: () => Date
  }) {
    this.mediaDir = join(resolve(deps.stateDir), 'media-blobs')
    this.blobsDir = join(this.mediaDir, 'blobs')
    this.now = deps.now ?? (() => new Date())
  }

  private ensureDirs(): void {
    mkdirSync(this.blobsDir, { recursive: true, mode: 0o700 })
    chmodSync(this.mediaDir, 0o700)
    chmodSync(this.blobsDir, 0o700)
  }

  private scrub(raw: string): string {
    return scrubSecretsFromText(raw, this.deps.getVaultSecrets?.() ?? [])
  }

  private loadArtifacts(): MediaArtifactRecord[] {
    const raw = this.deps.store.getRaw<MediaArtifactRecord[]>(KV_MEDIA_ARTIFACTS)
    return Array.isArray(raw) ? raw : []
  }

  private saveArtifacts(items: readonly MediaArtifactRecord[]): void {
    this.deps.store.setRaw(KV_MEDIA_ARTIFACTS, items.length > MAX_ARTIFACTS ? items.slice(0, MAX_ARTIFACTS) : [...items])
  }

  private loadJobs(): MediaJobRecord[] {
    const raw = this.deps.store.getRaw<MediaJobRecord[]>(KV_MEDIA_JOBS)
    return Array.isArray(raw) ? raw : []
  }

  private saveJobs(items: readonly MediaJobRecord[]): void {
    this.deps.store.setRaw(KV_MEDIA_JOBS, items.length > MAX_JOBS ? items.slice(0, MAX_JOBS) : [...items])
  }

  saveBlob(input: {
    readonly bytes: Uint8Array
    readonly kind: MediaKind
    readonly mimeType: string
    readonly ext?: string
    readonly title?: string
    readonly prompt: string
    readonly providerId: string
    readonly protocol: MediaProtocol
    readonly model: string
    readonly jobId: string
    readonly threadId?: string
    readonly taskId?: string
    readonly workspaceId?: string
    readonly costStatus: 'measured' | 'unmeasured'
    readonly costUsd?: number
    readonly unit?: MediaBillingUnit
  }): MediaArtifactRecord {
    this.ensureDirs()
    const sha256 = createHash('sha256').update(input.bytes).digest('hex')
    const ext = sanitizeExt(input.ext, input.mimeType)
    const blobRelPath = join('blobs', `${sha256}.${ext}`)
    const absPath = join(this.mediaDir, blobRelPath)
    if (!existsSync(absPath)) {
      const tmp = `${absPath}.${process.pid}.${Date.now()}.tmp`
      writeFileSync(tmp, input.bytes, { mode: 0o600 })
      chmodSync(tmp, 0o600)
      renameSync(tmp, absPath)
      chmodSync(absPath, 0o600)
    }
    const cleanPrompt = this.scrub(input.prompt).slice(0, 600)
    const cleanTitle = this.scrub(input.title?.trim() || cleanPrompt.slice(0, 48) || `${input.kind} 生成素材`).slice(0, 120)
    const refs = [
      ...(input.threadId ? [`thread:${input.threadId}`] : []),
      ...(input.taskId ? [`task:${input.taskId}`] : []),
    ]
    const nowIso = this.now().toISOString()
    const rec: MediaArtifactRecord = {
      id: `med_${randomBytes(6).toString('hex')}`,
      sha256, kind: input.kind, mimeType: input.mimeType, ext, blobRelPath, sizeBytes: input.bytes.byteLength,
      title: cleanTitle, prompt: cleanPrompt, providerId: input.providerId, protocol: input.protocol, model: input.model,
      jobId: input.jobId, ...(input.threadId ? { threadId: input.threadId } : {}), ...(input.taskId ? { taskId: input.taskId } : {}),
      ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}), costStatus: input.costStatus,
      ...(input.costUsd !== undefined ? { costUsd: input.costUsd } : {}), ...(input.unit ? { unit: input.unit } : {}),
      refs, createdAt: nowIso, ...(refs.length > 0 ? { lastReferencedAt: nowIso } : {}),
    }
    this.saveArtifacts([rec, ...this.loadArtifacts()])
    return rec
  }

  getArtifact(id: string): MediaArtifactRecord | undefined { return this.loadArtifacts().find(a => a.id === id) }

  listArtifacts(opts?: { readonly kind?: MediaKind; readonly limit?: number }): MediaArtifactRecord[] {
    const all = this.loadArtifacts()
    const filtered = opts?.kind ? all.filter(a => a.kind === opts.kind) : all
    return opts?.limit && opts.limit > 0 ? filtered.slice(0, opts.limit) : filtered
  }

  resolveMediaPath(id: string): string | undefined {
    const art = this.getArtifact(id)
    if (!art) return undefined
    const abs = resolve(this.mediaDir, art.blobRelPath)
    const canonBase = canonicalPath(this.mediaDir)
    const canonTarget = canonicalPath(abs)
    if (!canonTarget.startsWith(`${canonBase}/`) && !canonTarget.startsWith(`${canonBase}\\`)) return undefined
    return existsSync(abs) ? abs : undefined
  }

  readBlob(id: string): { readonly artifact: MediaArtifactRecord; readonly bytes: Buffer } | undefined {
    const artifact = this.getArtifact(id)
    const path = this.resolveMediaPath(id)
    if (!artifact || !path) return undefined
    return { artifact, bytes: readFileSync(path) }
  }

  addRef(id: string, refKey: string): MediaArtifactRecord | undefined {
    const items = this.loadArtifacts(), idx = items.findIndex(a => a.id === id)
    if (idx < 0 || !refKey.trim()) return undefined
    const cur = items[idx]!, nowIso = this.now().toISOString()
    const refs = cur.refs.includes(refKey) ? cur.refs : [...cur.refs, refKey]
    const next: MediaArtifactRecord = { ...cur, refs, lastReferencedAt: nowIso }
    items[idx] = next; this.saveArtifacts(items)
    return next
  }

  setPinned(id: string, pinned: boolean): MediaArtifactRecord | undefined {
    const items = this.loadArtifacts(), idx = items.findIndex(a => a.id === id)
    if (idx < 0) return undefined
    const next: MediaArtifactRecord = { ...items[idx]!, pinned }
    items[idx] = next; this.saveArtifacts(items)
    return next
  }

  deleteArtifact(id: string): boolean {
    const items = this.loadArtifacts(), target = items.find(a => a.id === id)
    if (!target) return false
    const remaining = items.filter(a => a.id !== id)
    this.saveArtifacts(remaining)
    if (!remaining.some(a => a.blobRelPath === target.blobRelPath)) {
      const p = resolve(this.mediaDir, target.blobRelPath)
      try { if (existsSync(p) && !lstatSync(p).isSymbolicLink()) unlinkSync(p) } catch { /* ignore */ }
    }
    return true
  }

  gc(opts: MediaGcOptions = {}): MediaGcResult {
    const dryRun = opts.dryRun !== false, retentionDays = opts.retentionDays ?? 30
    const nowMs = this.now().getTime(), cutoffMs = nowMs - Math.max(0, retentionDays) * DAY_MS
    const activeRefs = new Set([
      ...(opts.activeThreadIds ?? []).map(id => `thread:${id}`),
      ...(opts.activeTaskIds ?? []).map(id => `task:${id}`),
    ])
    const refIds = new Set(opts.referencedIds ?? [])
    const all = this.loadArtifacts()
    const keep: MediaArtifactRecord[] = [], remove: MediaArtifactRecord[] = []
    for (const a of all) {
      const protectedRef = Boolean(a.pinned) || refIds.has(a.id) || a.refs.some(r => activeRefs.has(r))
      const touchMs = Date.parse(a.lastReferencedAt ?? a.createdAt)
      const fresh = !opts.force && Number.isFinite(touchMs) && touchMs >= cutoffMs
      if (protectedRef || fresh) keep.push(a)
      else remove.push(a)
    }
    const keptBlobPaths = new Set(keep.map(a => a.blobRelPath))
    const unlinkedPaths = new Set<string>(), removedOrphanFiles: string[] = []
    let reclaimedBytes = 0
    for (const a of remove) {
      if (keptBlobPaths.has(a.blobRelPath) || unlinkedPaths.has(a.blobRelPath)) continue
      const abs = resolve(this.mediaDir, a.blobRelPath)
      unlinkedPaths.add(a.blobRelPath)
      try {
        if (existsSync(abs)) {
          const st = lstatSync(abs)
          if (!st.isSymbolicLink() && st.isFile()) {
            reclaimedBytes += st.size
            if (!dryRun) unlinkSync(abs)
          }
        }
      } catch { /* ignore */ }
    }
    if (existsSync(this.blobsDir)) {
      for (const name of readdirSync(this.blobsDir)) {
        const rel = join('blobs', name)
        if (keptBlobPaths.has(rel) || unlinkedPaths.has(rel)) continue
        const abs = join(this.blobsDir, name)
        try {
          const st = lstatSync(abs)
          if (st.isSymbolicLink() || !st.isFile()) continue
          if (!opts.force && nowMs - st.mtimeMs < 60_000) continue
          removedOrphanFiles.push(name); reclaimedBytes += st.size
          if (!dryRun) unlinkSync(abs)
        } catch { /* ignore */ }
      }
    }
    if (!dryRun && (remove.length > 0 || removedOrphanFiles.length > 0)) {
      this.saveArtifacts(keep)
      this.deps.appender?.append({
        id: `media:gc:${nowMs}:${randomBytes(3).toString('hex')}`, at: new Date(nowMs).toISOString(),
        stream: 'media:gc', type: 'media.gc', source: { kind: 'system', ref: opts.actorRef ?? 'media-gc' },
        evidence: [], taint: 'trusted',
        payload: { removedArtifacts: remove.length, removedOrphanFiles: removedOrphanFiles.length, reclaimedBytes, retentionDays },
      })
    }
    return {
      dryRun, removedArtifactIds: remove.map(r => r.id), keptArtifactIds: keep.map(k => k.id),
      removedOrphanFiles, reclaimedBytes, totalArtifactsBefore: all.length, totalArtifactsAfter: dryRun ? all.length : keep.length,
    }
  }

  stats(): { readonly mediaDir: string; readonly artifactCount: number; readonly totalBytes: number; readonly blobFileCount: number; readonly pinnedCount: number } {
    const items = this.loadArtifacts()
    const blobFileCount = existsSync(this.blobsDir) ? readdirSync(this.blobsDir).length : 0
    return {
      mediaDir: this.mediaDir, artifactCount: items.length,
      totalBytes: items.reduce((s, i) => s + i.sizeBytes, 0), blobFileCount,
      pinnedCount: items.filter(i => Boolean(i.pinned)).length,
    }
  }

  upsertJob(job: MediaJobRecord): MediaJobRecord {
    const jobs = this.loadJobs(), idx = jobs.findIndex(j => j.id === job.id)
    const next = idx >= 0 ? jobs.map((j, i) => (i === idx ? job : j)) : [job, ...jobs]
    this.saveJobs(next)
    return job
  }

  getJob(id: string): MediaJobRecord | undefined { return this.loadJobs().find(j => j.id === id) }

  listJobs(opts?: { readonly limit?: number }): MediaJobRecord[] {
    const all = this.loadJobs()
    return opts?.limit && opts.limit > 0 ? all.slice(0, opts.limit) : all
  }

  reconcileStaleJobsOnBoot(): number {
    const jobs = this.loadJobs(), nowIso = this.now().toISOString()
    let changed = 0
    const next = jobs.map(j => {
      if (j.status === 'running' || j.status === 'polling' || j.status === 'queued') {
        changed += 1
        return { ...j, status: 'failed' as const, error: '服务重启，原生成任务已中断', updatedAt: nowIso, finishedAt: nowIso }
      }
      return j
    })
    if (changed > 0) this.saveJobs(next)
    return changed
  }
}
