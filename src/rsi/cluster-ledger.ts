/** 持久化问题簇账本：多样本去噪提炼 covers/excludes、下游修复反哺并桶/拆桶、reopened 强制升 T2。 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { ProblemCluster, ProblemClusterFeatures, ProblemRootKind } from './problem-clustering.ts'
import { routeProblemCluster, type ExperimentTier } from './tier-router.ts'

export type ClusterBucketStatus = 'observing' | 'clustered' | 'fixed' | 'reopened' | 'wontfix'

export interface ClusterSampleRef {
  readonly runId: string
  readonly at: string
  readonly ticketIds: readonly string[]
  readonly workspaces: readonly string[]
  readonly loci: readonly string[]
  readonly summary: string
  readonly refSeqs: readonly number[]
}

export interface PersistedProblemCluster {
  readonly id: string
  readonly key: string
  readonly rootKind: ProblemRootKind
  readonly category: string
  readonly point?: string
  readonly toolName?: string
  readonly status: ClusterBucketStatus
  readonly anchorSummary: string
  readonly covers: readonly string[]
  readonly excludes: readonly string[]
  readonly loci: readonly string[]
  readonly sharedLoci: readonly string[]
  readonly samples: readonly ClusterSampleRef[]
  readonly seenCount: number
  readonly distinctRuns: readonly string[]
  readonly reopenedCount: number
  readonly tier: ExperimentTier
  readonly tierReasons: readonly string[]
  readonly features: ProblemClusterFeatures
  readonly mergedInto?: string
  readonly splitFrom?: string
  readonly lastFixCommit?: string
  readonly firstSeenAt: string
  readonly updatedAt: string
}

export interface ClusterLedgerFile {
  readonly version: 1
  readonly updatedAt: string
  readonly runsRecorded: number
  readonly buckets: readonly PersistedProblemCluster[]
}

export interface IngestRunClustersInput {
  readonly runId: string
  readonly at?: string
  readonly clusters: readonly ProblemCluster[]
  readonly minSamplesForCovers?: number
}

export interface PartialResolutionSpec {
  readonly bucketId: string
  readonly excludedCondition: string
  readonly remainingSummary: string
  readonly remainingLoci?: readonly string[]
}

export interface RecordFixOutcomeInput {
  readonly fixId: string
  readonly at?: string
  readonly commit?: string
  readonly resolvedBucketIds?: readonly string[]
  readonly partialResolutions?: readonly PartialResolutionSpec[]
}

const uniq = <T>(xs: readonly T[]): T[] => [...new Set(xs)]
const HUB_SHELL_LOCUS_RE = /(?:^|[/:])(?:App\.tsx|Topbar\.tsx|layout\.css|mobile\.css|types\.ts|api\.ts|index\.ts|server\/app\.ts|http-server\.ts|secretary-host\.ts)$/i
const nonHub = (xs: readonly string[]) => xs.filter(l => !HUB_SHELL_LOCUS_RE.test(l))
const slugOf = (s: string): string =>
  s.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 56) || 'bucket'

export function emptyClusterLedger(nowIso = new Date().toISOString()): ClusterLedgerFile {
  return { version: 1, updatedAt: nowIso, runsRecorded: 0, buckets: [] }
}

export function loadClusterLedger(filePath: string): ClusterLedgerFile {
  if (!existsSync(filePath)) return emptyClusterLedger()
  const raw = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<ClusterLedgerFile>
  if (!raw || raw.version !== 1 || !Array.isArray(raw.buckets)) return emptyClusterLedger()
  return { version: 1, updatedAt: String(raw.updatedAt ?? new Date().toISOString()), runsRecorded: Number(raw.runsRecorded ?? 0), buckets: raw.buckets }
}

export function saveClusterLedger(filePath: string, ledger: ClusterLedgerFile): void {
  mkdirSync(dirname(filePath), { recursive: true })
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(tmp, `${JSON.stringify(ledger, null, 2)}\n`, 'utf8')
  renameSync(tmp, filePath)
}

function summarizeCluster(c: ProblemCluster): string {
  const locusPart = c.sharedLoci[0] ?? c.loci[0]
  const scope = c.workspaces.join(',') || 'global'
  return `[${c.rootKind}] ${c.category}${c.point ? ` @${c.point}` : ''}${c.toolName ? ` (${c.toolName})` : ''}${locusPart ? ` -> ${locusPart}` : ''} [${scope}]`
}

function matchesAnyExclude(c: ProblemCluster, excludes: readonly string[]): boolean {
  if (excludes.length === 0) return false
  const hay = `${c.key} ${c.category} ${c.point ?? ''} ${c.toolName ?? ''} ${c.loci.join(' ')} ${c.workspaces.join(' ')}`.toLowerCase()
  return excludes.some(ex => {
    const needle = ex.trim().toLowerCase()
    return needle.length > 0 && hay.includes(needle)
  })
}

function distillCovers(b: { rootKind: ProblemRootKind; category: string; point?: string; toolName?: string; loci: readonly string[]; sharedLoci: readonly string[]; samples: readonly ClusterSampleRef[] }): string[] {
  const out: string[] = [`root:${b.rootKind}`, `category:${b.category}`]
  if (b.point) out.push(`point:${b.point}`)
  if (b.toolName) out.push(`tool:${b.toolName}`)
  const locusSets = b.samples.map(s => new Set(s.loci)).filter(s => s.size > 0)
  if (locusSets.length >= 2) {
    const common = [...locusSets[0]!].filter(l => locusSets.slice(1).every(st => st.has(l)))
    for (const l of common.slice(0, 4)) out.push(`locus:${l}`)
  }
  for (const l of b.sharedLoci.slice(0, 4)) out.push(`shared:${l}`)
  return uniq(out)
}

function mergeFeatures(a: ProblemClusterFeatures, b: ProblemClusterFeatures, reopenedCount: number, sharedLociCount: number, ticketCount: number, wsCount: number): ProblemClusterFeatures {
  const safetyRank = { 'fail-open': 2, 'fail-closed': 1, neutral: 0 } as const
  const safetyDirection = safetyRank[a.safetyDirection] >= safetyRank[b.safetyDirection] ? a.safetyDirection : b.safetyDirection
  return {
    entryPointCount: Math.max(a.entryPointCount, b.entryPointCount),
    oneHopFileCount: Math.max(a.oneHopFileCount, b.oneHopFileCount),
    sharedLocusCount: Math.max(a.sharedLocusCount, b.sharedLocusCount, sharedLociCount),
    deterministicOracle: a.deterministicOracle && b.deterministicOracle,
    safetyDirection,
    distinctWorkspaces: Math.max(a.distinctWorkspaces, b.distinctWorkspaces, wsCount),
    distinctTickets: Math.max(a.distinctTickets, b.distinctTickets, ticketCount),
    distinctDays: Math.max(a.distinctDays, b.distinctDays),
    maxRetryCount: Math.max(a.maxRetryCount, b.maxRetryCount),
    explainedSymptomCount: a.explainedSymptomCount + b.explainedSymptomCount,
    ...(reopenedCount > 0 ? { reopenedCount } : {}),
    ...(a.policyProbe || b.policyProbe ? { policyProbe: true } : {}),
  }
}

/** 吸收一轮快环聚类结果：首条仅建观察锚点，多样本提炼 covers，已修桶复发自动转 reopened 并升 T2。 */
export function ingestRunClusters(ledger: ClusterLedgerFile, input: IngestRunClustersInput): ClusterLedgerFile {
  const at = input.at ?? new Date().toISOString()
  const minSamples = Math.max(2, input.minSamplesForCovers ?? 2)
  const buckets = ledger.buckets.map(b => ({ ...b }))
  const runAlreadySeen = ledger.buckets.some(b => b.distinctRuns.includes(input.runId))
  let mutated = false
  const findTarget = (c: ProblemCluster): number => {
    const active = buckets.findIndex(b => !b.mergedInto && b.key === c.key && !matchesAnyExclude(c, b.excludes))
    if (active >= 0) return active
    if (c.rootKind !== 'code-locus') return -1
    const cLoci = nonHub(c.loci), cShared = nonHub(c.sharedLoci)
    if (cLoci.length === 0 && cShared.length === 0) return -1
    return buckets.findIndex(b => {
      if (b.mergedInto || b.rootKind !== 'code-locus' || b.category !== c.category || matchesAnyExclude(c, b.excludes)) return false
      const bLoci = nonHub(b.loci), bShared = nonHub(b.sharedLoci)
      return cLoci.some(l => bLoci.includes(l) || bShared.includes(l)) || cShared.some(l => bLoci.includes(l))
    })
  }

  for (const c of input.clusters) {
    const sample: ClusterSampleRef = {
      runId: input.runId, at, ticketIds: c.ticketIds, workspaces: c.workspaces, loci: c.loci,
      summary: summarizeCluster(c), refSeqs: c.refs.map(r => r.seq),
    }
    const idx = findTarget(c)
    if (idx < 0) {
      const seenCount = Math.max(1, c.refs.length)
      const isImmediate = c.rootKind === 'contract-anomaly' || seenCount >= minSamples
      const status: ClusterBucketStatus = isImmediate ? 'clustered' : 'observing'
      const routed = routeProblemCluster(c.features)
      const baseId = `cl-${slugOf(c.key)}`
      let id = baseId
      let suffix = 2
      while (buckets.some(b => b.id === id)) id = `${baseId}-${suffix++}`
      const samples = [sample]
      buckets.push({
        id, key: c.key, rootKind: c.rootKind, category: c.category,
        ...(c.point ? { point: c.point } : {}), ...(c.toolName ? { toolName: c.toolName } : {}),
        status, anchorSummary: sample.summary,
        covers: isImmediate ? distillCovers({ ...c, samples }) : [],
        excludes: [], loci: [...c.loci], sharedLoci: [...c.sharedLoci], samples, seenCount,
        distinctRuns: [input.runId], reopenedCount: 0, tier: routed.tier, tierReasons: routed.reasons,
        features: c.features, firstSeenAt: at, updatedAt: at,
      })
      mutated = true
      continue
    }

    const cur = buckets[idx]!
    if (cur.distinctRuns.includes(input.runId)) continue
    mutated = true
    const samples = [...cur.samples, sample].slice(-20)
    const distinctRuns = uniq([...cur.distinctRuns, input.runId])
    const seenCount = cur.seenCount + Math.max(1, c.refs.length)
    const loci = uniq([...cur.loci, ...c.loci]).sort()
    const sharedLoci = uniq([...cur.sharedLoci, ...c.sharedLoci]).sort()
    const allTickets = uniq(samples.flatMap(s => s.ticketIds))
    const allWs = uniq(samples.flatMap(s => s.workspaces))
    const wasFixed = cur.status === 'fixed'
    const reopenedCount = cur.reopenedCount + (wasFixed ? 1 : 0)
    const status: ClusterBucketStatus = wasFixed || cur.status === 'reopened' ? 'reopened'
      : (seenCount >= minSamples || distinctRuns.length >= minSamples || cur.rootKind === 'contract-anomaly') ? 'clustered' : 'observing'
    const features = mergeFeatures(cur.features, c.features, reopenedCount, sharedLoci.length, allTickets.length, allWs.length)
    const routed = routeProblemCluster(features)
    const covers = status === 'observing' ? cur.covers : uniq([...cur.covers, ...distillCovers({ ...cur, loci, sharedLoci, samples })])
    buckets[idx] = {
      ...cur, status, covers, loci, sharedLoci, samples, seenCount, distinctRuns, reopenedCount,
      tier: routed.tier, tierReasons: routed.reasons, features, updatedAt: at,
    }
  }

  const nextRunsRecorded = (!mutated && runAlreadySeen) ? ledger.runsRecorded : ledger.runsRecorded + 1
  return { version: 1, updatedAt: mutated || !runAlreadySeen ? at : ledger.updatedAt, runsRecorded: nextRunsRecorded, buckets }
}

