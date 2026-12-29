/** 解析回合输入中的 @media:<id> / media:<id> 引用，记录引用谱系并暴露只读绝对路径与图像块。 */
import { readFileSync } from 'node:fs'
import type { MediaBlobStore } from './media-store.ts'
import type { MediaArtifactRecord } from './types.ts'

const MEDIA_REF_RE = /(?:^|[\s,，;；(（])@?media:(med_[a-z0-9]+)/gi

export interface ResolvedMediaRef {
  readonly artifact: MediaArtifactRecord
  readonly absPath: string
}

export interface MediaTurnRefsResult {
  readonly cleanFiles: readonly string[]
  readonly resolvedRefs: readonly ResolvedMediaRef[]
  readonly promptHint?: string
  readonly imageBlocks: ReadonlyArray<{ readonly type: 'image'; readonly data: string; readonly mimeType: string }>
}

export function resolveMediaRefsInTurn(opts: {
  readonly files?: readonly string[]
  readonly text?: string
  readonly mediaStore?: MediaBlobStore
  readonly refKey: string
}): MediaTurnRefsResult {
  const rawFiles = opts.files ?? []
  if (!opts.mediaStore) return { cleanFiles: rawFiles, resolvedRefs: [], imageBlocks: [] }

  const ids = new Set<string>()
  const cleanFiles: string[] = []
  for (const raw of rawFiles) {
    const trimmed = raw.trim()
    const m = /^@?media:(med_[a-z0-9]+)$/i.exec(trimmed)
    if (m?.[1]) ids.add(m[1])
    else if (trimmed) cleanFiles.push(trimmed)
  }
  if (opts.text) {
    for (const m of opts.text.matchAll(MEDIA_REF_RE)) {
      if (m[1]) ids.add(m[1])
    }
  }

  const resolvedRefs: ResolvedMediaRef[] = []
  const imageBlocks: Array<{ readonly type: 'image'; readonly data: string; readonly mimeType: string }> = []
  for (const id of ids) {
    const absPath = opts.mediaStore.resolveMediaPath(id)
    const art = opts.mediaStore.getArtifact(id)
    if (!art || !absPath) continue
    opts.mediaStore.addRef(id, opts.refKey)
    resolvedRefs.push({ artifact: art, absPath })
    if (art.kind === 'image' && art.sizeBytes <= 8 * 1024 * 1024) {
      try {
        imageBlocks.push({ type: 'image', data: readFileSync(absPath).toString('base64'), mimeType: art.mimeType })
      } catch { /* ignore */ }
    }
  }

  const promptHint = resolvedRefs.length > 0
    ? `[引用生成素材库文件（只读，严禁尝试写入或提交至 memory/）：\n${resolvedRefs.map(r => `- @media:${r.artifact.id} (${r.artifact.kind}, ${r.artifact.mimeType}) => ${r.absPath}`).join('\n')}]`
    : undefined
  return { cleanFiles, resolvedRefs, ...(promptHint ? { promptHint } : {}), imageBlocks }
}
