/** 异步媒体生成任务执行器（<=210 行）：接入 AssetPolicy/BudgetGate 事前闸门、轮询落盘 media-blobs 与 M0 审计。 */
import { randomBytes } from 'node:crypto'
import type { EventType, SpineAppender, StreamId } from '../../spine/types.ts'
import { evaluateAssetAccess, type AssetPolicyStore } from '../asset-policy.ts'
import { UNMEASURED_NOTICE, type BudgetGate } from '../budget-gate.ts'
import { scrubSecretsFromText } from '../connectors/vault.ts'
import type { RuntimeEventBus } from '../event-bus.ts'
import type { ProviderManager } from '../providers.ts'
import type { RulingManager } from '../rulings.ts'
import { falQueueAdapter } from './mappers/fal-queue.ts'
import { geminiImageAdapter } from './mappers/gemini-image.ts'
import { openaiAudioAdapter } from './mappers/openai-audio.ts'
import { openaiImagesAdapter } from './mappers/openai-images.ts'
import { openaiVideosAdapter } from './mappers/openai-videos.ts'
import type { MediaBlobStore } from './media-store.ts'
import { resolveMediaProviderTarget, type ResolvedMediaTarget } from './provider-resolve.ts'
import type { MediaArtifactRecord, MediaJobRecord, MediaKind, MediaProtocol, MediaProtocolAdapter } from './types.ts'

export interface MediaSubmitInput {
  readonly kind?: MediaKind
  readonly prompt: string
  readonly providerId?: string
  readonly model?: string
  readonly protocol?: MediaProtocol
  readonly params?: Readonly<Record<string, unknown>>
  readonly threadId?: string
  readonly taskId?: string
  readonly workspaceId?: string
  readonly origin?: 'boss' | 'worker'
  readonly headless?: boolean
  readonly wait?: boolean
  readonly waitTimeoutMs?: number
}

export interface MediaSubmitOutcome {
  readonly ok: boolean
  readonly status: MediaJobRecord['status'] | 'unmeasured'
  readonly job?: MediaJobRecord
  readonly artifacts?: readonly MediaArtifactRecord[]
  readonly rulingId?: string
  readonly notice?: string
  readonly error?: string
}

const DEFAULT_ADAPTERS: Readonly<Record<MediaProtocol, MediaProtocolAdapter>> = {
  'openai-images': openaiImagesAdapter,
  'openai-videos': openaiVideosAdapter,
  'openai-audio': openaiAudioAdapter,
  'gemini-image': geminiImageAdapter,
  'fal-queue': falQueueAdapter,
}

export class AsyncJobRunner {
  private readonly fetchImpl: typeof fetch
  private readonly pollIntervalMs: number
  private readonly maxPollAttempts: number
  private readonly now: () => Date
  private readonly activeCtrls = new Map<string, AbortController>()
  private readonly activeTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly waiters = new Map<string, Set<() => void>>()
  private closed = false

  constructor(private readonly deps: {
    readonly store: MediaBlobStore
    readonly providers: ProviderManager
    readonly appender: SpineAppender
    readonly bus: RuntimeEventBus
    readonly assetPolicy?: AssetPolicyStore
    readonly budgetGate?: BudgetGate
    readonly rulings?: RulingManager
    readonly fetchImpl?: typeof fetch
    readonly pollIntervalMs?: number
    readonly maxPollAttempts?: number
    readonly now?: () => Date
  }) {
    this.fetchImpl = deps.fetchImpl ?? fetch
    this.pollIntervalMs = Math.max(20, deps.pollIntervalMs ?? 3000)
    this.maxPollAttempts = Math.max(1, deps.maxPollAttempts ?? 120)
    this.now = deps.now ?? (() => new Date())
  }

  private scrub(raw: string): string {
    return scrubSecretsFromText(raw, this.deps.providers.vault.allValues())
  }

  private emitJob(job: MediaJobRecord): MediaJobRecord {
    this.deps.store.upsertJob(job)
    this.deps.bus.emit('media.job.updated', job, job.updatedAt)
    return job
  }

  private notifyWaiters(jobId: string): void {
    const set = this.waiters.get(jobId)
    if (!set) return
    for (const fn of set) fn()
    this.waiters.delete(jobId)
  }

  private appendM0(job: MediaJobRecord, type: EventType, payload: Record<string, unknown>): void {
    const stream: StreamId = job.threadId ? `thread:${job.threadId}` : job.taskId ? `ticket:${job.taskId}` : `media:${job.id}`
    this.deps.appender.append({
      id: `${type}:${job.id}:${Date.now().toString(36)}`, at: this.now().toISOString(),
      stream, type, source: { kind: 'system', ref: 'media-runner' }, evidence: [], taint: 'trusted', payload,
    })
  }

