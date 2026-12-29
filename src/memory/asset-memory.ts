/** 资产关联 M3 记忆标脏、跨 Harness 非侵入前置注入与外部工位摘要做梦闭环。 */
import { randomUUID } from 'node:crypto'
import type { SpineAppender } from '../spine/types.ts'
import { listMemoryPages } from './codec.ts'
import {
  loadPersistedDirectM3State, loadPersistedM1State, normM1Statement, normM1Topic,
  recordDreamBatchUsage, resolveKnownWorkspaceKey, shouldDropGlobalCrossLayerLeak,
} from './dreamer-helpers.ts'
import type { DreamExtractorFn, DreamKnownWorkspace } from './dreamer-llm.ts'
import type { MemoryFtsIndex } from './fts-index.ts'
import { loadWorkspacePitfallNotes } from './lifecycle.ts'
import { MEMORY_TRUTH_HIERARCHY_NOTICE, type PersistentBotMemoryPolicy } from './policy.ts'
import { isEntryActiveAt } from './recall.ts'
import type { SessionWindowSlice } from './session-window.ts'
import type { FactPage, MemoryScope } from './types.ts'
import type { MemoryWriter } from './writer.ts'

const safeSlug = (raw?: string, fb = 'dream-notes'): string =>
  (raw ?? '').trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64) || fb

function matchesAssetScope(scope: MemoryScope, assetId: string): boolean {
  const norm = assetId.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '_')
  return scope === `asset:${assetId.trim()}` || scope === `asset:${norm}`
}

export async function markAssetMemoriesStale(input: {
  readonly memory: MemoryWriter; readonly ftsIndex?: MemoryFtsIndex; readonly appender: SpineAppender
  readonly assetId: string; readonly action: 'deleted' | 'rebound'; readonly detail?: string; readonly now?: () => Date
}): Promise<{ readonly count: number; readonly tombstonedIds: readonly string[]; readonly attentionCreated: boolean }> {
  const now = (input.now ?? (() => new Date()))(), nowMs = now.getTime(), nowIso = now.toISOString()
  const pages = await input.memory.lock.run(() => listMemoryPages(input.memory.dir, ['m3'])).catch(() => [])
  const hits: Array<{ workspaceKey: string; slug: string; id: string }> = []
  for (const { relPath, page } of pages) {
    if (page.layer !== 'm3') continue
    const parts = relPath.split('/'), wsKey = parts[1], slug = parts[2]?.replace(/\.md$/, '')
    if (!wsKey || !slug) continue
    for (const entry of (page as FactPage).entries) {
      if (isEntryActiveAt(entry, nowMs) && matchesAssetScope(entry.scope, input.assetId)) {
        hits.push({ workspaceKey: wsKey, slug, id: entry.id })
      }
    }
  }
  if (hits.length === 0) return { count: 0, tombstonedIds: [], attentionCreated: false }
  const sourceRef = input.appender.append({
    id: `mem:asset-stale:${input.assetId}:${randomUUID().slice(0, 8)}`, at: nowIso, stream: 'memory:asset',
    type: 'memory.asset.stale', source: { kind: 'system', ref: 'asset-lifecycle' }, evidence: [], taint: 'trusted',
    payload: { assetId: input.assetId, action: input.action, count: hits.length, ...(input.detail ? { detail: input.detail } : {}) },
  })
  const tombstonedIds: string[] = []
  if (input.action === 'deleted') {
    for (const h of hits) {
      try {
        await input.memory.tombstone({ target: { layer: 'm3', workspaceKey: h.workspaceKey, slug: h.slug }, entryId: h.id, sourceRef, author: 'asset-lifecycle', reason: '资产已删除，自动归档' })
        tombstonedIds.push(h.id)
      } catch { /* ignore already tombstoned */ }
    }
    if (tombstonedIds.length > 0) await input.ftsIndex?.rebuild().catch(() => undefined)
    await input.memory.upsertAttention({
      kind: 'verification', sourceRefs: [sourceRef], delaySeen: 1, seenCount: 1,
      question: `资产 ${input.assetId} 已删除，已自动归档 ${tombstonedIds.length} 条关联记忆（如有迁移请复核）。`,
    }, 'asset-lifecycle').catch(() => undefined)
    return { count: hits.length, tombstonedIds, attentionCreated: true }
  }
  await input.memory.upsertAttention({
    kind: 'verification', sourceRefs: [sourceRef], delaySeen: 1, seenCount: 1, conflictingEntryIds: hits.map(h => h.id),
    question: `资产 ${input.assetId} 已换绑或变更，${hits.length} 条关联记忆待核验${input.detail ? `（${input.detail}）` : ''}。`,
  }, 'asset-lifecycle').catch(() => undefined)
  return { count: hits.length, tombstonedIds: [], attentionCreated: true }
}