/** 下游修复结果反哺上游账本：一修消多桶自动并桶，只消一半自动拆桶、补 excludes 并升 T2。 */
export function recordFixOutcome(ledger: ClusterLedgerFile, input: RecordFixOutcomeInput): ClusterLedgerFile {
  const at = input.at ?? new Date().toISOString()
  const buckets = ledger.buckets.map(b => ({ ...b }))
  const resolvedIds = uniq(input.resolvedBucketIds ?? []).filter(id => buckets.some(b => b.id === id && !b.mergedInto))

  if (resolvedIds.length >= 1) {
    const primaryIdx = buckets.findIndex(b => b.id === resolvedIds[0])
    let primary = buckets[primaryIdx]!
    for (const secId of resolvedIds.slice(1)) {
      const secIdx = buckets.findIndex(b => b.id === secId)
      if (secIdx < 0) continue
      const sec = buckets[secIdx]!
      primary = {
        ...primary,
        covers: uniq([...primary.covers, ...sec.covers]),
        loci: uniq([...primary.loci, ...sec.loci]).sort(),
        sharedLoci: uniq([...primary.sharedLoci, ...sec.sharedLoci]).sort(),
        samples: [...primary.samples, ...sec.samples].slice(-20),
        distinctRuns: uniq([...primary.distinctRuns, ...sec.distinctRuns]),
        seenCount: primary.seenCount + sec.seenCount,
      }
      buckets[secIdx] = { ...sec, status: 'fixed', mergedInto: primary.id, ...(input.commit ? { lastFixCommit: input.commit } : {}), updatedAt: at }
    }
    buckets[primaryIdx] = { ...primary, status: 'fixed', ...(input.commit ? { lastFixCommit: input.commit } : {}), updatedAt: at }
  }

  for (const part of input.partialResolutions ?? []) {
    const idx = buckets.findIndex(b => b.id === part.bucketId && !b.mergedInto)
    if (idx < 0) continue
    const cur = buckets[idx]!
    const excl = part.excludedCondition.trim()
    buckets[idx] = {
      ...cur,
      status: 'fixed',
      excludes: excl ? uniq([...cur.excludes, excl]) : cur.excludes,
      ...(input.commit ? { lastFixCommit: input.commit } : {}),
      updatedAt: at,
    }
    const reopenedCount = cur.reopenedCount + 1
    const splitFeatures: ProblemClusterFeatures = { ...cur.features, reopenedCount }
    const routed = routeProblemCluster(splitFeatures)
    const splitId = `${cur.id}-split-${buckets.filter(b => b.splitFrom === cur.id).length + 1}`
    buckets.push({
      ...cur,
      id: splitId,
      key: `${cur.key}::${slugOf(excl || part.remainingSummary)}`,
      status: 'reopened',
      anchorSummary: part.remainingSummary,
      covers: uniq([...cur.covers, ...(excl ? [`only:${excl}`] : [])]),
      excludes: [],
      loci: part.remainingLoci?.length ? [...part.remainingLoci] : cur.loci,
      reopenedCount,
      tier: routed.tier,
      tierReasons: routed.reasons,
      features: splitFeatures,
      splitFrom: cur.id,
      firstSeenAt: at,
      updatedAt: at,
    })
  }

  return { ...ledger, updatedAt: at, buckets }
}

