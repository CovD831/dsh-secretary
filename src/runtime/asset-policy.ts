/** 高风险资产（connector / model / mcp）三档策略预设与无头不可逆写硬阻断评估器。 */
import { randomBytes } from 'node:crypto'
import type { SpineAppender } from '../spine/types.ts'
import type { StateStore } from '../storage/state-store.ts'
import type { ApprovalGrantScope } from './approval-grants.ts'
import type { RuntimeEventBus } from './event-bus.ts'
import type { RulingManager } from './rulings.ts'

export type AssetPolicyTier = 'readonly' | 'standard' | 'strict'
export type AssetPolicyScopeKind = 'connector' | 'model' | 'mcp'

export interface AssetPolicySnapshot {
  readonly defaults: Readonly<Record<AssetPolicyScopeKind, AssetPolicyTier>>
  readonly overrides: Readonly<Record<string, AssetPolicyTier>>
}

export type AssetAccessVerdict =
  | { readonly action: 'allow' }
  | { readonly action: 'deny'; readonly reason: string }
  | { readonly action: 'headless_suspend'; readonly maxGrantScope: 'once'; readonly bypassGrants: true; readonly reason: string }
  | { readonly action: 'ask'; readonly maxGrantScope: ApprovalGrantScope; readonly bypassGrants: boolean; readonly reason: string }

interface StoredPolicyData {
  readonly defaults?: Partial<Record<AssetPolicyScopeKind, AssetPolicyTier>>
  readonly overrides?: Record<string, AssetPolicyTier>
}

const KV_ASSET_POLICIES = 'v9-asset-policies'
const VALID_SCOPES = new Set<AssetPolicyScopeKind>(['connector', 'model', 'mcp'])
const VALID_TIERS = new Set<AssetPolicyTier>(['readonly', 'standard', 'strict'])
const DEFAULT_TIERS: Readonly<Record<AssetPolicyScopeKind, AssetPolicyTier>> = {
  connector: 'standard', model: 'standard', mcp: 'standard',
}

const CONNECTOR_IRREVERSIBLE_PATH_RE = /\/(?:tokens?|keys?|secrets?|billing|payments?|destroy|delete|purge|revoke|publish|broadcast|transfer|charge|withdraw|refund)(?:\/|$)/i
const MCP_IRREVERSIBLE_RE = /(?:^|_)(?:delete|destroy|drop|purge|revoke|publish|send|post|transfer|charge|billing|payment|remove|reset|refund|exec|execute|eval|shell)(?:$|_)/i
const MODEL_WRITE_PATH_RE = /(?:\/images\/|\/videos?(?:\/|$)|\/audio\/speech|\/batches|\/fine_tuning|\/files(?:\/|$))/i
const MODEL_IRREVERSIBLE_PATH_RE = /(?:\/batches|\/fine_tuning|\/files(?:\/|$))/i
const ASSET_KEY_RE = /^(connector|model|mcp):([A-Za-z0-9_.:-]{1,64})$/

export function isIrreversibleConnectorOp(method: string, normalizedPath: string): boolean {
  return method.toUpperCase() === 'DELETE' || CONNECTOR_IRREVERSIBLE_PATH_RE.test(normalizedPath)
}

export function extractMcpServerName(toolName: string, knownServers?: readonly string[]): string | undefined {
  if (!toolName.startsWith('mcp__')) return undefined
  if (knownServers?.length) {
    const hit = [...knownServers].sort((a, b) => b.length - a.length).find(s => toolName.startsWith(`mcp__${s}__`))
    if (hit) return hit
  }
  const rest = toolName.slice(5)
  const sep = rest.indexOf('__')
  return sep > 0 ? rest.slice(0, sep) : undefined
}

export function isIrreversibleMcpTool(toolName: string, knownServers?: readonly string[]): boolean {
  if (toolName === 'codemode') return true
  if (!toolName.startsWith('mcp__')) return MCP_IRREVERSIBLE_RE.test(toolName)
  const srv = extractMcpServerName(toolName, knownServers)
  const rawTool = srv ? toolName.slice(7 + srv.length) : toolName.slice(5)
  return MCP_IRREVERSIBLE_RE.test(rawTool)
}

export function isModelWriteEndpoint(pathname: string): boolean {
  return MODEL_WRITE_PATH_RE.test(pathname)
}

export function isModelIrreversibleEndpoint(method: string, pathname: string): boolean {
  return method.toUpperCase() === 'DELETE' || MODEL_IRREVERSIBLE_PATH_RE.test(pathname)
}

