import { defineTool, type ToolDefinition } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import type { ConnectorVault } from '../connectors/vault.ts'
import { peerCall, peerDiscover } from './a2a-client.ts'
import type { PeerEnvoyStore } from './envoy-store.ts'

export {
  A2A_DEFAULT_MAX_HOPS, A2A_DEFAULT_WAIT_MS, A2A_HARD_MAX_HOPS, A2A_TOKEN_PREFIX,
  AGENT_PACK_MAX_BYTES, AgentPackSchema, InterconnectConfigSchema, OutboundPeerRefSchema,
  PeerEnvoyProfileSchema, SLUG_RE, intersectPublicTopicRules, matchesPublicTopicRule,
  type A2aTaskRecord, type A2aTaskStatus, type AgentCard, type AgentPack,
  type ExportAgentPackInput, type InboundPeerGrant, type InboundPeerGrantView,
  type InterconnectConfig, type IssuedInboundPeerGrant, type OutboundPeerRef,
  type PeerEnvoyProfile,
} from './types.ts'
export { PeerEnvoyStore, type QuotaReserveResult } from './envoy-store.ts'
export {
  PeerEnvoyRunner, wrapUntrustedPeerRequest,
  type EnvoyCompleteFn, type EnvoyCompletionContext, type EnvoyCompletionResult,
  type PeerEnvoyRunnerOptions,
} from './envoy-runner.ts'
export {
  assertSafePeerUrl, peerCall, peerDiscover, wrapUntrustedPeerReply,
  type PeerCallInput, type PeerCallResult, type PeerUrlCheckOptions,
} from './a2a-client.ts'
export {
  computeAgentPackDigest, exportAgentPack, importAgentPack,
  type ImportAgentPackDeps, type ImportAgentPackReport,
} from './agent-pack.ts'

export interface InterconnectToolDeps {
  readonly store: PeerEnvoyStore
  readonly vault: ConnectorVault
  readonly getSelfNodeId: () => string
  readonly getSelfPort?: () => number | undefined
  readonly now?: () => Date
}