/** 渲染可读的《根因分诊单》（按 T2 → Human Spec → T0/T1 → Observing 分组）。 */
export function formatTriageMarkdown(ledger: ClusterLedgerFile): string {
  const active = ledger.buckets.filter(b => !b.mergedInto && b.status !== 'fixed' && b.status !== 'wontfix')
  const t2 = active.filter(b => b.status !== 'observing' && b.tier === 'T2_heavy_causal')
  const spec = active.filter(b => b.status !== 'observing' && b.tier === 'human_spec_ruling')
  const fast = active.filter(b => b.status !== 'observing' && (b.tier === 'T0_direct_autofix' || b.tier === 'T1_light_single_pass'))
  const guard = active.filter(b => b.status !== 'observing' && b.tier === 'observe_guardrail')
  const obs = active.filter(b => b.status === 'observing')
  const row = (b: PersistedProblemCluster) =>
    `- \`${b.id}\` [${b.status} | seen=${b.seenCount} | runs=${b.distinctRuns.length}${b.reopenedCount ? ` | reopened=${b.reopenedCount}` : ''}] ${b.anchorSummary}`
    + (b.covers.length ? `\n  - covers: ${b.covers.join(', ')}` : '')
    + (b.excludes.length ? `\n  - excludes: ${b.excludes.join(', ')}` : '')
    + `\n  - route: ${b.tier} (${b.tierReasons.join(', ')})`
  return [
    `# 问题簇分诊单（累计采集 ${ledger.runsRecorded} 轮 · 活跃 ${active.length} 簇）`,
    '',
    `## 1. T2 必走双会话门禁反实验（${t2.length}）`,
    ...(t2.length ? t2.map(row) : ['- （无）']),
    '',
    `## 2. Human Spec 需老板定规矩（${spec.length}）`,
    ...(spec.length ? spec.map(row) : ['- （无）']),
    '',
    `## 3. T0/T1 可隔离快修（${fast.length}）`,
    ...(fast.length ? fast.map(row) : ['- （无）']),
    '',
    `## 4. Observing 单次观察池（${obs.length} · 严禁立刻改代码）`,
    ...(obs.length ? obs.map(row) : ['- （无）']),
    ...(guard.length ? ['', `## 5. 安全门正常拦截（${guard.length} · 严禁放宽红线）`, ...guard.map(row)] : []),
  ].join('\n')
}