/** 生成 ≤800 字的外部 CLI 运行前内存注入块（真源裁决序 + 活跃 M3），绝不修改工作区磁盘 AGENTS/CLAUDE.md。 */
export async function buildExternalMemoryPreface(input: {
  readonly memoryDir?: string; readonly workspaceId?: string; readonly maxChars?: number
}): Promise<string> {
  const maxChars = Math.max(200, input.maxChars ?? 800)
  const parts: string[] = [MEMORY_TRUTH_HIERARCHY_NOTICE]
  let used = parts[0]!.length
  const wsId = input.workspaceId?.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '')
  if (input.memoryDir && wsId) {
    const notes = await loadWorkspacePitfallNotes(input.memoryDir, wsId).catch(() => [])
    if (notes.length > 0 && used + 18 < maxChars) {
      parts.push('[工作区历史经验 M3]')
      used += 18
      for (const n of notes.slice(0, 6)) {
        const line = `- ${n.content.replace(/\s+/g, ' ').trim().slice(0, 140)}`
        if (used + line.length + 2 > maxChars) break
        parts.push(line)
        used += line.length + 1
      }
    }
  }
  const joined = parts.join('\n')
  return joined.length <= maxChars ? joined : `${joined.slice(0, maxChars - 1)}…`
}

/** 将外部直连工位（Codex/Claude/ACP）单轮真实问答异步提炼入 Dreamer（仅写 inferred，绝不覆写 user_direct）。 */
export async function ingestExternalTurnToDreamer(input: {
  readonly memory: MemoryWriter; readonly appender: SpineAppender; readonly ftsIndex: MemoryFtsIndex
  readonly policy: PersistentBotMemoryPolicy; readonly extractFn?: DreamExtractorFn
  readonly knownWorkspaces?: readonly DreamKnownWorkspace[]; readonly sessionId: string
  readonly workspaceId?: string; readonly harness: string; readonly prompt: string
  readonly assistantText: string; readonly toolSummaries?: readonly string[]
  readonly onUpdated?: (modifiedIds: readonly string[]) => void; readonly now?: () => Date
}): Promise<{ readonly accepted: number; readonly conflicted: number }> {
  const pText = input.prompt.trim(), aText = input.assistantText.trim()
  if (!input.extractFn || (!pText && !aText)) return { accepted: 0, conflicted: 0 }
  const nowIso = (input.now ?? (() => new Date()))().toISOString()
  const toolLine = input.toolSummaries?.length ? `\n[tools: ${input.toolSummaries.slice(0, 6).join('; ')}]` : ''
  const assistantBody = `${aText}${toolLine}`.trim()
  const lines = [
    ...(pText ? [{ seq: 1, at: nowIso, role: 'boss' as const, text: pText.slice(0, 3500), taint: 'trusted' as const }] : []),
    ...(assistantBody ? [{ seq: 2, at: nowIso, role: 'assistant' as const, text: assistantBody.slice(0, 4500), taint: 'trusted' as const }] : []),
  ]
  const slice: SessionWindowSlice = {
    sessionId: `${input.harness}:${input.sessionId}`, fromSeq: lines[0]!.seq, throughSeq: lines[lines.length - 1]!.seq,
    lines, totalChars: lines.reduce((n, l) => n + l.text.length, 0), hasMore: false,
  }
  const outcome = await input.extractFn({ sessionId: slice.sessionId, slice, ...(input.knownWorkspaces?.length ? { knownWorkspaces: input.knownWorkspaces } : {}) })
  if (!outcome.ok || outcome.candidates.length === 0) return { accepted: 0, conflicted: 0 }
  recordDreamBatchUsage(input.appender, slice.sessionId, slice, outcome, nowIso)
  const batchRef = input.appender.append({
    id: `mem:ext-dream:${randomUUID().slice(0, 10)}`, at: nowIso, stream: 'memory:dream',
    type: 'memory.dream.batch', source: { kind: 'system', ref: 'dreamer' }, evidence: [], taint: 'trusted',
    payload: { sessionId: slice.sessionId, trigger: 'ticket_end', fromSeq: slice.fromSeq, throughSeq: slice.throughSeq, model: outcome.model, extracted: outcome.candidates.length },
  })
  const bySeq = new Map(lines.map(l => [l.seq, l])), persistedM1 = await loadPersistedM1State(input.memory.dir)
  const directM3 = await loadPersistedDirectM3State(input.memory.dir), modifiedIds: string[] = []
  let accepted = 0, conflicted = 0
  for (const cand of outcome.candidates.slice(0, 6)) {
    const line = bySeq.get(cand.sourceSeq), quote = cand.verbatimQuote.trim()
    if (!line || quote.length < 4 || !line.text.includes(quote)) continue
    const wsKey = cand.layer === 'm3' && (input.knownWorkspaces?.length || input.workspaceId) ? resolveKnownWorkspaceKey(cand.workspaceKey, input.workspaceId, input.knownWorkspaces) : undefined
    const effectiveLayer = cand.layer === 'm3' && input.knownWorkspaces?.length && !wsKey ? 'm1' : cand.layer
    if (effectiveLayer === 'm3' && !wsKey) continue
    if (shouldDropGlobalCrossLayerLeak(cand, effectiveLayer, line.at, directM3, input.knownWorkspaces)) continue
    if (!input.policy.writableLayers.includes(effectiveLayer)) continue
    if (effectiveLayer === 'm1' && cand.topicKey?.trim() && persistedM1.statements.has(normM1Statement(cand.statement))) continue
    const topicKey = cand.topicKey?.trim() || undefined
    if (effectiveLayer === 'm1' && topicKey) persistedM1.topicCounts.set(normM1Topic(topicKey), (persistedM1.topicCounts.get(normM1Topic(topicKey)) ?? 0) + 1)
    const res = await input.memory.propose({
      layer: effectiveLayer, scope: effectiveLayer === 'm3' ? `workspace:${wsKey}` : 'global',
      ...(effectiveLayer === 'm1' ? { slug: safeSlug(cand.slug ?? topicKey) } : effectiveLayer === 'm3' ? { workspaceKey: wsKey, slug: safeSlug(cand.slug ?? topicKey, 'pitfalls') } : {}),
      statement: cand.statement, sourceType: 'inference', sourceRef: batchRef, author: 'consolidator', taint: 'clean',
      resident: false, verbatimQuote: quote, evidenceText: line.text, observedAt: nowIso,
      ...(topicKey ? { topicKey } : {}), ...(effectiveLayer === 'm2' && cand.m2Kind ? { m2Kind: cand.m2Kind } : {}),
      ...(cand.importance !== undefined ? { importance: cand.importance } : {}), ...(cand.triggerKeys?.length ? { triggerKeys: { primary: cand.triggerKeys } } : {}),
    })
    if (res.kind === 'accepted') { accepted += 1; modifiedIds.push(res.entry.id, ...res.supersededIds) }
    else if (res.kind === 'conflict') conflicted += 1
  }
  if (accepted > 0) { await input.ftsIndex.rebuild().catch(() => undefined); input.onUpdated?.(modifiedIds) }
  return { accepted, conflicted }
}