export function evaluateAssetAccess(input: {
  readonly tier: AssetPolicyTier
  readonly isRead: boolean
  readonly isIrreversible: boolean
  readonly headless?: boolean
  readonly label: string
}): AssetAccessVerdict {
  if (input.tier === 'readonly' && !input.isRead) {
    return { action: 'deny', reason: `${input.label} 处于只读 (readonly) 策略，已拒绝写操作` }
  }
  if (input.headless && ((!input.isRead && input.isIrreversible) || input.tier === 'strict')) {
    return {
      action: 'headless_suspend',
      maxGrantScope: 'once',
      bypassGrants: true,
      reason: `无头模式禁止执行不可逆写或严格策略操作 (${input.label})，已挂起并生成待裁决卡`,
    }
  }
  if (input.tier === 'strict') {
    return {
      action: 'ask',
      maxGrantScope: 'once',
      bypassGrants: true,
      reason: `${input.label} 处于严格 (strict) 策略，要求逐次人工审批`,
    }
  }
  if (input.tier === 'readonly' || input.isRead) {
    return { action: 'allow' }
  }
  return {
    action: 'ask',
    maxGrantScope: input.isIrreversible ? 'once' : 'persistent',
    bypassGrants: input.isIrreversible,
    reason: input.isIrreversible ? `${input.label} 为不可逆写操作（仅单次确认）` : `${input.label} 为标准策略可逆写操作`,
  }
}

export class AssetPolicyStore {
  constructor(
    private readonly store: StateStore,
    private readonly appender?: SpineAppender,
    private readonly bus?: RuntimeEventBus,
    private readonly now: () => Date = () => new Date(),
  ) {}

  private loadRaw(): StoredPolicyData { return this.store.getRaw<StoredPolicyData>(KV_ASSET_POLICIES) ?? {} }

  getSnapshot(): AssetPolicySnapshot {
    const raw = this.loadRaw()
    const defaults: Record<AssetPolicyScopeKind, AssetPolicyTier> = {
      connector: VALID_TIERS.has(raw.defaults?.connector as AssetPolicyTier) ? raw.defaults!.connector! : DEFAULT_TIERS.connector,
      model: VALID_TIERS.has(raw.defaults?.model as AssetPolicyTier) ? raw.defaults!.model! : DEFAULT_TIERS.model,
      mcp: VALID_TIERS.has(raw.defaults?.mcp as AssetPolicyTier) ? raw.defaults!.mcp! : DEFAULT_TIERS.mcp,
    }
    const overrides: Record<string, AssetPolicyTier> = {}
    for (const [k, v] of Object.entries(raw.overrides ?? {})) {
      if (ASSET_KEY_RE.test(k) && VALID_TIERS.has(v)) overrides[k] = v
    }
    return { defaults, overrides }
  }

  resolveTier(scope: AssetPolicyScopeKind, assetId?: string): AssetPolicyTier {
    const snap = this.getSnapshot()
    if (assetId) {
      const clean = assetId.startsWith(`${scope}:`) ? assetId.slice(scope.length + 1) : assetId
      const ov = snap.overrides[`${scope}:${clean}`]
      if (ov) return ov
    }
    return snap.defaults[scope]
  }

  setScopeDefault(scope: AssetPolicyScopeKind, tier: AssetPolicyTier): AssetPolicySnapshot {
    if (!VALID_SCOPES.has(scope) || !VALID_TIERS.has(tier)) throw Object.assign(new Error('非法资产策略参数'), { statusCode: 400 })
    const cur = this.getSnapshot()
    const next: StoredPolicyData = { defaults: { ...cur.defaults, [scope]: tier }, overrides: { ...cur.overrides } }
    return this.commitUpdate(next, { scope, tier })
  }

  setAssetOverride(scope: AssetPolicyScopeKind, assetId: string, tier: AssetPolicyTier | null): AssetPolicySnapshot {
    if (!VALID_SCOPES.has(scope) || !assetId.trim() || (tier !== null && !VALID_TIERS.has(tier))) {
      throw Object.assign(new Error('非法资产策略覆盖参数'), { statusCode: 400 })
    }
    const clean = assetId.startsWith(`${scope}:`) ? assetId.slice(scope.length + 1) : assetId.trim()
    const cur = this.getSnapshot()
    const overrides = { ...cur.overrides }
    if (tier === null) delete overrides[`${scope}:${clean}`]
    else overrides[`${scope}:${clean}`] = tier
    return this.commitUpdate({ defaults: { ...cur.defaults }, overrides }, { scope, assetId: clean, tier })
  }

