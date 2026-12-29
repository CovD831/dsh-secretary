/** 媒体生成域导出与 Pi Worker `generate_media` 原生工具构建器（对齐外部 CLI /mcp 工具面）。 */
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import type { AsyncJobRunner } from './async-job-runner.ts'
import type { MediaBlobStore } from './media-store.ts'
import type { MediaKind, MediaProtocol } from './types.ts'

export { AsyncJobRunner, type MediaSubmitInput, type MediaSubmitOutcome } from './async-job-runner.ts'
export { MediaBlobStore, type MediaGcOptions, type MediaGcResult } from './media-store.ts'
export { inferMediaProtocol, resolveMediaProviderTarget, type ResolvedMediaTarget } from './provider-resolve.ts'
export { resolveMediaRefsInTurn, type MediaTurnRefsResult, type ResolvedMediaRef } from './ref-resolver.ts'
export type {
  MediaAdapterContext, MediaAdapterPollResult, MediaAdapterSubmitResult, MediaArtifactRecord,
  MediaBillingUnit, MediaBlobPayload, MediaJobRecord, MediaJobStatus, MediaKind, MediaProtocol, MediaProtocolAdapter, MediaSubmitRequest,
} from './types.ts'

export function formatMediaOutcomeText(res: Awaited<ReturnType<AsyncJobRunner['submit']>>, store?: MediaBlobStore): string {
  const payload = {
    ok: res.ok, status: res.status, ...(res.job ? { jobId: res.job.id } : {}),
    ...(res.rulingId ? { rulingId: res.rulingId } : {}), ...(res.notice ? { notice: res.notice } : {}),
    ...(res.error ? { error: res.error } : {}),
    artifacts: (res.artifacts ?? []).map(a => ({
      id: a.id, ref: `@media:${a.id}`, kind: a.kind, mimeType: a.mimeType,
      path: store?.resolveMediaPath(a.id) ?? a.blobRelPath, sizeBytes: a.sizeBytes,
    })),
  }
  return JSON.stringify(payload)
}

export function buildMediaWorkerTools(
  getRunner: () => AsyncJobRunner | undefined,
  getStore: () => MediaBlobStore | undefined,
  ctx?: { readonly taskId?: string; readonly workspaceId?: string; readonly headless?: boolean },
): ToolDefinition[] {
  return [{
    name: 'generate_media',
    label: 'Generate Media',
    description: '生成图像/视频/音频并落盘到受控素材库 (media-blobs)，返回 @media:<id> 引用及只读文件路径',
    parameters: Type.Object({
      kind: Type.Optional(Type.Union([Type.Literal('image'), Type.Literal('video'), Type.Literal('audio')])),
      prompt: Type.String({ description: '生成提示词或配音文本' }),
      providerId: Type.Optional(Type.String()),
      model: Type.Optional(Type.String()),
      protocol: Type.Optional(Type.String()),
      params: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
      wait: Type.Optional(Type.Boolean()),
    }),
    execute: async (_id, raw) => {
      const p = raw as { kind?: MediaKind; prompt: string; providerId?: string; model?: string; protocol?: MediaProtocol; params?: Record<string, unknown>; wait?: boolean }
      const runner = getRunner()
      if (!runner) return { content: [{ type: 'text', text: JSON.stringify({ ok: false, status: 'unmeasured', error: '媒体生成子系统未初始化' }) }], details: { ok: false } }
      const res = await runner.submit({
        kind: p.kind ?? 'image', prompt: p.prompt,
        ...(p.providerId ? { providerId: p.providerId } : {}), ...(p.model ? { model: p.model } : {}),
        ...(p.protocol ? { protocol: p.protocol } : {}), ...(p.params ? { params: p.params } : {}),
        ...(ctx?.taskId ? { threadId: ctx.taskId } : {}), ...(ctx?.workspaceId ? { workspaceId: ctx.workspaceId } : {}),
        ...(ctx?.headless ? { headless: true } : {}), wait: p.wait ?? true,
      })
      return { content: [{ type: 'text', text: formatMediaOutcomeText(res, getStore()) }], details: { ok: res.ok } }
    },
  }]
}
