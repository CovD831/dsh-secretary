/** 媒体生成域共享契约：支持 P0/P1 协议族、内容寻址素材谱系与异步轮询任务。 */

export type MediaKind = 'image' | 'video' | 'audio'

export type MediaProtocol =
  | 'openai-images'
  | 'openai-videos'
  | 'openai-audio'
  | 'gemini-image'
  | 'fal-queue'

export type MediaJobStatus =
  | 'queued'
  | 'running'
  | 'polling'
  | 'completed'
  | 'failed'
  | 'blocked_prereq'
  | 'cancelled'

export type MediaBillingUnit = 'token' | 'image' | 'second' | 'unit' | 'char' | 'minute' | 'call'

export interface MediaArtifactRecord {
  readonly id: string
  readonly sha256: string
  readonly kind: MediaKind
  readonly mimeType: string
  readonly ext: string
  readonly blobRelPath: string
  readonly sizeBytes: number
  readonly title: string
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
  readonly pinned?: boolean
  readonly refs: readonly string[]
  readonly createdAt: string
  readonly lastReferencedAt?: string
}

export interface MediaJobRecord {
  readonly id: string
  readonly kind: MediaKind
  readonly protocol: MediaProtocol
  readonly providerId: string
  readonly model: string
  readonly prompt: string
  readonly status: MediaJobStatus
  readonly remoteJobId?: string
  readonly pollUrl?: string
  readonly pollMeta?: Readonly<Record<string, unknown>>
  readonly artifactIds: readonly string[]
  readonly costStatus: 'measured' | 'unmeasured'
  readonly costUsd?: number
  readonly unit?: MediaBillingUnit
  readonly notice?: string
  readonly rulingId?: string
  readonly error?: string
  readonly threadId?: string
  readonly taskId?: string
  readonly workspaceId?: string
  readonly headless?: boolean
  readonly createdAt: string
  readonly updatedAt: string
  readonly finishedAt?: string
}

export interface MediaBlobPayload {
  readonly bytes: Uint8Array
  readonly mimeType: string
  readonly ext?: string
  readonly title?: string
  readonly metadata?: Readonly<Record<string, unknown>>
}

export interface MediaSubmitRequest {
  readonly kind: MediaKind
  readonly protocol: MediaProtocol
  readonly baseUrl: string
  readonly apiKey?: string
  readonly model: string
  readonly prompt: string
  readonly params?: Readonly<Record<string, unknown>>
}

export interface MediaAdapterContext {
  readonly fetchImpl: typeof fetch
  readonly allowPrivateHost: boolean
  readonly signal: AbortSignal
}

export type MediaAdapterSubmitResult =
  | {
      readonly status: 'completed'
      readonly blobs: readonly MediaBlobPayload[]
      readonly costUsd?: number
      readonly unit?: MediaBillingUnit
      readonly rawUsage?: Readonly<Record<string, unknown>>
    }
  | {
      readonly status: 'pending'
      readonly remoteJobId: string
      readonly pollUrl?: string
      readonly pollMeta?: Readonly<Record<string, unknown>>
    }

export type MediaAdapterPollResult =
  | { readonly status: 'pending'; readonly progress?: number }
  | {
      readonly status: 'completed'
      readonly blobs: readonly MediaBlobPayload[]
      readonly costUsd?: number
      readonly unit?: MediaBillingUnit
    }
  | { readonly status: 'failed'; readonly error: string }

export interface MediaProtocolAdapter {
  readonly protocol: MediaProtocol
  submit(req: MediaSubmitRequest, ctx: MediaAdapterContext): Promise<MediaAdapterSubmitResult>
  poll?(
    job: MediaJobRecord,
    target: { readonly baseUrl: string; readonly apiKey?: string },
    ctx: MediaAdapterContext,
  ): Promise<MediaAdapterPollResult>
}