  private commitUpdate(next: StoredPolicyData, meta: Record<string, unknown>): AssetPolicySnapshot {
    this.store.setRaw(KV_ASSET_POLICIES, next)
    const snap = this.getSnapshot(), at = this.now().toISOString()
    this.appender?.append({
      id: `asset-policy:${Date.now()}:${randomBytes(3).toString('hex')}`,
      at, stream: 'asset:policies', type: 'asset.policy_updated',
      source: { kind: 'human', ref: 'boss' }, evidence: [], taint: 'trusted', payload: meta,
    })
    this.bus?.emit('asset.policies.updated', snap, at)
    return snap
  }
}

export type WorkerToolPolicyResult =
  | { readonly action: 'allow' }
  | { readonly action: 'defer' }
  | { readonly action: 'block'; readonly reason: string }
  | { readonly action: 'ask'; readonly maxScope: ApprovalGrantScope; readonly bypassGrants: boolean; readonly reason: string }

export function evaluateWorkerToolPolicy(input: {
  readonly toolName: string
  readonly rawScore: number
  readonly reason?: string
  readonly hardRedline: boolean
  readonly isSpend: boolean
  readonly mcpRisk?: { readonly allowedInReadonly: boolean; readonly risk: 'safe' | 'ask'; readonly rawScore: number; readonly reason?: string }
  readonly assetPolicy?: AssetPolicyStore
  readonly mcpServers?: readonly string[]
  readonly headless?: boolean
  readonly taskId: string
  readonly workspaceId?: string
  readonly inputSummary?: string
  readonly rulings: RulingManager
}): WorkerToolPolicyResult {
  if (input.mcpRisk) {
    const serverName = extractMcpServerName(input.toolName, input.mcpServers)
    const tier = input.assetPolicy?.resolveTier('mcp', serverName) ?? 'standard'
    const isIrreversible = isIrreversibleMcpTool(input.toolName, input.mcpServers)
    if (tier === 'readonly' && !input.mcpRisk.allowedInReadonly) {
      return { action: 'block', reason: `MCP 工具 ${input.toolName} 处于只读 (readonly) 策略，已拒绝写操作` }
    }
    if (input.headless && (isIrreversible || tier === 'strict')) {
      const reason = `无头模式禁止执行不可逆或严格策略 MCP 操作 (MCP 工具 ${input.toolName})，已挂起并生成待裁决卡`
      const held = input.rulings.enqueueHeadlessHold({
        toolName: input.toolName, ...(serverName ? { assetId: `mcp:${serverName}` } : {}),
        question: `无头任务请求执行 MCP 工具 ${input.toolName}`, reason,
        ...(input.inputSummary ? { inputSummary: input.inputSummary } : {}),
        taskId: input.taskId, ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}), rawScore: input.mcpRisk.rawScore,
      })
      return { action: 'block', reason: `${reason} (${held.id})` }
    }
    if (tier === 'strict') {
      return { action: 'ask', maxScope: 'once', bypassGrants: true, reason: `MCP 工具 ${input.toolName} 处于严格 (strict) 策略，要求逐次人工审批` }
    }
    if (input.mcpRisk.risk === 'safe' || tier === 'readonly') return { action: 'allow' }
    return {
      action: 'ask',
      maxScope: isIrreversible ? 'once' : 'persistent',
      bypassGrants: isIrreversible,
      reason: input.mcpRisk.reason ?? `调用 MCP 工具 ${input.toolName} 需人工审批`,
    }
  }
  if (input.headless && (input.hardRedline || input.isSpend || input.toolName === 'peer_call' || input.rawScore >= 0.85)) {
    const held = input.rulings.enqueueHeadlessHold({
      toolName: input.toolName, question: `无头任务命中不可逆或高危操作 ${input.toolName}`,
      reason: input.reason ?? '无头模式禁止执行不可逆写或高危操作',
      ...(input.inputSummary ? { inputSummary: input.inputSummary } : {}),
      taskId: input.taskId, ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}), rawScore: input.rawScore,
    })
    return { action: 'block', reason: `无头模式禁止执行不可逆或高危操作，已挂起并生成待裁决卡 (${held.id})` }
  }
  return { action: 'defer' }
}