function buildPeerSharedTools(deps: InterconnectToolDeps): ToolDefinition[] {
  const peerList = defineTool({
    name: 'peer_list',
    label: '列出互联节点',
    description: '只读列出已配置的出站 Peer 节点、外交分身档案与脱敏后的入站授权摘要。',
    parameters: Type.Object({}),
    execute: async () => {
      const data = {
        enabled: deps.store.isEnabled(),
        peers: deps.store.listPeers().map(p => ({ id: p.id, name: p.name, cardUrl: p.cardUrl, envoyUrl: p.envoyUrl, cardSummary: p.cardSummary })),
        envoys: deps.store.listEnvoys().map(e => ({ id: e.id, name: e.name, description: e.description })),
        inboundGrants: deps.store.listGrants().map(g => ({
          id: g.id, name: g.name, envoyId: g.envoyId, tokenMask: g.tokenMask,
          revoked: g.revoked, callsToday: g.callsToday, dailyCallLimit: g.dailyCallLimit,
        })),
      }
      return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }], details: data }
    },
  })

  const discoverTool = defineTool({
    name: 'peer_discover',
    label: '探测远端 AgentCard',
    description: '通过 SSRF 受护通道抓取并校验远端 A2A agent-card.json；自由 URL 恒禁内网/私网地址，仅已配对 peerId 继承宿主配置。',
    parameters: Type.Object({
      cardUrl: Type.Optional(Type.String()),
      peerId: Type.Optional(Type.String()),
    }),
    execute: async (_id, params) => {
      if (params.peerId) {
        const peer = deps.store.getPeer(params.peerId)
        if (!peer) throw new Error(`未找到出站节点: ${params.peerId}`)
        const card = await peerDiscover(peer.cardUrl, {
          allowPrivateHost: Boolean(peer.allowPrivateHost),
          selfPort: deps.getSelfPort?.(),
          vault: deps.vault,
        })
        return { content: [{ type: 'text', text: JSON.stringify(card, null, 2) }], details: card }
      }
      if (!params.cardUrl?.trim()) throw new Error('必须提供 cardUrl 或已配对 peerId')
      const card = await peerDiscover(params.cardUrl, {
        allowPrivateHost: false,
        selfPort: deps.getSelfPort?.(),
        vault: deps.vault,
      })
      return { content: [{ type: 'text', text: JSON.stringify(card, null, 2) }], details: card }
    },
  })

  const callTool = defineTool({
    name: 'peer_call',
    label: '调用远端外交分身',
    description: '通过 ConnectorVault 零明文注入 Bearer Token 调用已配对的远端 Peer；返回值自动用 nonce XML 包裹为不可信数据。',
    parameters: Type.Object({
      peerId: Type.String(),
      method: Type.Optional(Type.Union([Type.Literal('message/send'), Type.Literal('tasks/get'), Type.Literal('tasks/cancel')])),
      text: Type.Optional(Type.String()),
      taskId: Type.Optional(Type.String()),
      contextId: Type.Optional(Type.String()),
    }),
    execute: async (_id, params) => {
      const peer = deps.store.getPeer(params.peerId)
      if (!peer) {
        return { content: [{ type: 'text', text: `未找到出站节点: ${params.peerId}` }], details: { ok: false, status: 404, error: 'peer-not-found' } as Record<string, unknown> }
      }
      const res = await peerCall({
        peer,
        method: params.method ?? 'message/send',
        text: params.text,
        taskId: params.taskId,
        contextId: params.contextId,
        selfNodeId: deps.getSelfNodeId(),
        selfPort: deps.getSelfPort?.(),
        maxHops: deps.store.getConfig().maxHops,
        vault: deps.vault,
      })
      const summary = res.ok
        ? (res.wrappedReply ?? JSON.stringify({ taskId: res.taskId, taskStatus: res.taskStatus }))
        : `调用失败 (${res.status}): ${res.error ?? 'unknown'}`
      return { content: [{ type: 'text', text: summary }], details: res as unknown as Record<string, unknown> }
    },
  })

  return [peerList, discoverTool, callTool]
}

export function buildInterconnectSecretaryTools(deps: InterconnectToolDeps): ToolDefinition[] {
  const grantManage = defineTool({
    name: 'envoy_grant_manage',
    label: '管理入站外交授权',
    description: '列出或吊销 A2A 入站授权，并可启停外部智能体 A2A 互联总开关（set_enabled；不回显明文令牌，签发新令牌或导入导出能力包请前往「设置 → 高级 → 运维与通知 → 外部智能体互联与能力包」）。',
    parameters: Type.Object({
      action: Type.Union([Type.Literal('list'), Type.Literal('revoke'), Type.Literal('set_enabled')]),
      grantId: Type.Optional(Type.String()),
      enabled: Type.Optional(Type.Boolean()),
    }),
    execute: async (_id, params) => {
      if (params.action === 'list') {
        const grants = deps.store.listGrants()
        return { content: [{ type: 'text', text: JSON.stringify(grants, null, 2) }], details: { grants } as Record<string, unknown> }
      }
      if (params.action === 'revoke') {
        const ok = params.grantId ? deps.store.revokeGrant(params.grantId) : false
        return { content: [{ type: 'text', text: ok ? `已吊销授权 ${params.grantId}` : '未找到对应授权' }], details: { ok } as Record<string, unknown> }
      }
      const cfg = deps.store.setConfig({ enabled: Boolean(params.enabled) })
      return { content: [{ type: 'text', text: `A2A 互联总开关已设为 ${cfg.enabled ? '开启' : '关闭'}` }], details: { enabled: cfg.enabled } as Record<string, unknown> }
    },
  })
  return [...buildPeerSharedTools(deps), grantManage]
}

export function buildInterconnectWorkerTools(deps: InterconnectToolDeps): ToolDefinition[] {
  return buildPeerSharedTools(deps)
}
