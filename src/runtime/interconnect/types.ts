import { z } from 'zod'
import { WorkflowRecipeSchema, type WorkflowRecipeInput } from '../workflows/types.ts'

export const A2A_TOKEN_PREFIX = 'dsh_a2a_'
export const A2A_DEFAULT_MAX_HOPS = 4
export const A2A_HARD_MAX_HOPS = 6
export const A2A_DEFAULT_WAIT_MS = 15_000
export const A2A_MAX_MESSAGE_CHARS = 32_000
export const AGENT_PACK_MAX_BYTES = 1_048_576
export const SLUG_RE = /^[a-z][a-z0-9-]{0,47}$/
export const CODE_EXT_RE = /\.(?:[cm]?ts|[cm]?js|tsx|jsx)$/i

export const InterconnectConfigSchema = z.object({
  enabled: z.boolean().default(false),
  maxHops: z.number().int().min(1).max(A2A_HARD_MAX_HOPS).default(A2A_DEFAULT_MAX_HOPS),
  defaultWaitMs: z.number().int().min(100).max(25_000).default(A2A_DEFAULT_WAIT_MS),
  publicBaseUrl: z.string().trim().url().optional(),
  nodeDisplayName: z.string().trim().min(1).max(48).optional(),
})
export type InterconnectConfig = z.infer<typeof InterconnectConfigSchema>

export const PeerEnvoyProfileSchema = z.object({
  id: z.string().regex(SLUG_RE),
  name: z.string().trim().min(1).max(64),
  description: z.string().trim().max(300).default(''),
  personaPrompt: z.string().trim().max(4000).default(''),
  allowedMemoryTopics: z.array(z.string().trim().min(1).max(120)).default([]),
  allowedWorkflowIds: z.array(z.string().regex(SLUG_RE)).default([]),
  dailyCallLimit: z.number().int().min(0).max(100_000).default(50),
  dailyTokenBudget: z.number().int().min(0).max(10_000_000).default(100_000),
})
export type PeerEnvoyProfile = z.infer<typeof PeerEnvoyProfileSchema>

export interface InboundPeerGrant {
  readonly id: string
  readonly name: string
  readonly envoyId: string
  readonly tokenHash: string
  readonly tokenMask: string
  readonly allowedMemoryTopics: readonly string[]
  readonly allowedWorkflowIds: readonly string[]
  readonly dailyCallLimit: number
  readonly dailyTokenBudget: number
  readonly revoked: boolean
  readonly createdAt: string
  readonly lastUsedAt?: string
  readonly usageDay: string
  readonly callsToday: number
  readonly tokensToday: number
}

export type InboundPeerGrantView = Omit<InboundPeerGrant, 'tokenHash'>

export interface IssuedInboundPeerGrant {
  readonly grant: InboundPeerGrantView
  readonly plaintextToken: string
}

export const OutboundPeerRefSchema = z.object({
  id: z.string().regex(SLUG_RE),
  name: z.string().trim().min(1).max(64),
  cardUrl: z.string().trim().url(),
  envoyUrl: z.string().trim().url(),
  secretRefId: z.string().trim().min(1).max(120),
  allowPrivateHost: z.boolean().optional(),
  lastDiscoveredAt: z.string().optional(),
  cardSummary: z.string().max(300).optional(),
})
export type OutboundPeerRef = z.infer<typeof OutboundPeerRefSchema>

export type A2aTaskStatus = 'submitted' | 'working' | 'input-required' | 'completed' | 'failed' | 'cancelled'

export interface A2aTaskRecord {
  readonly id: string
  readonly grantId: string
  readonly envoyId: string
  readonly status: A2aTaskStatus
  readonly requestText: string
  readonly contextId?: string
  readonly rulingId?: string
  readonly result?: string
  readonly error?: string
  readonly tokensUsed: number
  readonly hop: number
  readonly trace: readonly string[]
  readonly createdAt: string
  readonly updatedAt: string
}

