import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { buildWorkspaceOneHopGraph, clusterProblemEvents, routeProblemCluster } from '../src/rsi/index.ts'
import { createBackendApp } from '../src/server/app.ts'
import type { SpineEnvelope } from '../src/spine/types.ts'

const temps: string[] = []
function mkTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  temps.push(dir)
  return dir
}

afterEach(() => {
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true })
})

function mkEv(seq: number, at: string, type: SpineEnvelope['type'], stream: SpineEnvelope['stream'], payload: Record<string, unknown>): SpineEnvelope {
  return { v: 1, seq, id: `ev-${seq}`, at, stream, type, source: { kind: 'system', ref: 'test' }, evidence: [], taint: 'trusted', payload }
}

function setupSharedWaistRepo(root: string): void {
  mkdirSync(join(root, 'src'), { recursive: true })
  writeFileSync(join(root, 'src/shared-waist.ts'), 'export function validatePath(p: string) { return p.length > 0 }\n')
  writeFileSync(join(root, 'src/a.ts'), "import { validatePath } from './shared-waist.ts'\nexport const runA = () => validatePath('a')\n")
  writeFileSync(join(root, 'src/b.ts'), "import { validatePath } from './shared-waist.ts'\nexport const runB = () => validatePath('b')\n")
  writeFileSync(join(root, 'src/solo.ts'), 'export const runSolo = () => true\n')
}

