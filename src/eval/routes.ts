/** 模块评估器、在线账本与 RSI 摩擦提案 HTTP 路由（/api/eval/ledger、/cases、/capture、/replay、/proposals）。 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { ModuleManager } from '../modules/loader.ts'
import type { SidecarManifest } from '../modules/types.ts'
import { buildWorkspaceOneHopGraph, clusterProblemEvents, readM0Events, routeProblemCluster } from '../rsi/index.ts'
import type { DirectThreadManager } from '../runtime/direct-threads/manager.ts'
import type { ImMonitorService } from '../runtime/im-monitor/service.ts'
import type { SecretaryHost } from '../runtime/secretary-host.ts'
import type { ExtraRouteHandler } from '../server/http-server.ts'
import { isPhysicalLoopback } from '../server/mobile-net.ts'
import { buildDailyWorkDigest, type DailyWorkDigestThread } from './daily-digest.ts'
import { computeHumanInterventionTax } from './human-intervention.ts'
import { computeModuleLedger } from './ledger.ts'
import {
  captureTraceToReplayCase, createDepositReplayEvaluator, createSidecarReplayEvaluator, loadReplayCases, runPairedModuleReplay,
} from './replay.ts'

const PROPOSAL_CATEGORY_LABELS: Readonly<Record<string, string>> = {
  'worker.tool_error': '工具执行报错',
  'worker.tool_blocked': '工具越权拦截',
  'escalation.ruled': '人工裁决干预',
  'memory.rejected': '记忆写入冲突',
  'ticket.circuit_broken': '任务异常熔断',
  'module.blocked': '护栏拦截',
  'module.unmeasured': '规则待核验',
  'authoring.admission_rejected': '规则准入拦截',
}

export function createEvalRoutes(
  host: SecretaryHost,
  modules: ModuleManager,
  threads?: Pick<DirectThreadManager, 'get'> & { readonly list?: (opts?: { readonly includeArchived?: boolean }) => readonly DailyWorkDigestThread[] },
  extra?: { readonly imMonitor?: Pick<ImMonitorService, 'dbStore' | 'getPublicConfig'>; readonly getVaultSecrets?: () => readonly string[] },
): ExtraRouteHandler {
  const evalDir = join(host.stateDir, 'eval')

  return async (req, _res, url, readJson, sendJson) => {
    const method = (req.method ?? 'GET').toUpperCase()
    const p = url.pathname

    if (method === 'GET' && p === '/api/eval/ledger') {
      const report = await computeModuleLedger({ db: host.store.db, memoryDir: host.memoryDir })
      sendJson(200, report)
      return true
    }

    if (method === 'GET' && p === '/api/eval/human-tax') {
      const events = await readM0Events({ db: host.store.db, memoryDir: host.memoryDir })
      sendJson(200, computeHumanInterventionTax(events))
      return true
    }

    if (method === 'GET' && p === '/api/eval/daily-digest') {
      const date = url.searchParams.get('date') || undefined
      const since = url.searchParams.get('since') || undefined
      const loopback = isPhysicalLoopback(req)
      const imSignals = loopback && extra?.imMonitor ? extra.imMonitor.dbStore.listSignals({ limit: 200, sinceHours: 24 * 30 }) : undefined
      const selfAliases = loopback && extra?.imMonitor ? extra.imMonitor.getPublicConfig().rules.selfAliases : undefined
      const events = await readM0Events({ db: host.store.db, memoryDir: host.memoryDir })
      try {
        const digest = buildDailyWorkDigest({
          ...(date ? { date } : {}),
          ...(since ? { since } : {}),
          events,
          tasks: host.tasks.list(),
          workItems: host.workItems.list(),
          ...(threads?.list ? { threads: threads.list({ includeArchived: false }) } : {}),
          ...(imSignals !== undefined ? { imSignals } : {}),
          ...(selfAliases ? { selfAliases } : {}),
          ...(extra?.getVaultSecrets ? { getVaultSecrets: extra.getVaultSecrets } : {}),
        })
        sendJson(200, digest)
      } catch (err) {
        const sc = (err as { statusCode?: number } | undefined)?.statusCode
        sendJson(sc && sc >= 400 && sc < 500 ? sc : 500, { error: err instanceof Error ? err.message : String(err) })
      }
      return true
    }

    if (method === 'GET' && p === '/api/eval/proposals') {
      const minSeen = Math.max(1, Number(url.searchParams.get('minSeen') ?? 2) || 2)
      const events = await readM0Events({ db: host.store.db, memoryDir: host.memoryDir })
      const wsDirs: Record<string, string> = {}
      for (const w of host.getSettings().workspaces) wsDirs[w.id] = w.repository
      let oneHopGraph: Record<string, readonly string[]> = {}
      try { oneHopGraph = await buildWorkspaceOneHopGraph(wsDirs) } catch { oneHopGraph = {} }
      const clusters = clusterProblemEvents(events, { mode: 'e2e', minSeen, minDistinctDays: 1, oneHopGraph })
      const routedClusters = clusters.map(c => {
        const tier = routeProblemCluster(c.features)
        return {
          key: c.key, rootKind: c.rootKind, category: c.category, seen: c.refs.length,
          ticketIds: c.ticketIds, qualifiesForRung1: c.qualifiesForRung1,
          loci: c.loci, sharedLoci: c.sharedLoci,
          features: {
            entryPointCount: c.features.entryPointCount,
            sharedLocusCount: c.features.sharedLocusCount,
            maxRetryCount: c.features.maxRetryCount,
          },
          tier, tierReasons: tier.reasons,
          ...(c.draft ? { draft: c.draft } : {}),
        }
      })

      const modMap = new Map<string, { moduleId: string; stage: string; wouldBlock: number; denies: number; unmeasured: number; reasons: Set<string> }>()
      for (const ev of events) {
        if (ev.type !== 'module.invoked') continue
        const pay = (ev.payload ?? {}) as Record<string, unknown>
        const moduleId = typeof pay['moduleId'] === 'string' ? pay['moduleId'] : ''
        if (!moduleId) continue
        const row = modMap.get(moduleId) ?? { moduleId, stage: String(pay['stage'] ?? ''), wouldBlock: 0, denies: 0, unmeasured: 0, reasons: new Set<string>() }
        if (pay['wouldBlock'] === true) row.wouldBlock += 1
        if (pay['outcome'] === 'deny') row.denies += 1
        if (pay['outcome'] === 'unmeasured') row.unmeasured += 1
        if (typeof pay['reason'] === 'string' && pay['reason'].trim() && row.reasons.size < 3) row.reasons.add(pay['reason'].trim())
        modMap.set(moduleId, row)
      }
      const proposals: Array<Record<string, unknown>> = []
      for (const row of modMap.values()) {
        const loaded = modules.get(row.moduleId)
        if (loaded && (loaded.stage === 'observe' || loaded.stage === 'shadow') && row.wouldBlock >= minSeen) {
          proposals.push({
            kind: 'promote_module', autoInstall: false, moduleId: row.moduleId, currentStage: loaded.stage,
            suggestedStage: loaded.hasCases ? 'enforce' : 'active',
            evidenceCount: row.wouldBlock, sampleReasons: [...row.reasons],
            summary: `模块 ${row.moduleId} 在观察期已命中 ${row.wouldBlock} 次可拦截风险，建议人工审核后切至 ${loaded.hasCases ? 'enforce' : 'active'}`,
          })
        }
      }
      for (const rc of routedClusters) {
        if (rc.seen >= minSeen) {
          proposals.push({
            kind: 'deposit_candidate', autoInstall: false, key: rc.key, rootKind: rc.rootKind,
            evidenceCount: rc.seen, tier: rc.tier.tier, tierReasons: rc.tierReasons,
            loci: rc.loci, sharedLoci: rc.sharedLoci, features: rc.features,
            summary: `同类问题（${PROPOSAL_CATEGORY_LABELS[rc.category] ?? rc.category}）已反复出现 ${rc.seen} 次，建议先以只读观察规则试跑`,
          })
        }
      }
      sendJson(200, { totalM0Events: events.length, clusters: routedClusters, proposals })
      return true
    }

    if (method === 'GET' && p === '/api/eval/cases') {
      sendJson(200, { items: loadReplayCases(evalDir) })
      return true
    }

    if (method === 'POST' && p === '/api/eval/capture') {
      const body = await readJson<{ taskId?: string; threadId?: string; sessionId?: string; caseId?: string; family?: string; expected?: 'clean' | 'defect'; note?: string }>()
      const task = body.taskId ? host.tasks.get(body.taskId) : undefined
      const thread = body.threadId ? threads?.get(body.threadId) : undefined
      const target = body.sessionId ?? task?.sessionFile ?? task?.sessionId ?? thread?.sessionFile ?? thread?.sessionId
      if (!target) { sendJson(400, { error: '请提供有效的 taskId、threadId 或 sessionId' }); return true }
      const expected = body.expected === 'defect' ? 'defect' : 'clean'
      const caseId = body.caseId?.trim() || `case-${(body.taskId ?? body.threadId ?? 'sess').replace(/[^a-zA-Z0-9._-]/g, '-')}`
      const family = body.family?.trim() || 'general'
      const rec = await captureTraceToReplayCase({
        evalDir, traceStore: host.traceStore, sessionIdOrPath: target, caseId, family, expected,
        ...(body.note ? { note: body.note } : {}),
      })
      sendJson(200, rec)
      return true
    }

    if (method === 'POST' && p === '/api/eval/replay') {
      const body = await readJson<{ moduleId?: string }>()
      if (!body.moduleId) { sendJson(400, { error: 'moduleId 不能为空' }); return true }
      const mod = modules.get(body.moduleId)
      if (!mod) { sendJson(404, { error: `模块不存在: ${body.moduleId}` }); return true }
      if (mod.error) { sendJson(400, { error: `模块加载失败，无法回放: ${mod.error}` }); return true }
      const cases = loadReplayCases(evalDir)
      let candidate
      if (mod.kind === 'sidecar') {
        const manifest = JSON.parse(readFileSync(mod.path, 'utf8')) as SidecarManifest
        candidate = createSidecarReplayEvaluator(manifest, dirname(mod.path))
      } else if (mod.kind === 'deposit') {
        const depManifest = modules.getDepositManifest(mod.id)
        if (!depManifest || mod.runtimeCapability !== 'executable') {
          sendJson(400, { error: `沉淀包 ${mod.id} 属于宿主/外部作用域，不支持单次轨迹配对回放` }); return true
        }
        candidate = createDepositReplayEvaluator(depManifest)
      } else {
        sendJson(400, { error: `当前接口支持 sidecar 与可执行 deposit 模块配对回放，收到 kind=${mod.kind}` }); return true
      }
      const report = await runPairedModuleReplay({ moduleId: mod.id, cases, candidate })
      sendJson(200, report)
      return true
    }

    return false
  }
}