export interface AgentCard {
  readonly name: string
  readonly description: string
  readonly url: string
  readonly version: string
  readonly protocolVersion: '0.2'
  readonly capabilities: { readonly streaming: false; readonly pushNotifications: false }
  readonly defaultEnvoyId: string
  readonly skills: readonly { readonly id: string; readonly name: string; readonly description: string }[]
}

export const AgentPackSkillSchema = z.object({
  slug: z.string().regex(SLUG_RE),
  content: z.string().min(1).max(128_000),
})

export const AgentPackDepositSchema = z.object({
  slug: z.string().regex(SLUG_RE),
  depositMd: z.string().min(1).max(128_000),
})

export const AgentPackMemorySchema = z.object({
  topicKey: z.string().trim().min(8).max(120).refine(s => s.startsWith('public:'), '记忆 topicKey 必须以 public: 开头'),
  statement: z.string().trim().min(1).max(4000),
  layer: z.enum(['m1', 'm4']),
})

export const AgentPackSchema = z.object({
  format: z.literal('dsh-agent-pack/v1'),
  name: z.string().trim().min(1).max(80),
  description: z.string().trim().max(400).default(''),
  exportedAt: z.string().min(1),
  digestKind: z.literal('integrity_sha256_not_signature'),
  integrityDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  personaDraft: z.object({ slug: z.string().regex(SLUG_RE), content: z.string().min(1).max(32_000) }).optional(),
  skills: z.array(AgentPackSkillSchema).max(20).default([]),
  workflows: z.array(WorkflowRecipeSchema).max(20).default([]),
  deposits: z.array(AgentPackDepositSchema).max(20).default([]),
  publicMemories: z.array(AgentPackMemorySchema).max(100).default([]),
})
export type AgentPack = z.infer<typeof AgentPackSchema>

export interface ExportAgentPackInput {
  readonly name: string
  readonly description?: string
  readonly personaDraft?: { readonly slug: string; readonly content: string }
  readonly skills?: readonly { readonly slug: string; readonly content: string }[]
  readonly workflows?: readonly WorkflowRecipeInput[]
  readonly deposits?: readonly { readonly slug: string; readonly depositMd: string }[]
  readonly memoryDir?: string
  readonly allowedPublicTopics?: readonly string[]
  readonly extraForbiddenSubstrings?: readonly string[]
  readonly vaultValues: readonly string[]
  readonly now?: () => Date
}

export function intersectPublicTopicRules(
  a: readonly string[],
  b: readonly string[],
): string[] {
  const cleanA = a.map(s => s.trim()).filter(s => s.startsWith('public:'))
  const cleanB = b.map(s => s.trim()).filter(s => s.startsWith('public:'))
  if (!cleanA.length || !cleanB.length) return []
  const matches = (topic: string, rule: string) => (rule.endsWith('*') ? topic.startsWith(rule.slice(0, -1)) : topic === rule)
  const out = new Set<string>()
  for (const x of cleanA) {
    for (const y of cleanB) {
      if (x === y) out.add(x)
      else if (x.endsWith('*') && !y.endsWith('*') && matches(y, x)) out.add(y)
      else if (y.endsWith('*') && !x.endsWith('*') && matches(x, y)) out.add(x)
      else if (x.endsWith('*') && y.endsWith('*')) {
        const px = x.slice(0, -1), py = y.slice(0, -1)
        if (px.startsWith(py)) out.add(x)
        else if (py.startsWith(px)) out.add(y)
      }
    }
  }
  return [...out]
}

export function matchesPublicTopicRule(topicKey: string | undefined, rules: readonly string[]): boolean {
  if (!topicKey || !topicKey.startsWith('public:') || !rules.length) return false
  return rules.some(raw => {
    const r = raw.trim()
    if (!r.startsWith('public:')) return false
    return r.endsWith('*') ? topicKey.startsWith(r.slice(0, -1)) : topicKey === r
  })
}
