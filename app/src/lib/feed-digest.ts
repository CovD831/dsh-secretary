/** 总秘主时间线净化器：连续错误回执折叠、错误人话归因与系统蜂群协议清洗（无损保留原稿）。 */
import type { FeedEntry } from '../types.ts'
import { clipSentence, formatTaskError } from './summary-cleaner.ts'

export type FeedSegment =
  | { readonly kind: 'entry'; readonly entry: FeedEntry; readonly attachedDeliveries?: readonly FeedEntry[] }
  | { readonly kind: 'error_group'; readonly groupKey: string; readonly reason: string; readonly entries: readonly FeedEntry[] }

const URL_RE = /https?:\/\/\S+/gi
const REQ_ID_RE = /\b(?:request[_-]?id|trace[_-]?id|req[_-]?id)\s*[:=]\s*[^\s,;)]+|\breq_[a-z0-9_-]{6,}\b/gi
const SWARM_PREFIX_RE = /^(?:@[a-z0-9_-]+(?:\s*\(#\d+\))?(?:\s*\[(?:done|blocked|wip)\])?\s*)+/i
const FULL_SHA_RE = /\b([0-9a-f]{7})[0-9a-f]{33}\b/gi

export function isErrorDelivery(entry: FeedEntry): boolean {
  return entry.kind === 'delivery' && String(entry.meta?.status ?? '') === 'error'
}

export function getDeliveryRawText(entry: FeedEntry): string {
  const err = typeof entry.meta?.error === 'string' ? entry.meta.error.trim() : ''
  if (err) return err
  const brief = typeof entry.meta?.brief === 'string' ? entry.meta.brief.trim() : ''
  return brief || entry.text
}

export function summarizeErrorBrief(raw: string): { readonly lead: string; readonly hasRaw: boolean } {
  const trimmed = raw.trim()
  if (!trimmed) return { lead: '任务执行失败', hasRaw: false }

  const base = formatTaskError(trimmed)
  const stripped = base
    .replace(URL_RE, '')
    .replace(REQ_ID_RE, '')
    .replace(/\(\s*\)|\[\s*\]/g, '')
    .replace(/\s{2,}/g, ' ')
    .replace(/[\s:：,;，；-]+$/, '')
    .trim()

  const lead = clipSentence(stripped || base, 110)
  return { lead, hasRaw: lead !== trimmed }
}

export function digestSecretaryFeed(entries: readonly FeedEntry[]): FeedSegment[] {
  const deliveryById = new Map<string, FeedEntry>()
  for (const e of entries) {
    if (e.kind === 'delivery') deliveryById.set(e.id, e)
  }
  const foldedIds = new Set<string>()
  const attachedByBriefId = new Map<string, FeedEntry[]>()
  for (const e of entries) {
    if (e.role !== 'secretary' || e.meta?.briefing !== true || e.meta?.fallback || !Array.isArray(e.meta?.foldsFeedIds)) continue
    const attached: FeedEntry[] = []
    for (const fid of e.meta.foldsFeedIds) {
      if (typeof fid !== 'string' || foldedIds.has(fid)) continue
      const target = deliveryById.get(fid)
      if (!target) continue
      foldedIds.add(fid)
      attached.push(target)
    }
    if (attached.length > 0) attachedByBriefId.set(e.id, attached)
  }

  const suppressedRulingIds = new Set<string>()
  for (let i = 0; i < entries.length; i += 1) {
    const cur = entries[i]!
    if (cur.role !== 'secretary' || cur.kind !== 'ruling') continue
    for (let j = i + 1; j < entries.length; j += 1) {
      const nxt = entries[j]!
      if (foldedIds.has(nxt.id) || nxt.kind === 'delivery') continue
      if (nxt.role === 'secretary' && nxt.kind === 'message') suppressedRulingIds.add(cur.id)
      break
    }
  }

  const out: FeedSegment[] = []
  let errRun: FeedEntry[] = []

  const flushErrors = () => {
    if (errRun.length === 0) return
    if (errRun.length >= 2) {
      const first = errRun[0]!
      const reasons = new Set(errRun.map(e => summarizeErrorBrief(getDeliveryRawText(e)).lead))
      const reason = reasons.size > 1 ? '多种原因' : [...reasons][0]!
      out.push({
        kind: 'error_group',
        groupKey: first.id,
        reason,
        entries: errRun,
      })
    } else {
      out.push({ kind: 'entry', entry: errRun[0]! })
    }
    errRun = []
  }

  for (const entry of entries) {
    if (foldedIds.has(entry.id) || suppressedRulingIds.has(entry.id)) continue
    if (isErrorDelivery(entry)) {
      errRun.push(entry)
    } else {
      flushErrors()
      const attached = attachedByBriefId.get(entry.id)
      out.push(attached ? { kind: 'entry', entry, attachedDeliveries: attached } : { kind: 'entry', entry })
    }
  }
  flushErrors()
  return out
}

export function cleanSystemFeedText(text: string): { readonly summary: string; readonly hasRawDetail: boolean } {
  const trimmed = text.trim()
  if (!trimmed) return { summary: '', hasRawDetail: false }

  const cleaned = trimmed
    .split(/\r?\n/)
    .map(line => line.replace(SWARM_PREFIX_RE, '').replace(FULL_SHA_RE, '$1').trim())
    .filter(Boolean)
    .join('\n')

  const summary = cleaned || trimmed
  return { summary, hasRawDetail: summary !== trimmed }
}