  private async checkGovernance(input: MediaSubmitInput, target: ResolvedMediaTarget): Promise<MediaSubmitOutcome | undefined> {
    const assetId = `model:${target.providerId}`
    const tier = this.deps.assetPolicy?.resolveTier('model', target.providerId) ?? 'standard'
    const verdict = evaluateAssetAccess({ tier, isRead: false, isIrreversible: false, headless: input.headless, label: `媒体模型 ${target.providerId}` })
    if (verdict.action === 'deny') return { ok: false, status: 'failed', error: verdict.reason }
    const suspendHold = (reason: string): MediaSubmitOutcome => {
      const held = this.deps.rulings?.enqueueHeadlessHold({
        toolName: 'generate_media', assetId, question: `无头任务请求调用媒体生成 (${target.model})`,
        reason, inputSummary: input.prompt.slice(0, 120),
        ...(input.threadId ? { taskId: input.threadId } : {}), ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
      })
      return { ok: false, status: 'blocked_prereq', ...(held ? { rulingId: held.id } : {}), error: reason }
    }
    if (verdict.action === 'headless_suspend') return suspendHold(verdict.reason)
    if (verdict.action === 'ask' && input.origin !== 'boss' && this.deps.rulings) {
      const grantKey = verdict.bypassGrants ? undefined : `model:${assetId}:media`
      const hit = grantKey ? this.deps.rulings.grants.findMatch({ grantKey, maxScope: verdict.maxGrantScope, taskId: input.threadId, workspaceId: input.workspaceId }) : undefined
      if (!hit) {
        if (input.headless) return suspendHold(verdict.reason)
        const res = await this.deps.rulings.requestApproval({
          question: `允许使用「${target.providerId} / ${target.model}」生成${input.kind ?? 'image'}？`,
          toolName: 'generate_media', reason: verdict.reason, inputSummary: input.prompt.slice(0, 120),
          ...(input.threadId ? { taskId: input.threadId } : {}), ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
          ...(grantKey ? { grantKey } : {}), grantLabel: `${target.providerId} (媒体生成)`, maxGrantScope: verdict.maxGrantScope,
        })
        if (res.decision !== 'approve') return { ok: false, status: 'failed', error: '老板拒绝媒体生成调用' }
      }
    }
    if (this.deps.budgetGate) {
      const chk = this.deps.budgetGate.checkBeforeRequest({
        assetId, category: 'media', ...(input.threadId ?? input.taskId ? { threadId: input.threadId ?? input.taskId } : {}), priced: Boolean(target.unitCost),
      })
      if (!chk.allowed) {
        const nowIso = this.now().toISOString()
        const blocked = this.emitJob({
          id: `mjob_${randomBytes(6).toString('hex')}`, kind: input.kind ?? 'image', protocol: target.protocol,
          providerId: target.providerId, model: target.model, prompt: this.scrub(input.prompt).slice(0, 400),
          status: 'blocked_prereq', artifactIds: [], costStatus: chk.costStatus,
          ...(chk.notice ? { notice: chk.notice } : {}), ...(chk.rulingId ? { rulingId: chk.rulingId } : {}),
          error: chk.reason, ...(input.threadId ? { threadId: input.threadId } : {}), ...(input.taskId ? { taskId: input.taskId } : {}),
          ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}), ...(input.headless ? { headless: true } : {}),
          createdAt: nowIso, updatedAt: nowIso, finishedAt: nowIso,
        })
        return { ok: false, status: 'blocked_prereq', job: blocked, ...(chk.rulingId ? { rulingId: chk.rulingId } : {}), ...(chk.notice ? { notice: chk.notice } : {}), error: chk.reason }
      }
    }
    return undefined
  }

  async submit(input: MediaSubmitInput): Promise<MediaSubmitOutcome> {
    const prompt = input.prompt?.trim()
    if (!prompt) return { ok: false, status: 'failed', error: '生成提示词 prompt 不能为空' }
    const kind: MediaKind = input.kind ?? 'image'
    const target = resolveMediaProviderTarget(this.deps.providers, { kind, providerId: input.providerId, model: input.model, protocol: input.protocol })
    if (!target) {
      return { ok: false, status: 'unmeasured', notice: UNMEASURED_NOTICE, error: 'unmeasured: 未配置可用的媒体生成模型接口，请先在「模型与生成」接入相应模态模型' }
    }
    const blocked = await this.checkGovernance({ ...input, kind }, target)
    if (blocked) return blocked

    const nowIso = this.now().toISOString()
    const priced = Boolean(target.unitCost)
    let job: MediaJobRecord = this.emitJob({
      id: `mjob_${randomBytes(6).toString('hex')}`, kind, protocol: target.protocol,
      providerId: target.providerId, model: target.model, prompt: this.scrub(prompt).slice(0, 400),
      status: 'running', artifactIds: [], costStatus: priced ? 'measured' : 'unmeasured',
      ...(!priced ? { notice: UNMEASURED_NOTICE } : {}),
      ...(input.threadId ? { threadId: input.threadId } : {}), ...(input.taskId ? { taskId: input.taskId } : {}),
      ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}), ...(input.headless ? { headless: true } : {}),
      createdAt: nowIso, updatedAt: nowIso,
    })

    const ctrl = new AbortController()
    this.activeCtrls.set(job.id, ctrl)
    try {
      const adapter = DEFAULT_ADAPTERS[target.protocol]
      const res = await adapter.submit(
        { kind, protocol: target.protocol, baseUrl: target.baseUrl, apiKey: target.apiKey, model: target.model, prompt, params: input.params },
        { fetchImpl: this.fetchImpl, allowPrivateHost: target.isLocal, signal: ctrl.signal },
      )
      if (res.status === 'completed') {
        const artifacts = this.persistArtifacts(job, res.blobs, res.costUsd, res.unit)
        job = this.finishJobSuccess(job, artifacts, res.costUsd, res.unit)
        return { ok: true, status: 'completed', job, artifacts }
      }
      job = this.emitJob({
        ...job, status: 'polling', remoteJobId: res.remoteJobId,
        ...(res.pollUrl ? { pollUrl: res.pollUrl } : {}), ...(res.pollMeta ? { pollMeta: res.pollMeta } : {}),
        updatedAt: this.now().toISOString(),
      })
      this.schedulePoll(job.id, target, 0)
      if (input.wait !== false) {
        const settled = await this.waitForJob(job.id, input.waitTimeoutMs ?? 30_000)
        const arts = settled?.artifactIds.map(id => this.deps.store.getArtifact(id)).filter((a): a is MediaArtifactRecord => Boolean(a)) ?? []
        return { ok: settled?.status !== 'failed' && settled?.status !== 'cancelled', status: settled?.status ?? 'polling', job: settled ?? job, artifacts: arts, ...(settled?.error ? { error: settled.error } : {}) }
      }
      return { ok: true, status: 'polling', job, artifacts: [] }
    } catch (err) {
      const msg = ctrl.signal.aborted ? '已取消生成任务' : this.scrub(err instanceof Error ? err.message : String(err))
      const status = ctrl.signal.aborted ? 'cancelled' : 'failed'
      job = this.finishJobError(job, status, msg)
      return { ok: false, status, job, error: msg }
    } finally {
      if (job.status !== 'polling') this.activeCtrls.delete(job.id)
    }
  }

  private persistArtifacts(job: MediaJobRecord, blobs: readonly { readonly bytes: Uint8Array; readonly mimeType: string; readonly ext?: string; readonly title?: string }[], costUsd?: number, unit?: MediaJobRecord['unit']): MediaArtifactRecord[] {
    const out: MediaArtifactRecord[] = []
    for (const b of blobs) {
      const art = this.deps.store.saveBlob({
        bytes: b.bytes, kind: job.kind, mimeType: b.mimeType, ...(b.ext ? { ext: b.ext } : {}), ...(b.title ? { title: b.title } : {}),
        prompt: job.prompt, providerId: job.providerId, protocol: job.protocol, model: job.model, jobId: job.id,
        ...(job.threadId ? { threadId: job.threadId } : {}), ...(job.taskId ? { taskId: job.taskId } : {}), ...(job.workspaceId ? { workspaceId: job.workspaceId } : {}),
        costStatus: costUsd !== undefined ? 'measured' : job.costStatus, ...(costUsd !== undefined ? { costUsd } : {}), ...(unit ? { unit } : {}),
      })
      this.deps.bus.emit('media.artifact.created', art, art.createdAt)
      out.push(art)
    }
    return out
  }

  private finishJobSuccess(job: MediaJobRecord, artifacts: readonly MediaArtifactRecord[], costUsd?: number, unit?: MediaJobRecord['unit']): MediaJobRecord {
    const nowIso = this.now().toISOString()
    const costStatus = costUsd !== undefined ? 'measured' : job.costStatus
    this.deps.budgetGate?.recordAfterRequest({
      assetId: `model:${job.providerId}`, category: 'media',
      ...(job.threadId ?? job.taskId ? { threadId: job.threadId ?? job.taskId } : {}),
      costStatus, ...(costUsd !== undefined ? { costUsd } : {}),
    })
    const done = this.emitJob({
      ...job, status: 'completed', artifactIds: artifacts.map(a => a.id), costStatus,
      ...(costUsd !== undefined ? { costUsd } : {}), ...(unit ? { unit } : {}), updatedAt: nowIso, finishedAt: nowIso,
    })
    this.appendM0(done, 'media.job_completed', { jobId: done.id, kind: done.kind, protocol: done.protocol, model: done.model, artifactIds: done.artifactIds, costStatus })
    this.notifyWaiters(done.id)
    return done
  }

  private finishJobError(job: MediaJobRecord, status: 'failed' | 'cancelled', error: string): MediaJobRecord {
    const nowIso = this.now().toISOString()
    const done = this.emitJob({ ...job, status, error, updatedAt: nowIso, finishedAt: nowIso })
    this.appendM0(done, status === 'cancelled' ? 'media.job_cancelled' : 'media.job_failed', { jobId: done.id, kind: done.kind, protocol: done.protocol, error })
    this.notifyWaiters(done.id)
    return done
  }

  private schedulePoll(jobId: string, target: ResolvedMediaTarget, attempt: number): void {
    if (this.closed) return
    const t = setTimeout(() => { void this.pollOnce(jobId, target, attempt) }, this.pollIntervalMs)
    t.unref?.()
    this.activeTimers.set(jobId, t)
  }

  private async pollOnce(jobId: string, target: ResolvedMediaTarget, attempt: number): Promise<void> {
    this.activeTimers.delete(jobId)
    const cur = this.deps.store.getJob(jobId), ctrl = this.activeCtrls.get(jobId)
    if (!cur || cur.status !== 'polling' || !ctrl || ctrl.signal.aborted || this.closed) return
    if (attempt >= this.maxPollAttempts) {
      this.activeCtrls.delete(jobId); this.finishJobError(cur, 'failed', '媒体生成轮询超时'); return
    }
    try {
      const adapter = DEFAULT_ADAPTERS[cur.protocol]
      if (!adapter.poll) { this.activeCtrls.delete(jobId); this.finishJobError(cur, 'failed', '适配器不支持轮询'); return }
      const res = await adapter.poll(cur, { baseUrl: target.baseUrl, apiKey: target.apiKey }, { fetchImpl: this.fetchImpl, allowPrivateHost: target.isLocal, signal: ctrl.signal })
      if (ctrl.signal.aborted || this.closed) return
      if (res.status === 'pending') { this.schedulePoll(jobId, target, attempt + 1); return }
      this.activeCtrls.delete(jobId)
      if (res.status === 'failed') { this.finishJobError(cur, 'failed', this.scrub(res.error)); return }
      const arts = this.persistArtifacts(cur, res.blobs, res.costUsd, res.unit)
      this.finishJobSuccess(cur, arts, res.costUsd, res.unit)
    } catch (err) {
      this.activeCtrls.delete(jobId)
      this.finishJobError(cur, ctrl.signal.aborted ? 'cancelled' : 'failed', this.scrub(err instanceof Error ? err.message : String(err)))
    }
  }

  async waitForJob(jobId: string, timeoutMs = 30_000): Promise<MediaJobRecord | undefined> {
    const cur = this.deps.store.getJob(jobId)
    if (!cur || (cur.status !== 'running' && cur.status !== 'polling' && cur.status !== 'queued')) return cur
    await new Promise<void>(resolveWait => {
      const set = this.waiters.get(jobId) ?? new Set()
      let timer: ReturnType<typeof setTimeout> | undefined
      const done = () => { if (timer) clearTimeout(timer); set.delete(done); resolveWait() }
      set.add(done); this.waiters.set(jobId, set)
      timer = setTimeout(done, timeoutMs); timer.unref?.()
    })
    return this.deps.store.getJob(jobId)
  }

  cancel(jobId: string): MediaJobRecord | undefined {
    const cur = this.deps.store.getJob(jobId)
    if (!cur || cur.status === 'completed' || cur.status === 'failed' || cur.status === 'cancelled') return cur
    const t = this.activeTimers.get(jobId); if (t) { clearTimeout(t); this.activeTimers.delete(jobId) }
    this.activeCtrls.get(jobId)?.abort(); this.activeCtrls.delete(jobId)
    return this.finishJobError(cur, 'cancelled', '已取消生成任务')
  }

  close(): void {
    this.closed = true
    for (const t of this.activeTimers.values()) clearTimeout(t)
    this.activeTimers.clear()
    for (const c of this.activeCtrls.values()) c.abort()
    this.activeCtrls.clear()
    for (const id of [...this.waiters.keys()]) this.notifyWaiters(id)
  }
}
