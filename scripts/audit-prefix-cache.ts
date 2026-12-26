/** 离线 KV-Cache 前缀稳定性审计器：从 trace_provider_req 与 assistant usage 归因首处分叉。 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'

export interface PrefixDivergence {
  readonly callIndex: number
  readonly kind: 'tools_drift' | 'system_drift' | 'history_rewrite'
  readonly detail: string
  readonly input: number
  readonly cacheRead: number
  readonly prevCacheRead: number
  readonly estimatedWaste: number
}

export interface PrefixCacheAuditReport {
  readonly calls: number
  readonly totalInput: number
  readonly totalCacheRead: number
  readonly cacheHitPct: number
  readonly toolDriftCount: number
  readonly systemDriftCount: number
  readonly historyDropCount: number
  readonly estimatedWastedUncachedTokens: number
  readonly divergences: readonly PrefixDivergence[]
}

interface ProviderReqSnap {
  readonly model?: string
  readonly messageCount?: number
  readonly systemPromptChars?: number
  readonly systemHash?: string
  readonly toolNames: readonly string[]
  readonly toolsHash?: string
}

interface UsageSnap {
  readonly input: number
  readonly cacheRead: number
  readonly cacheWrite: number
  readonly output: number
}

function asReqSnap(raw: unknown): ProviderReqSnap | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const r = raw as Record<string, unknown>
  const toolNames = Array.isArray(r['toolNames']) ? r['toolNames'].filter((x): x is string => typeof x === 'string') : []
  return {
    ...(typeof r['model'] === 'string' ? { model: r['model'] } : {}),
    ...(typeof r['messageCount'] === 'number' ? { messageCount: r['messageCount'] } : {}),
    ...(typeof r['systemPromptChars'] === 'number' ? { systemPromptChars: r['systemPromptChars'] } : {}),
    ...(typeof r['systemHash'] === 'string' ? { systemHash: r['systemHash'] } : {}),
    toolNames,
    ...(typeof r['toolsHash'] === 'string' ? { toolsHash: r['toolsHash'] } : {}),
  }
}

export function auditSessionPrefixCache(jsonlText: string): PrefixCacheAuditReport {
  const pairs: Array<{ req: ProviderReqSnap; usage?: UsageSnap }> = []
  let pendingReq: ProviderReqSnap | undefined

  for (const line of jsonlText.split(/\r?\n/)) {
    if (!line.trim()) continue
    let parsed: Record<string, unknown>
    try { parsed = JSON.parse(line) as Record<string, unknown> } catch { continue }
    if (parsed['type'] === 'custom' && parsed['customType'] === 'trace_provider_req') {
      if (pendingReq) pairs.push({ req: pendingReq })
      pendingReq = asReqSnap(parsed['data'])
      continue
    }
    if (parsed['type'] === 'message') {
      const msg = parsed['message'] as Record<string, unknown> | undefined
      if (msg?.['role'] === 'assistant' && pendingReq) {
        const u = (msg['usage'] ?? {}) as Record<string, unknown>
        const usage: UsageSnap = {
          input: Number(u['input'] ?? 0) || 0,
          cacheRead: Number(u['cacheRead'] ?? 0) || 0,
          cacheWrite: Number(u['cacheWrite'] ?? 0) || 0,
          output: Number(u['output'] ?? 0) || 0,
        }
        pairs.push({ req: pendingReq, usage })
        pendingReq = undefined
      }
    }
  }
  if (pendingReq) pairs.push({ req: pendingReq })

  const divergences: PrefixDivergence[] = []
  let totalInput = 0, totalCacheRead = 0
  let toolDriftCount = 0, systemDriftCount = 0, historyDropCount = 0, estimatedWastedUncachedTokens = 0

  for (let i = 0; i < pairs.length; i += 1) {
    const cur = pairs[i]!
    const curUsage = cur.usage ?? { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 }
    totalInput += curUsage.input
    totalCacheRead += curUsage.cacheRead
    if (i === 0) continue

    const prev = pairs[i - 1]!
    const prevCacheRead = prev.usage?.cacheRead ?? 0
    const waste = Math.max(0, prevCacheRead - curUsage.cacheRead)

    const toolsChanged = (cur.req.toolsHash && prev.req.toolsHash)
      ? cur.req.toolsHash !== prev.req.toolsHash || cur.req.toolNames.join('\0') !== prev.req.toolNames.join('\0')
      : cur.req.toolNames.join('\0') !== prev.req.toolNames.join('\0')
    const systemChanged = (cur.req.systemHash && prev.req.systemHash)
      ? cur.req.systemHash !== prev.req.systemHash
      : cur.req.systemPromptChars !== prev.req.systemPromptChars

    if (toolsChanged) {
      const removed = prev.req.toolNames.filter(t => !cur.req.toolNames.includes(t))
      const added = cur.req.toolNames.filter(t => !prev.req.toolNames.includes(t))
      const detail = removed.length || added.length
        ? `tools changed (-${JSON.stringify(removed)} +${JSON.stringify(added)})`
        : `tools schema hash changed (${prev.req.toolsHash ?? 'none'} -> ${cur.req.toolsHash ?? 'none'})`
      toolDriftCount += 1
      const est = waste || Math.min(curUsage.input, 3000)
      estimatedWastedUncachedTokens += est
      divergences.push({ callIndex: i + 1, kind: 'tools_drift', detail, input: curUsage.input, cacheRead: curUsage.cacheRead, prevCacheRead, estimatedWaste: est })
      continue
    }

    if (systemChanged) {
      const detail = `system prompt drifted (${prev.req.systemHash ?? prev.req.systemPromptChars} -> ${cur.req.systemHash ?? cur.req.systemPromptChars})`
      systemDriftCount += 1
      const est = waste || curUsage.input
      estimatedWastedUncachedTokens += est
      divergences.push({ callIndex: i + 1, kind: 'system_drift', detail, input: curUsage.input, cacheRead: curUsage.cacheRead, prevCacheRead, estimatedWaste: est })
      continue
    }

    const msgShrank = cur.req.messageCount !== undefined && prev.req.messageCount !== undefined && cur.req.messageCount <= prev.req.messageCount
    const cacheDropped = prevCacheRead - curUsage.cacheRead >= 512
    if (msgShrank || cacheDropped) {
      const detail = msgShrank
        ? `messageCount non-monotonic (${prev.req.messageCount} -> ${cur.req.messageCount})`
        : `cacheRead dropped by ${prevCacheRead - curUsage.cacheRead} tokens with unchanged prefix`
      historyDropCount += 1
      estimatedWastedUncachedTokens += waste
      divergences.push({ callIndex: i + 1, kind: 'history_rewrite', detail, input: curUsage.input, cacheRead: curUsage.cacheRead, prevCacheRead, estimatedWaste: waste })
    }
  }

  const denom = totalInput + totalCacheRead
  const cacheHitPct = denom > 0 ? Math.round((totalCacheRead / denom) * 1000) / 10 : 0
  return {
    calls: pairs.length, totalInput, totalCacheRead, cacheHitPct,
    toolDriftCount, systemDriftCount, historyDropCount, estimatedWastedUncachedTokens, divergences,
  }
}

function collectJsonlFiles(target: string): string[] {
  const abs = resolve(target)
  const st = statSync(abs)
  if (st.isFile()) return [abs]
  return readdirSync(abs).filter(f => f.endsWith('.jsonl')).sort().map(f => join(abs, f))
}

if (process.argv[1] && /audit-prefix-cache\.(?:ts|mjs)$/.test(resolve(process.argv[1]))) {
  const args = process.argv.slice(2)
  const asJson = args.includes('--json')
  const target = args.find(a => !a.startsWith('-'))
  if (!target) {
    console.error('Usage: node scripts/audit-prefix-cache.ts <file-or-dir> [--json]')
    process.exit(1)
  }
  const results = collectJsonlFiles(target).map(file => ({ file, ...auditSessionPrefixCache(readFileSync(file, 'utf8')) }))
  if (asJson) {
    console.log(JSON.stringify(results.length === 1 ? results[0] : results, null, 2))
  } else {
    for (const r of results) {
      if (r.calls === 0) continue
      console.log(`${r.file} | calls=${r.calls} hit=${r.cacheHitPct}% toolDrift=${r.toolDriftCount} sysDrift=${r.systemDriftCount} histDrop=${r.historyDropCount} wasteTok=${r.estimatedWastedUncachedTokens}`)
      for (const d of r.divergences) {
        console.log(`  call#${d.callIndex} [${d.kind}] ${d.detail} (in=${d.input}, cacheRead ${d.prevCacheRead}->${d.cacheRead})`)
      }
    }
  }
}
