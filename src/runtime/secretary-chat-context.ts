/** 总秘单轮多模态输入与工作区/文件上下文装配（严格保留总秘物理零执行与凭证脱敏）。 */
import { readFileSync } from 'node:fs'
import type { WorkspaceDef } from '../workspaces/types.ts'
import type { ThreadAttachmentRef } from './direct-threads/types.ts'
import { scrubSecretsFromText } from './connectors/vault.ts'
import { resolveMediaRefsInTurn, type MediaBlobStore } from './media/index.ts'
import { redactValue } from '../spine/redact.ts'
import { formatTextAttachmentsExcerpt, type AttachmentStore } from './workspace-files.ts'

export interface SecretaryChatOptions {
  readonly workspaceId?: string
  readonly files?: readonly string[]
  readonly attachmentIds?: readonly string[]
  readonly clientMsgId?: string
  readonly mode?: 'fast' | 'plan'
}

export interface SecretaryImageBlock {
  readonly type: 'image'
  readonly data: string
  readonly mimeType: string
}

export interface PreparedSecretaryTurn {
  readonly cleanText: string
  readonly promptText: string
  readonly workspaceId?: string
  readonly requestedMode?: 'fast' | 'plan'
  readonly slashMode?: 'fast' | 'plan'
  readonly images: readonly SecretaryImageBlock[]
  readonly bossMeta?: Record<string, unknown>
}

const MAX_FILES_PER_TURN = 20

function sanitizeFiles(rawFiles?: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of rawFiles ?? []) {
    if (typeof raw !== 'string') continue
    if (/[\r\n\0]/.test(raw)) throw Object.assign(new Error('引用文件路径不能包含换行或空字节'), { statusCode: 400 })
    const clean = raw.trim()
    if (!clean || seen.has(clean)) continue
    seen.add(clean)
    out.push(clean)
    if (out.length >= MAX_FILES_PER_TURN) break
  }
  return out
}

export function prepareSecretaryChatTurn(input: {
  readonly text: string
  readonly opts?: SecretaryChatOptions
  readonly workspaces: readonly WorkspaceDef[]
  readonly attachments: AttachmentStore
  readonly mediaStore?: MediaBlobStore
}): PreparedSecretaryTurn {
  const rawTrimmed = input.text.trim()
  if (!rawTrimmed) throw Object.assign(new Error('消息不能为空'), { statusCode: 400 })
  const slashMatch = /^\/(plan|fast)(?:\s+([\s\S]*))?$/i.exec(rawTrimmed)
  const slashMode = slashMatch ? (slashMatch[1]!.toLowerCase() as 'fast' | 'plan') : undefined
  const cleanText = slashMatch ? (slashMatch[2] ?? '').trim() : rawTrimmed
  const requestedMode = slashMode ?? input.opts?.mode

  const reqWs = input.opts?.workspaceId?.trim() || undefined
  const pinnedWs = reqWs ? input.workspaces.find(w => w.id === reqWs) : undefined
  if (reqWs && !pinnedWs) throw Object.assign(new Error(`未找到指定工作区：${reqWs}`), { statusCode: 400 })

  const rawFiles = sanitizeFiles(input.opts?.files)
  const mediaRefs = resolveMediaRefsInTurn({ files: rawFiles, text: cleanText, mediaStore: input.mediaStore, refKey: 'secretary' })
  const files = [...mediaRefs.cleanFiles, ...mediaRefs.resolvedRefs.map(r => `@media:${r.artifact.id}`)]
  const attIds = [...new Set((input.opts?.attachmentIds ?? []).map(s => (typeof s === 'string' ? s.trim() : '')).filter(Boolean))]
  const resolvedAtts = attIds.flatMap(aid => {
    const found = input.attachments.get(aid)
    return found ? [found] : []
  })
  const attRefs: ThreadAttachmentRef[] = resolvedAtts.map(a => input.attachments.toRef(a))
  const images: SecretaryImageBlock[] = [...resolvedAtts.filter(a => a.mimeType.startsWith('image/')).flatMap(a => {
    try { return [{ type: 'image' as const, data: readFileSync(a.path).toString('base64'), mimeType: a.mimeType }] }
    catch { return [] }
  }), ...mediaRefs.imageBlocks]
  const textExcerpt = formatTextAttachmentsExcerpt(resolvedAtts)

  const hints: string[] = []
  if (pinnedWs) hints.push(`[老板本轮指定工作区：${pinnedWs.id} (${pinnedWs.repository})]`)
  if (mediaRefs.cleanFiles.length > 0) hints.push(`[老板本轮引用文件：\n${mediaRefs.cleanFiles.map(f => `- ${f}`).join('\n')}]`)
  if (mediaRefs.promptHint) hints.push(mediaRefs.promptHint)
  if (textExcerpt) hints.push(textExcerpt)

  const rawCid = typeof input.opts?.clientMsgId === 'string' ? input.opts.clientMsgId.replace(/[^\x21-\x7e]/g, '').slice(0, 64) : ''
  const clientMsgId = rawCid || undefined
  const promptText = hints.length > 0 ? `${hints.join('\n\n')}\n\n${cleanText}` : cleanText
  const hasMeta = Boolean(pinnedWs || files.length > 0 || attRefs.length > 0 || clientMsgId || requestedMode === 'plan')
  const bossMeta = hasMeta
    ? {
        ...(pinnedWs ? { workspaceId: pinnedWs.id } : {}),
        ...(files.length > 0 ? { files } : {}),
        ...(attRefs.length > 0 ? { attachments: attRefs } : {}),
        ...(clientMsgId ? { clientMsgId } : {}),
        ...(requestedMode === 'plan' ? { brainMode: 'plan' } : {}),
      }
    : undefined

  return { cleanText, promptText, workspaceId: pinnedWs?.id, requestedMode, slashMode, images, bossMeta }
}

export function buildSecretaryErrorFeedEntry(input: {
  readonly attemptId: string; readonly at: string; readonly err: unknown; readonly secretValues?: readonly string[]
}): {
  readonly id: string; readonly at: string; readonly role: 'system'; readonly kind: 'delivery'
  readonly text: string; readonly meta: Record<string, unknown>; readonly safeError: string
} {
  const raw = input.err instanceof Error ? input.err.message : String(input.err)
  const safeError = scrubSecretsFromText(String(redactValue(raw).value), input.secretValues ?? [])
  return { id: `err-${input.attemptId}`, at: input.at, role: 'system', kind: 'delivery', text: '总秘回复中断', meta: { status: 'error', attemptId: input.attemptId, error: safeError }, safeError }
}
