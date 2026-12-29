/** Phase 3 大脑双会话控制、执行器能力对等矩阵、原生上下文压缩路由与 MCP/资产标脏总装。 */
import { basename } from 'node:path'
import { createSecretaryMemoryPolicy, createTextDreamExtractor, ingestExternalTurnToDreamer, markAssetMemoriesStale } from '../memory/index.ts'
import { buildAssetsSummary } from '../runtime/assets-summary.ts'
import { buildHarnessParityMatrix } from '../runtime/cli-adapters/parity-matrix.ts'
import { probeHarnesses } from '../runtime/cli-adapters/registry.ts'
import type { ConnectorGateway, ConnectorProxyServer } from '../runtime/connectors/index.ts'
import type { DirectThreadManager } from '../runtime/direct-threads/index.ts'
import type { DirectTurnOutcome, ThreadRecord } from '../runtime/direct-threads/types.ts'
import { createLocalMcpGatewayHandler } from '../runtime/local-mcp-bridge.ts'
import type { AsyncJobRunner, MediaBlobStore } from '../runtime/media/index.ts'
import type { MuseBridge } from '../runtime/muse/muse-bridge.ts'
import type { SecretaryHost } from '../runtime/secretary-host.ts'
import type { SkillRegistry } from '../runtime/skill-registry.ts'
import type { ExtraRouteHandler } from './http-server.ts'

export function createBrainRoutes(deps: {
  readonly host: SecretaryHost
  readonly threads: DirectThreadManager
  readonly museBridge?: MuseBridge
}): ExtraRouteHandler {
  const { host, threads, museBridge } = deps
  return async (req, _res, url, readJson, sendJson) => {
    const method = (req.method ?? 'GET').toUpperCase(), p = url.pathname
    if (method === 'GET' && p === '/api/chat/brain') {
      sendJson(200, { ok: true, ...host.getBrainState() }); return true
    }
    if (method === 'POST' && p === '/api/chat/brain/mode') {
      const body = await readJson() as { mode?: unknown; topic?: unknown; newTopic?: unknown }
      if (body.mode !== 'fast' && body.mode !== 'plan') { sendJson(400, { error: 'mode 仅支持 fast 或 plan' }); return true }
      const state = host.setBrainMode(body.mode, {
        ...(typeof body.topic === 'string' ? { topic: body.topic } : {}),
        ...(body.newTopic === true ? { newTopic: true } : {}),
      })
      sendJson(200, { ok: true, ...state }); return true
    }
    if (method === 'GET' && p === '/api/harnesses/parity') {
      const settings = host.getSettings()
      const probes = await probeHarnesses(settings.harnesses?.overrides, {
        hasProviders: host.providers.listProviders().length > 0,
        forceRefresh: url.searchParams.get('refresh') === '1',
      })
      const museSt = museBridge ? {
        peerCount: museBridge.mailbox.listPeers().length,
        hasActivity: museBridge.mailbox.listReports().length > 0 || museBridge.mailbox.listTasks().some(t => t.attempts > 0),
      } : undefined
      sendJson(200, { ok: true, items: buildHarnessParityMatrix(probes, museSt), probes }); return true
    }
    const m = /^\/api\/threads\/([^/]+)\/compact$/.exec(p)
    if (method === 'POST' && m) {
      const res = await threads.compactThread(decodeURIComponent(m[1]!))
      sendJson(res.ok ? 200 : 400, res); return true
    }
    return false
  }
}

export function wirePhase3Subsystems(deps: {
  readonly stateDir: string; readonly host: SecretaryHost; readonly connectors: ConnectorGateway
  readonly connectorProxy?: ConnectorProxyServer; readonly skills: SkillRegistry
  readonly media?: AsyncJobRunner; readonly mediaStore?: MediaBlobStore; readonly museBridge?: MuseBridge
  readonly getBlockedLocalPorts: () => readonly number[]; readonly getVaultSecrets: () => readonly string[]
  readonly now?: () => Date; readonly isClosed: () => boolean
}) {
  const { stateDir, host, connectors, connectorProxy, skills } = deps
  const getAssetsSummary = () => buildAssetsSummary({
    stateDir, providers: host.providers, connectors, webSearch: host.webSearch,
    mediaStore: deps.mediaStore, museBridge: deps.museBridge,
    workspaces: host.getSettings().workspaces, now: deps.now,
  })
  host.providers.gateway.setMcpHandler(createLocalMcpGatewayHandler({
    stateDir, memoryDir: host.memoryDir, ftsIndex: host.ftsIndex, appender: host.appender,
    rulings: host.rulings, skills, connectors, media: deps.media, mediaStore: deps.mediaStore, getSettings: () => host.getSettings(),
    getAssetsSummary, getBlockedLocalPorts: deps.getBlockedLocalPorts, getVaultSecrets: deps.getVaultSecrets,
    appendFeed: e => host.appendFeed(e), now: deps.now,
  }))
  const onAssetChanged = (ev: { readonly kind: 'deleted' | 'rebound'; readonly assetId: string; readonly detail?: string }) => {
    void markAssetMemoriesStale({
      memory: host.memory, ftsIndex: host.ftsIndex, appender: host.appender,
      assetId: ev.assetId, action: ev.kind, detail: ev.detail, now: deps.now,
    }).then(r => {
      if (r.count > 0 || r.attentionCreated) host.bus.emit('memory.updated', { source: 'asset', assetId: ev.assetId, action: ev.kind })
    }).catch(() => undefined)
  }
  connectors.setOnAssetChanged(onAssetChanged)
  host.providers.setOnAssetChanged(onAssetChanged)
  host.configurePlannerDeps({ connectors, connectorProxy, skills, getAssetsSummary })

  return {
    onExternalTurnEnded: async (rec: ThreadRecord, outcome: DirectTurnOutcome) => {
      if (deps.isClosed() || rec.harness === 'pi' || outcome.aborted) return
      const settings = host.getSettings()
      if (settings.autoMemorize === false || !host.providers.resolveRoleModel('dreamer', settings)) return
      const res = await ingestExternalTurnToDreamer({
        memory: host.memory, appender: host.appender, ftsIndex: host.ftsIndex,
        policy: createSecretaryMemoryPolicy('direct-thread-dreamer'),
        extractFn: createTextDreamExtractor(host.providers.createTextCompletionFn(() => host.getSettings(), 'dreamer')),
        knownWorkspaces: settings.workspaces.map(w => ({ id: w.id, aliases: [basename(w.repository)] })),
        sessionId: rec.id, workspaceId: rec.workspaceId, harness: rec.harness,
        prompt: outcome.prompt, assistantText: outcome.assistantText, toolSummaries: outcome.toolSummaries,
        onUpdated: ids => { host.epochInjector.markResidentDirty(ids); host.planner.markResidentDirty(ids) },
        now: deps.now,
      }).catch(() => ({ accepted: 0, conflicted: 0 }))
      if (res.accepted > 0 || res.conflicted > 0) host.bus.emit('memory.updated', { source: 'dream', trigger: 'external_turn', threadId: rec.id, accepted: res.accepted, conflicted: res.conflicted })
    },
  }
}
