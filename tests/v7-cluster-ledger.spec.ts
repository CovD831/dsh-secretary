import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  buildWorkspaceOneHopGraph,
  clusterProblemEvents,
  emptyClusterLedger,
  formatTriageMarkdown,
  ingestRunClusters,
  loadClusterLedger,
  recordFixOutcome,
  routeProblemCluster,
  saveClusterLedger,
  type ProblemClusterFeatures,
} from '../src/rsi/index.ts'
import type { SpineEnvelope } from '../src/spine/types.ts'

const temps: string[] = []
const mkTmp = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  temps.push(dir)
  return dir
}
afterEach(() => {
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true })
})

const mkEv = (seq: number, ticketId: string, type: SpineEnvelope['type'], payload: Record<string, unknown>): SpineEnvelope => ({
  v: 1, seq, id: `ev-${seq}`, at: '2026-12-18T10:00:00Z', stream: `ticket:${ticketId}`, type,
  source: { kind: 'system', ref: 'test' }, evidence: [], taint: 'trusted', payload: { ticketId, ...payload },
})

describe('M1 continuous polish infrastructure: hub-filtered 1-hop, reopened T2 escalation, persistent cluster ledger', () => {
  it('filters out types/index barrels and high fan-in hub files to prevent Hub Explosion false merges', async () => {
    const repo = mkTmp('m1-hub-')
    mkdirSync(join(repo, 'src'), { recursive: true })
    writeFileSync(join(repo, 'src/types.ts'), 'export interface Shared { id: string }\n')
    writeFileSync(join(repo, 'src/hub-util.ts'), 'export const fmt = (s: string) => s.trim()\n')
    writeFileSync(join(repo, 'src/focused-core.ts'), 'export const calc = (n: number) => n + 1\n')
    for (let i = 0; i < 9; i += 1) {
      writeFileSync(join(repo, `src/caller-${i}.ts`), `import { fmt } from './hub-util.ts'\nimport type { Shared } from './types.ts'\nexport const c${i} = (s: Shared) => fmt(s.id)\n`)
    }
    writeFileSync(join(repo, 'src/route-a.ts'), "import { calc } from './focused-core.ts'\nexport const a = calc\n")
    writeFileSync(join(repo, 'src/route-b.ts'), "import { calc } from './focused-core.ts'\nexport const b = calc\n")

    const graph = await buildWorkspaceOneHopGraph({ app: repo })
    expect(graph['app:src/caller-0.ts']).toBeUndefined()
    expect(graph['app:src/route-a.ts']).toEqual(['app:src/focused-core.ts'])
    expect(graph['app:src/route-b.ts']).toEqual(['app:src/focused-core.ts'])

    const events: SpineEnvelope[] = [
      mkEv(1, 't-hub-0', 'workspace.provisioned', { workspace: 'app' }),
      mkEv(2, 't-hub-0', 'gate.evaluated', { point: 'verify.rerun', verdict: { kind: 'deny', blockers: ['caller-0 err'] }, declaredPaths: ['src/caller-0.ts'] }),
      mkEv(3, 't-hub-1', 'workspace.provisioned', { workspace: 'app' }),
      mkEv(4, 't-hub-1', 'gate.evaluated', { point: 'verify.rerun', verdict: { kind: 'deny', blockers: ['caller-1 err'] }, declaredPaths: ['src/caller-1.ts'] }),
      mkEv(5, 't-foc-a', 'workspace.provisioned', { workspace: 'app' }),
      mkEv(6, 't-foc-a', 'gate.evaluated', { point: 'verify.rerun', verdict: { kind: 'deny', blockers: ['route-a err'] }, declaredPaths: ['src/route-a.ts'] }),
      mkEv(7, 't-foc-b', 'workspace.provisioned', { workspace: 'app' }),
      mkEv(8, 't-foc-b', 'gate.evaluated', { point: 'verify.rerun', verdict: { kind: 'deny', blockers: ['route-b err'] }, declaredPaths: ['src/route-b.ts'] }),
    ]
    const clusters = clusterProblemEvents(events, { mode: 'e2e', oneHopGraph: graph })
    expect(clusters.find(c => c.key === 'code-locus:app:src/caller-0.ts')?.ticketIds).toEqual(['t-hub-0'])
    expect(clusters.find(c => c.key === 'code-locus:app:src/caller-1.ts')?.ticketIds).toEqual(['t-hub-1'])
    expect(clusters.find(c => c.key === 'code-locus:app:src/focused-core.ts')?.ticketIds).toEqual(['t-foc-a', 't-foc-b'])
  })

  it('escalates reopened clusters directly to T2_heavy_causal even when originally eligible for T0_direct_autofix', () => {
    const baseT0: ProblemClusterFeatures = {
      entryPointCount: 1, oneHopFileCount: 1, sharedLocusCount: 0,
      deterministicOracle: true, safetyDirection: 'fail-closed',
      distinctWorkspaces: 1, distinctTickets: 1, distinctDays: 1,
      maxRetryCount: 1, explainedSymptomCount: 0,
    }
    expect(routeProblemCluster(baseT0).tier).toBe('T0_direct_autofix')
    const reopened = routeProblemCluster({ ...baseT0, reopenedCount: 1 })
    expect(reopened.tier).toBe('T2_heavy_causal')
    expect(reopened.escalateFromFastLane).toBe(true)
    expect(reopened.reasons).toContain('reopened(1)>=1')
  })

  it('tracks observing -> clustered (covers) -> auto-merge on fix -> reopened (T2) -> partial split (excludes) with disk persistence', () => {
    const ev1: SpineEnvelope[] = [
      mkEv(1, 't1', 'workspace.provisioned', { workspace: 'dsh' }),
      mkEv(2, 't1', 'worker.tool_blocked', { toolName: 'ls', reason: '只读任务禁止访问工作区外路径', workspace: 'dsh' }),
    ]
    const ev2: SpineEnvelope[] = [
      mkEv(10, 't2', 'workspace.provisioned', { workspace: 'dsh' }),
      mkEv(11, 't2', 'worker.tool_blocked', { toolName: 'find', reason: '只读任务禁止访问工作区外路径', workspace: 'dsh' }),
    ]
    const c1 = clusterProblemEvents(ev1, { mode: 'e2e', minSeen: 1, minDistinctDays: 1 })
    const c2 = clusterProblemEvents(ev2, { mode: 'e2e', minSeen: 1, minDistinctDays: 1 })

    // Run 1: single sample stays observing with empty covers
    let ledger = ingestRunClusters(emptyClusterLedger('2026-12-18T10:00:00Z'), { runId: 'run-1', at: '2026-12-18T10:01:00Z', clusters: c1 })
    expect(ledger.buckets).toHaveLength(1)
    expect(ledger.buckets[0]!.status).toBe('observing')
    expect(ledger.buckets[0]!.covers).toEqual([])
    const anchor1 = ledger.buckets[0]!.anchorSummary

    // Run 2: second sample on same bucket promotes to clustered & distills covers while preserving anchor
    ledger = ingestRunClusters(ledger, { runId: 'run-2', at: '2026-12-18T10:02:00Z', clusters: c1 })
    expect(ledger.buckets[0]!.status).toBe('clustered')
    expect(ledger.buckets[0]!.anchorSummary).toBe(anchor1)
    expect(ledger.buckets[0]!.covers).toContain('category:worker.tool_blocked')

    // Ingest sibling bucket c2, then record single fix resolving BOTH -> auto-merge
    ledger = ingestRunClusters(ledger, { runId: 'run-2b', at: '2026-12-18T10:03:00Z', clusters: c2 })
    expect(ledger.buckets).toHaveLength(2)
    const [b1, b2] = ledger.buckets
    ledger = recordFixOutcome(ledger, { fixId: 'fix-1', at: '2026-12-18T10:04:00Z', commit: 'abc1234', resolvedBucketIds: [b1!.id, b2!.id] })
    expect(ledger.buckets[0]!.status).toBe('fixed')
    expect(ledger.buckets[1]!.mergedInto).toBe(b1!.id)

    // Run 3: same symptom returns after fix -> automatically reopens & escalates to T2_heavy_causal
    ledger = ingestRunClusters(ledger, { runId: 'run-3', at: '2026-12-18T10:05:00Z', clusters: c1 })
    expect(ledger.buckets[0]!.status).toBe('reopened')
    expect(ledger.buckets[0]!.reopenedCount).toBe(1)
    expect(ledger.buckets[0]!.tier).toBe('T2_heavy_causal')

    // Partial fix splits bucket and writes excludes; new matching sample respects excludes and won't merge into fixed half
    ledger = recordFixOutcome(ledger, {
      fixId: 'fix-2', at: '2026-12-18T10:06:00Z',
      partialResolutions: [{ bucketId: b1!.id, excludedCondition: 'tool-blocked:ls', remainingSummary: '跨工作区漏传 workspace 导致 ls 越界' }],
    })
    const fixedOrig = ledger.buckets.find(b => b.id === b1!.id)!
    const splitChild = ledger.buckets.find(b => b.splitFrom === b1!.id)!
    expect(fixedOrig.excludes).toContain('tool-blocked:ls')
    expect(splitChild.status).toBe('reopened')
    expect(splitChild.tier).toBe('T2_heavy_causal')

    const ledgerPath = join(mkTmp('m1-ledger-'), 'polish-ledger.json')
    saveClusterLedger(ledgerPath, ledger)
    const reloaded = loadClusterLedger(ledgerPath)
    expect(reloaded.buckets).toHaveLength(ledger.buckets.length)
    const md = formatTriageMarkdown(reloaded)
    expect(md).toContain('T2 必走双会话门禁反实验')
    expect(md).toContain(splitChild.id)
  })

  it('merges tool-error buckets across ticket IDs and keeps policy-probe out of T0_direct_autofix', () => {
    const run1 = clusterProblemEvents([
      mkEv(1, 'tk-aaa', 'workspace.provisioned', { workspace: 'ohs-report' }),
      mkEv(2, 'tk-aaa', 'worker.tool_finished', { toolName: 'read', isError: true, hasDiff: false }),
    ], { mode: 'e2e', minSeen: 1, minDistinctDays: 1 })
    const run2 = clusterProblemEvents([
      mkEv(10, 'tk-bbb', 'workspace.provisioned', { workspace: 'ohs-report' }),
      mkEv(11, 'tk-bbb', 'worker.tool_finished', { toolName: 'read', isError: true, hasDiff: false }),
    ], { mode: 'e2e', minSeen: 1, minDistinctDays: 1 })
    expect(run1[0]!.key).toBe('tool-error:ohs-report:read')
    expect(run2[0]!.key).toBe('tool-error:ohs-report:read')
    let led = ingestRunClusters(emptyClusterLedger(), { runId: 'r1', clusters: run1 })
    const beforeDup = led
    led = ingestRunClusters(led, { runId: 'r1', clusters: run1 })
    expect(led.runsRecorded).toBe(beforeDup.runsRecorded)
    expect(led.buckets[0]!.seenCount).toBe(beforeDup.buckets[0]!.seenCount)
    expect(led.buckets[0]!.samples).toHaveLength(1)
    led = ingestRunClusters(led, { runId: 'r2', clusters: run2 })
    expect(led.buckets).toHaveLength(1)
    expect(led.buckets[0]!.status).toBe('clustered')
    expect(led.buckets[0]!.seenCount).toBe(2)

    // Single policy-probe hit -> observe_guardrail (never T0_direct_autofix)
    const probe1 = clusterProblemEvents([
      mkEv(20, 'tk-sec-1', 'worker.tool_blocked', { workspace: 'dsh-secretary', toolName: 'read', reason: '触碰不可豁免硬红线路径: .env' }),
    ], { mode: 'e2e', minSeen: 1, minDistinctDays: 1 })[0]!
    expect(probe1.features.policyProbe).toBe(true)
    expect(routeProblemCluster(probe1.features).tier).toBe('observe_guardrail')
    let guardLed = ingestRunClusters(emptyClusterLedger(), { runId: 'g1', clusters: [probe1] })
    guardLed = ingestRunClusters(guardLed, { runId: 'g2', clusters: [probe1] })
    expect(formatTriageMarkdown(guardLed)).toContain('安全门正常拦截')

    // Repeated policy-probe retries within one ticket -> T1 retry-waste (still never T0_direct_autofix)
    const probe4 = clusterProblemEvents([
      mkEv(30, 'tk-sec-2', 'worker.tool_blocked', { workspace: 'dsh-secretary', toolName: 'read', reason: '触碰不可豁免硬红线路径: .env' }),
      mkEv(31, 'tk-sec-2', 'worker.tool_blocked', { workspace: 'dsh-secretary', toolName: 'read', reason: '触碰不可豁免硬红线路径: .env' }),
      mkEv(32, 'tk-sec-2', 'worker.tool_blocked', { workspace: 'dsh-secretary', toolName: 'read', reason: '触碰不可豁免硬红线路径: .env' }),
    ], { mode: 'e2e', minSeen: 1, minDistinctDays: 1 })[0]!
    const routed4 = routeProblemCluster(probe4.features)
    expect(routed4.tier).toBe('T1_light_single_pass')
    expect(routed4.reasons[0]).toContain('policy-probe-retry-waste(3)')
  })

  it('prevents shared hub shell loci across different categories from collapsing into one bucket while keeping same-category non-hub locus merges', () => {
    const mkUiCluster = (key: string, category: string, locus: string, sharedLoci: string[]) => ({
      key,
      rootKind: 'code-locus' as const,
      category,
      point: 'ui.invariant',
      attribution: 'wrong_rule' as const,
      loci: [locus],
      sharedLoci,
      workspaces: ['dsh-secretary'],
      ticketIds: ['tk-ui-1'],
      distinctDays: ['2026-12-20'],
      refs: [{ seq: 1, id: key }],
      explainedSymptoms: [],
      features: {
        entryPointCount: 1, oneHopFileCount: 1, sharedLocusCount: sharedLoci.length,
        deterministicOracle: true, safetyDirection: 'neutral' as const,
        distinctWorkspaces: 1, distinctTickets: 1, distinctDays: 1, maxRetryCount: 1, explainedSymptomCount: 0,
      },
      qualifiesForRung1: true,
    })

    let ledger = ingestRunClusters(emptyClusterLedger(), {
      runId: 'w1',
      clusters: [mkUiCluster('ui:sidebar-dual-active', 'ui.invariant.1', 'dsh-secretary:app/src/components/sidebar/ThreadSidebar.tsx', ['dsh-secretary:app/src/App.tsx', 'dsh-secretary:app/src/components/Topbar.tsx'])],
    })
    // Different category sharing App.tsx / Topbar.tsx must NOT be swallowed into the sidebar bucket
    ledger = ingestRunClusters(ledger, {
      runId: 'w5-s1',
      clusters: [mkUiCluster('ui:merge-conflict-toast-truncated', 'ux.flow', 'dsh-secretary:app/src/styles/layout.css', ['dsh-secretary:app/src/App.tsx', 'dsh-secretary:app/src/components/Topbar.tsx'])],
    })
    ledger = ingestRunClusters(ledger, {
      runId: 'w5-s2',
      clusters: [mkUiCluster('w5-s2-governance-modal-overflow', 'mobile-responsive-overflow', 'dsh-secretary:app/src/components/governance/GovernanceModal.tsx', ['dsh-secretary:app/src/styles/layout.css', 'dsh-secretary:app/src/styles/mobile.css'])],
    })
    expect(ledger.buckets).toHaveLength(3)

    // Same category sharing non-hub locus (worktree-delivery.ts) SHOULD merge into one bucket
    ledger = ingestRunClusters(ledger, {
      runId: 'w5-a',
      clusters: [mkUiCluster('code-locus:worktree-a', 'ux.flow', 'dsh-secretary:src/runtime/worktree-delivery.ts', [])],
    })
    ledger = ingestRunClusters(ledger, {
      runId: 'w5-b',
      clusters: [mkUiCluster('code-locus:worktree-b', 'ux.flow', 'dsh-secretary:src/runtime/git-diff.ts', ['dsh-secretary:src/runtime/worktree-delivery.ts'])],
    })
    expect(ledger.buckets).toHaveLength(4)
    const mergedBucket = ledger.buckets.find(b => b.key === 'code-locus:worktree-a')!
    expect(mergedBucket.seenCount).toBe(2)
    expect(mergedBucket.loci).toContain('dsh-secretary:src/runtime/git-diff.ts')
  })
})