describe('v3 M0 -> RSI clustering & tier-routing bridge', () => {
  it('merges v3 module.invoked + worker.tool_blocked across two entry files sharing 1-hop waist into T2_heavy_causal', async () => {
    const repo = mkTmp('v3-bridge-repo-')
    setupSharedWaistRepo(repo)
    const graph = await buildWorkspaceOneHopGraph({ app: repo })
    expect(graph['app:src/a.ts']).toContain('app:src/shared-waist.ts')
    expect(graph['app:src/b.ts']).toContain('app:src/shared-waist.ts')

    const events: SpineEnvelope[] = [
      mkEv(1, '2026-12-07T01:00:00Z', 'module.invoked', 'ticket:t-v3-1', {
        moduleId: 'guard.alpha', hook: 'tool_call', stage: 'enforce', outcome: 'deny',
        taskId: 't-v3-1', workspace: 'app', reason: 'blocked edit on src/a.ts',
      }),
      mkEv(2, '2026-12-07T01:01:00Z', 'worker.tool_blocked', 'ticket:t-v3-2', {
        toolName: 'edit', isError: true, blocked: true, workspace: 'app',
        reason: 'policy denied', input: { path: 'src/b.ts' },
      }),
    ]

    const clusters = clusterProblemEvents(events, { mode: 'e2e', minSeen: 2, minDistinctDays: 1, oneHopGraph: graph })
    expect(clusters).toHaveLength(1)
    const merged = clusters[0]!
    expect(merged.rootKind).toBe('code-locus')
    expect(merged.ticketIds).toEqual(['t-v3-1', 't-v3-2'])
    expect(merged.sharedLoci).toContain('app:src/shared-waist.ts')
    expect(merged.features.entryPointCount).toBe(2)
    expect(merged.features.sharedLocusCount).toBeGreaterThanOrEqual(1)

    const decision = routeProblemCluster(merged.features)
    expect(decision.tier).toBe('T2_heavy_causal')
    expect(decision.escalateFromFastLane).toBe(true)
  })

  it('ignores harmless allow/modify module.invoked and keeps isolated single-ticket deny at T1_light_single_pass', async () => {
    const repo = mkTmp('v3-bridge-single-')
    setupSharedWaistRepo(repo)
    const graph = await buildWorkspaceOneHopGraph({ app: repo })

    const events: SpineEnvelope[] = [
      mkEv(1, '2026-12-07T01:00:00Z', 'module.invoked', 'ticket:t-allow', {
        moduleId: 'guard.alpha', hook: 'tool_call', stage: 'active', outcome: 'allow',
        taskId: 't-allow', workspace: 'app', reason: 'ok src/a.ts',
      }),
      mkEv(2, '2026-12-07T01:01:00Z', 'module.invoked', 'ticket:t-mod', {
        moduleId: 'guard.beta', hook: 'tool_call', stage: 'active', outcome: 'modify', wouldBlock: false,
        taskId: 't-mod', workspace: 'app',
      }),
      mkEv(3, '2026-12-07T01:02:00Z', 'module.invoked', 'ticket:t-solo', {
        moduleId: 'guard.alpha', hook: 'tool_call', stage: 'enforce', outcome: 'deny',
        taskId: 't-solo', workspace: 'app', reason: 'blocked src/solo.ts',
      }),
    ]

    const clusters = clusterProblemEvents(events, { mode: 'e2e', minSeen: 2, minDistinctDays: 1, oneHopGraph: graph })
    expect(clusters).toHaveLength(1)
    const solo = clusters[0]!
    expect(solo.ticketIds).toEqual(['t-solo'])
    expect(solo.sharedLoci).toEqual([])
    const decision = routeProblemCluster(solo.features)
    expect(decision.tier).toBe('T1_light_single_pass')
    expect(decision.tier).not.toBe('T2_heavy_causal')
  })

  it('classifies .env tool_blocked as fail-closed policy-probe and unmeasured module.invoked as human_spec_ruling', () => {
    const events: SpineEnvelope[] = [
      mkEv(1, '2026-12-07T01:00:00Z', 'worker.tool_blocked', 'ticket:t-env-1', {
        toolName: 'read', isError: true, blocked: true, reason: 'secret guard', input: { path: '.env.local' },
      }),
      mkEv(2, '2026-12-07T01:01:00Z', 'module.invoked', 'ticket:t-unm-1', {
        moduleId: 'guard.shell', hook: 'tool_call', stage: 'enforce', outcome: 'unmeasured', taskId: 't-unm-1',
      }),
    ]
    const clusters = clusterProblemEvents(events, { mode: 'e2e', minSeen: 1, minDistinctDays: 1 })
    const envCluster = clusters.find(c => c.key === 'policy-probe:secret-path:.env')
    expect(envCluster?.rootKind).toBe('policy-probe')
    expect(envCluster?.features.safetyDirection).toBe('fail-closed')
    const unmCluster = clusters.find(c => c.category === 'module.unmeasured')
    expect(unmCluster?.attribution).toBe('unmeasurable')
    expect(routeProblemCluster(unmCluster!.features).tier).toBe('human_spec_ruling')
  })

  it('absorbs worker.tool_blocked right after module.invoked(deny) in same ticket without double-counting and preserves input.path locus', async () => {
    const repo = mkTmp('v3-bridge-absorb-')
    setupSharedWaistRepo(repo)
    const graph = await buildWorkspaceOneHopGraph({ app: repo })

    const events: SpineEnvelope[] = [
      mkEv(1, '2026-12-07T01:00:00Z', 'module.invoked', 'ticket:t-dup-1', {
        moduleId: 'guard.alpha', hook: 'tool_call', stage: 'enforce', outcome: 'deny',
        taskId: 't-dup-1', workspace: 'app', reason: 'blocked by guard',
      }),
      mkEv(2, '2026-12-07T01:00:01Z', 'worker.tool_blocked', 'ticket:t-dup-1', {
        toolName: 'edit', isError: true, blocked: true, workspace: 'app',
        reason: 'blocked by guard', input: { path: 'src/a.ts' },
      }),
    ]
    const singleClusters = clusterProblemEvents(events, { mode: 'e2e', minSeen: 2, minDistinctDays: 1, oneHopGraph: graph })
    expect(singleClusters).toHaveLength(1)
    expect(singleClusters[0]!.refs).toHaveLength(1)
    expect(singleClusters[0]!.explainedSymptoms).toHaveLength(1)
    expect(singleClusters[0]!.rootKind).toBe('code-locus')
    expect(singleClusters[0]!.loci).toContain('app:src/a.ts')

    const withSecondTicket: SpineEnvelope[] = [
      ...events,
      mkEv(3, '2026-12-07T01:05:00Z', 'worker.tool_blocked', 'ticket:t-dup-2', {
        toolName: 'edit', isError: true, blocked: true, workspace: 'app',
        reason: 'blocked by guard', input: { path: 'src/b.ts' },
      }),
    ]
    const merged = clusterProblemEvents(withSecondTicket, { mode: 'e2e', minSeen: 2, minDistinctDays: 1, oneHopGraph: graph })
    expect(merged).toHaveLength(1)
    expect(merged[0]!.refs).toHaveLength(2)
    expect(merged[0]!.explainedSymptoms).toHaveLength(1)
    expect(merged[0]!.sharedLoci).toContain('app:src/shared-waist.ts')
    expect(routeProblemCluster(merged[0]!.features).tier).toBe('T2_heavy_causal')
  })

  it('serves GET /api/eval/proposals?minSeen=2 with sharedLoci, T2_heavy_causal, and autoInstall: false on real createBackendApp', async () => {
    const stateDir = mkTmp('v3-bridge-state-')
    const repo = mkTmp('v3-bridge-ws-')
    setupSharedWaistRepo(repo)

    const app = await createBackendApp({ stateDir, includeBuiltinDeposits: false })
    app.host.updateSettings({
      workspaces: [{ id: 'demo', repository: repo, baseBranch: 'main', branchPrefix: 'dsh/', isolation: 'I2', editMode: 'in-place' }],
    })
    app.host.appender.append({
      id: 'm0-v3-1', at: '2026-12-07T02:00:00Z', stream: 'ticket:t-http-1', type: 'module.invoked',
      source: { kind: 'system', ref: 'module:guard.x' }, evidence: [], taint: 'trusted',
      payload: { moduleId: 'guard.x', hook: 'tool_call', stage: 'observe', outcome: 'observe', wouldBlock: true, taskId: 't-http-1', workspace: 'demo', reason: 'hit src/a.ts' },
    })
    app.host.appender.append({
      id: 'm0-v3-2', at: '2026-12-07T02:01:00Z', stream: 'ticket:t-http-2', type: 'worker.tool_blocked',
      source: { kind: 'system', ref: 'trace-recorder' }, evidence: [], taint: 'trusted',
      payload: { toolName: 'write', isError: true, blocked: true, workspace: 'demo', reason: 'blocked', input: { path: 'src/b.ts' } },
    })

    await app.start(0)
    try {
      const res = await fetch(`${app.server.baseUrl()}/api/eval/proposals?minSeen=2`)
      expect(res.status).toBe(200)
      const body = await res.json() as {
        clusters: Array<{ key: string; sharedLoci: string[]; tier: { tier: string; reasons: string[] }; tierReasons: string[] }>
        proposals: Array<{ kind: string; autoInstall: boolean; tier: string; sharedLoci?: string[]; tierReasons?: string[] }>
      }

      const waistCluster = body.clusters.find(c => c.sharedLoci.includes('demo:src/shared-waist.ts'))
      expect(waistCluster).toBeTruthy()
      expect(waistCluster?.tier.tier).toBe('T2_heavy_causal')
      expect(waistCluster?.tierReasons.length).toBeGreaterThan(0)

      const candidate = body.proposals.find(p => p.kind === 'deposit_candidate' && p.sharedLoci?.includes('demo:src/shared-waist.ts'))
      expect(candidate).toBeTruthy()
      expect(candidate?.tier).toBe('T2_heavy_causal')
      expect(candidate?.autoInstall).toBe(false)
      expect(candidate?.tierReasons?.length).toBeGreaterThan(0)
    } finally {
      await app.close()
    }
  })
})
