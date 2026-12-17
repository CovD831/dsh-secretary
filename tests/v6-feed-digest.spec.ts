import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { cleanSystemFeedText, digestSecretaryFeed, summarizeErrorBrief } from '../app/src/lib/feed-digest.ts'
import type { FeedEntry } from '../app/src/types.ts'

function errDelivery(id: string, threadId: string, brief: string): FeedEntry {
  return {
    id,
    at: '2026-12-17T10:00:00.000Z',
    role: 'system',
    kind: 'delivery',
    text: brief,
    meta: { threadId, threadTitle: `工位 ${threadId}`, status: 'error', brief },
  }
}

describe('v6 feed digest & secretary feed purification', () => {
  const raw503 =
    'POST https://relay.distributor.internal/v1/messages failed (503) request_id=req_99887766aabb: {"error":{"message":"No available channel for model claude-sonnet-4"}}'

  it('collapses 4 consecutive 503 error deliveries into 1 error_group with stable groupKey and lossless entries', () => {
    const entries: FeedEntry[] = [
      errDelivery('e-1', 'th-1', raw503),
      errDelivery('e-2', 'th-2', raw503),
      errDelivery('e-3', 'th-3', raw503),
      errDelivery('e-4', 'th-4', raw503),
    ]
    const segs = digestSecretaryFeed(entries)
    expect(segs).toHaveLength(1)
    const grp = segs[0]!
    expect(grp.kind).toBe('error_group')
    if (grp.kind === 'error_group') {
      expect(grp.groupKey).toBe('e-1')
      expect(grp.entries).toHaveLength(4)
      expect(grp.entries.map(e => e.id)).toEqual(['e-1', 'e-2', 'e-3', 'e-4'])
      expect(grp.reason).toContain('503')
      expect(grp.reason).not.toContain('relay.distributor.internal')
      expect(grp.reason).not.toContain('req_99887766aabb')
    }
  })

  it('preserves exact same groupKey when appending a 5th consecutive error', () => {
    const base: FeedEntry[] = [
      errDelivery('e-1', 'th-1', raw503),
      errDelivery('e-2', 'th-2', raw503),
      errDelivery('e-3', 'th-3', raw503),
      errDelivery('e-4', 'th-4', raw503),
    ]
    const segsBefore = digestSecretaryFeed(base)
    const segsAfter = digestSecretaryFeed([...base, errDelivery('e-5', 'th-5', raw503)])
    expect(segsBefore[0]?.kind).toBe('error_group')
    expect(segsAfter[0]?.kind).toBe('error_group')
    if (segsBefore[0]?.kind === 'error_group' && segsAfter[0]?.kind === 'error_group') {
      expect(segsAfter[0].groupKey).toBe(segsBefore[0].groupKey)
      expect(segsAfter[0].groupKey).toBe('e-1')
      expect(segsAfter[0].entries).toHaveLength(5)
    }
  })

  it('splits two error groups when interleaved by a boss message', () => {
    const entries: FeedEntry[] = [
      errDelivery('e-1', 'th-1', raw503),
      errDelivery('e-2', 'th-2', raw503),
      { id: 'boss-1', at: '2026-12-17T10:01:00.000Z', role: 'boss', kind: 'message', text: '继续重试' },
      errDelivery('e-3', 'th-3', raw503),
      errDelivery('e-4', 'th-4', raw503),
    ]
    const segs = digestSecretaryFeed(entries)
    expect(segs.map(s => s.kind)).toEqual(['error_group', 'entry', 'error_group'])
    if (segs[0]?.kind === 'error_group' && segs[2]?.kind === 'error_group') {
      expect(segs[0].groupKey).toBe('e-1')
      expect(segs[2].groupKey).toBe('e-3')
    }
  })

  it('summarizes raw error without URL or request-id and flags hasRaw', () => {
    const res = summarizeErrorBrief(raw503)
    expect(res.hasRaw).toBe(true)
    expect(res.lead).toContain('503')
    expect(res.lead).not.toContain('https://')
    expect(res.lead).not.toContain('req_99887766aabb')
  })

  it('cleans swarm protocol prefixes and 40-char commit SHAs while keeping hasRawDetail true', () => {
    const raw = '@coordinator [done] @reviewer (#4) 已合入修复 (commit 1234567890abcdef1234567890abcdef12345678)'
    const cleaned = cleanSystemFeedText(raw)
    expect(cleaned.hasRawDetail).toBe(true)
    expect(cleaned.summary).toBe('已合入修复 (commit 1234567)')
  })

  it('labels group reason as "多种原因" when consecutive error deliveries have distinct normalized reasons', () => {
    const entries: FeedEntry[] = [
      errDelivery('e-1', 'th-1', raw503),
      errDelivery('e-2', 'th-2', 'POST https://api.example.com/v1/messages failed (429) rate limit exceeded'),
    ]
    const segs = digestSecretaryFeed(entries)
    expect(segs).toHaveLength(1)
    expect(segs[0]?.kind).toBe('error_group')
    if (segs[0]?.kind === 'error_group') {
      expect(segs[0].reason).toBe('多种原因')
      expect(segs[0].entries).toHaveLength(2)
    }
  })

  it('guards SecretaryFeed.tsx so PlanAnnotator is restricted to secretary message entries only', () => {
    const src = readFileSync(join(process.cwd(), 'app/src/components/timeline/SecretaryFeed.tsx'), 'utf8')
    expect(src).toMatch(/entry\.role\s*===\s*'secretary'\s*&&\s*entry\.kind\s*===\s*'message'/)
    expect(src).not.toMatch(/style=\{\{/)
  })
})
