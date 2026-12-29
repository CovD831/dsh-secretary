/** 隔离态 BYOK 模型与路由池管理器：共享 Vault 加密存密钥、按需启用本地回环代理、正交发现与探活。 */
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { Api, Model } from '@earendil-works/pi-ai'
import { ModelRuntime } from '@earendil-works/pi-coding-agent'
import type { AssetPolicyStore } from './asset-policy.ts'
import type { BudgetGate } from './budget-gate.ts'
import type { ExternalHarnessId } from './cli-adapters/types.ts'
import { ConnectorVault, scrubSecretsFromText, VaultLockedError } from './connectors/vault.ts'
import type { TextCompletionFn } from '../memory/dreamer-llm.ts'
import type { RoleModel, Settings } from '../policy.ts'
import { redactValue } from '../spine/redact.ts'
import type { SpineAppender } from '../spine/types.ts'
import { hydrateByokModelMetadata } from './model-catalog.ts'
import type { LoopbackGatewayServer } from './loopback-gateway.ts'
import { installToolCallNameNormalizer } from './tool-name-normalizer.ts'
import { buildCliEnvForTarget, type ResolveExternalCliEnvOptions } from './model-proxy-http.ts'
import { ModelProxyServer, type ResolvedProxyTarget } from './model-proxy.ts'
import type { RulingManager } from './rulings.ts'
import { ModelRouter, type CandidateRuntimeState, type RouteCandidate, type RouteTraceEntry } from './model-router.ts'
import {
  createRoleTextCompletionFn, fetchProviderModels, inferModelReasoning, matchesPoolModelMap, probeProviderModel,
  probeTargetReadiness, resolveExplicitModel as resolveExplicitFromCtx, resolveRoleFallbackModel as resolveFallbackFromCtx,
  resolveRoleModelDetailed as resolveDetailedFromCtx, type ModelTier, type ProbeResult, type ReadinessProbeResult,
  type ResolvedRoleModel, type RoleResolverContext,
} from './provider-role-resolver.ts'
import {
  normUrl, ProviderSecretStore, type AffinityMode, type ProviderApiProtocol, type PublicProviderView,
  type RoutingPoolConfig, type RoutingStrategy, type StoredProviderConfig, type StoredProviderModel,
} from './provider-store.ts'

export type {
  AffinityMode, AssetModality, ProviderApiProtocol, ProviderAuthMode, PublicProviderKeyView, PublicProviderView,
  RoutingPoolConfig, RoutingPoolMember, RoutingStrategy, StoredProviderConfig, StoredProviderKey, StoredProviderModel,
  UpsertProviderKeyInput,
} from './provider-store.ts'
export { inferModelReasoning, type ModelTier, type ProbeResult, type ReadinessProbeResult, type ResolvedRoleModel } from './provider-role-resolver.ts'

export type { ResolveExternalCliEnvOptions } from './model-proxy-http.ts'

function proxyBaseFor(origin: string, targetId: string, api: ProviderApiProtocol): string {
  return api === 'anthropic-messages' || api === 'google-generative-ai' ? `${origin}/m/${targetId}` : `${origin}/m/${targetId}/v1`
}

export class ProviderManager {
  readonly modelsDir: string
  readonly vault: ConnectorVault
  readonly router = new ModelRouter()
  readonly proxy: ModelProxyServer
  private readonly secretStore: ProviderSecretStore
  private providers = new Map<string, StoredProviderConfig>()
  private pools = new Map<string, RoutingPoolConfig>()
  private revision = 0
  private assetChangeHook?: (ev: { readonly kind: 'deleted' | 'rebound'; readonly assetId: string; readonly detail?: string }) => void

  getRevision(): number { return this.revision }
  private constructor(readonly runtime: ModelRuntime, modelsDir: string, vault: ConnectorVault, appender?: SpineAppender) {
    this.modelsDir = modelsDir
    this.vault = vault
    this.secretStore = new ProviderSecretStore(modelsDir, vault)
    this.proxy = new ModelProxyServer({
      router: this.router,
      resolveTarget: (id, reqModel) => this.resolveProxyTarget(id, reqModel),
      resolveUnitCost: (pid, mid) => this.resolveModelUnitCost(pid, mid),
      scrubError: raw => this.scrubError(raw),
      ...(appender ? { appender } : {}),
    })
  }

  get gateway(): LoopbackGatewayServer { return this.proxy.gateway }
  setAppender(appender: SpineAppender): void { this.proxy.setAppender(appender) }
  setOnAssetChanged(fn?: (ev: { readonly kind: 'deleted' | 'rebound'; readonly assetId: string; readonly detail?: string }) => void): void { this.assetChangeHook = fn }
  configureGovernance(opts: { readonly budgetGate?: BudgetGate; readonly assetPolicy?: AssetPolicyStore; readonly rulings?: RulingManager }): void {
    if (opts.budgetGate) this.proxy.setBudgetGate(opts.budgetGate)
    if (opts.assetPolicy) this.proxy.setAssetPolicy(opts.assetPolicy)
    if (opts.rulings) this.proxy.setRulings(opts.rulings)
  }
  resolveModelUnitCost(providerId: string, modelId: string) {
    const p = this.providers.get(providerId); if (!p) return undefined
    const h = hydrateByokModelMetadata(p, p.models.find(m => m.id === modelId) ?? { id: modelId, name: modelId })
    return h.cost.input > 0 || h.cost.output > 0 ? { input: h.cost.input, output: h.cost.output, cacheRead: h.cost.cacheRead } : undefined
  }

  static async create(stateDir: string, opts?: { readonly vault?: ConnectorVault; readonly startProxy?: boolean; readonly appender?: SpineAppender }): Promise<ProviderManager> {
    const modelsDir = join(stateDir, 'models')
    mkdirSync(modelsDir, { recursive: true, mode: 0o700 })
    const vault = opts?.vault ?? new ConnectorVault(stateDir)
    const runtime = await ModelRuntime.create({ authPath: join(modelsDir, 'auth.json'), modelsPath: join(modelsDir, 'models.json'), allowModelNetwork: false, refreshOnCreate: false })
    installToolCallNameNormalizer(runtime)
    const mgr = new ProviderManager(runtime, modelsDir, vault, opts?.appender)
    if (opts?.startProxy) await mgr.proxy.start()
    mgr.loadFromDisk()
    return mgr
  }

  private scrubError(raw: string): string {
    try {
      return scrubSecretsFromText(String(redactValue(raw).value), this.vault.allValues())
    } catch (err) {
      if (err instanceof VaultLockedError) return String(redactValue(raw).value)
      throw err
    }
  }

  private resolverCtx(): RoleResolverContext {
    return {
      runtime: this.runtime, vault: this.vault, secretStore: this.secretStore,
      providers: this.providers, pools: this.pools,
      resolveTarget: (id, reqModel) => this.resolveProxyTarget(id, reqModel),
      getStatesSnapshot: () => this.router.getStatesSnapshot(),
    }
  }

  async ensureProxyStarted(): Promise<string> {
    if (this.proxy.isRunning()) return this.proxy.getOrigin()!
    const origin = await this.proxy.start()
    for (const p of this.providers.values()) this.registerProviderRuntime(p)
    for (const pool of this.pools.values()) this.registerPoolRuntime(pool)
    return origin
  }

  async close(): Promise<void> { await this.proxy.close() }

  private loadFromDisk(): void {
    let loadedProviders: StoredProviderConfig[] = []
    try {
      loadedProviders = this.secretStore.loadProviders()
    } catch (err) {
      if (!(err instanceof VaultLockedError)) throw err
    }
    for (const p of loadedProviders) {
      this.providers.set(p.id, p)
      try { this.registerProviderRuntime(p) } catch (err) { if (!(err instanceof VaultLockedError)) throw err }
    }
    for (const pool of this.secretStore.loadPools()) {
      this.pools.set(pool.id, pool)
      if (this.proxy.isRunning() || pool.members.length > 0) {
        try { this.registerPoolRuntime(pool) } catch (err) { if (!(err instanceof VaultLockedError)) throw err }
      }
    }
  }

  private resolveKeyForPi(cfg: StoredProviderConfig): string {
    const enabled = this.secretStore.resolveEnabledKeys(cfg)
    return enabled[0]?.apiKey || 'local-no-key'
  }

  private registerProviderRuntime(cfg: StoredProviderConfig): void {
    this.providers.set(cfg.id, cfg)
    const enabled = this.secretStore.resolveEnabledKeys(cfg)
    const origin = this.proxy.getOrigin()
    const useProxy = Boolean(origin && enabled.length > 1)
    const directBase = cfg.api === 'anthropic-messages' ? normUrl(cfg.baseUrl).replace(/\/v1$/i, '') : normUrl(cfg.baseUrl)
    const baseUrl = useProxy ? proxyBaseFor(origin!, cfg.id, cfg.api) : directBase
    const apiKey = useProxy ? this.proxy.token : this.resolveKeyForPi(cfg)
    this.runtime.registerProvider(cfg.id, {
      name: cfg.name, baseUrl, apiKey, api: cfg.api,
      models: cfg.models.map(m => {
        const h = hydrateByokModelMetadata(cfg, m)
        return {
          id: m.id, name: h.name, reasoning: m.reasoning !== undefined ? Boolean(m.reasoning) : (h.reasoning ?? inferModelReasoning(m.id)),
          input: h.input, cost: h.cost, contextWindow: h.contextWindow, maxTokens: h.maxTokens,
          ...(h.compat ? { compat: h.compat } : {}), ...(h.promptCache ? { promptCache: h.promptCache } : {}),
        }
      }),
    })
  }

  private derivePoolModels(pool: RoutingPoolConfig): StoredProviderModel[] {
    if (pool.models && pool.models.length > 0) return [...pool.models]
    const seen = new Map<string, StoredProviderModel>()
    for (const m of pool.members) {
      if (m.enabled === false) continue
      const p = this.providers.get(m.providerId)
      if (!p) continue
      for (const spec of p.models) if (!seen.has(spec.id)) seen.set(spec.id, spec)
    }
    for (const alias of Object.keys(pool.modelMap ?? {})) {
      if (!alias.includes('*') && !seen.has(alias)) seen.set(alias, { id: alias, name: alias })
    }
    return [...seen.values()]
  }

  private registerPoolRuntime(pool: RoutingPoolConfig): void {
    const liveMembers = pool.members.filter(m => m.enabled !== false && this.providers.has(m.providerId))
    const models = liveMembers.length > 0 ? this.derivePoolModels(pool) : []
    if (liveMembers.length === 0 || models.length === 0) {
      this.runtime.unregisterProvider(pool.id)
      return
    }
    const origin = this.proxy.getOrigin()
    const firstProv = this.providers.get(liveMembers[0]!.providerId)!
    const baseUrl = origin ? proxyBaseFor(origin, pool.id, pool.api) : normUrl(firstProv.baseUrl)
    const apiKey = origin ? this.proxy.token : this.resolveKeyForPi(firstProv)
    const refCfg = { id: pool.id, api: pool.api, baseUrl: firstProv.baseUrl }
    this.runtime.registerProvider(pool.id, {
      name: pool.name, baseUrl, apiKey, api: pool.api,
      models: models.map(m => {
        const h = hydrateByokModelMetadata(refCfg, m)
        return { id: m.id, name: h.name, reasoning: m.reasoning !== undefined ? Boolean(m.reasoning) : (h.reasoning ?? inferModelReasoning(m.id)), input: h.input, cost: h.cost, contextWindow: h.contextWindow, maxTokens: h.maxTokens, ...(h.compat ? { compat: h.compat } : {}), ...(h.promptCache ? { promptCache: h.promptCache } : {}) }
      }),
    })
  }

  private resolveProxyTarget(targetId: string, reqModel?: string): ResolvedProxyTarget | undefined {
    const pool = this.pools.get(targetId)
    if (pool) {
      const cleanReq = reqModel?.trim() || ''
      const mappedMatch = matchesPoolModelMap(cleanReq, pool.modelMap)
      const candidates: RouteCandidate[] = []
      for (const mem of pool.members) {
        if (mem.enabled === false) continue
        const p = this.providers.get(mem.providerId)
        if (!p) continue
        if (cleanReq && !mappedMatch && p.models.length > 0 && !p.models.some(m => m.id === cleanReq)) continue
        for (const k of this.secretStore.resolveEnabledKeys(p)) {
          candidates.push({
            id: `${p.id}:${k.keyId}`, providerId: p.id, keyId: k.keyId, api: p.api, baseUrl: p.baseUrl,
            apiKey: k.apiKey, model: '', weight: mem.weight ?? 1,
            label: k.keyId === 'default' ? p.name : `${p.name} (${k.name ?? k.keyId})`,
          })
        }
      }
      return { targetId: pool.id, api: pool.api, strategy: pool.strategy, affinity: pool.affinity, ...(pool.modelMap ? { modelMap: pool.modelMap } : {}), candidates }
    }
    const p = this.providers.get(targetId)
    if (!p) return undefined
    const candidates: RouteCandidate[] = this.secretStore.resolveEnabledKeys(p).map(k => ({
      id: `${p.id}:${k.keyId}`, providerId: p.id, keyId: k.keyId, api: p.api, baseUrl: p.baseUrl,
      apiKey: k.apiKey, model: '', weight: 1, label: k.keyId === 'default' ? p.name : `${p.name} (${k.name ?? k.keyId})`,
    }))
    return { targetId: p.id, api: p.api, strategy: 'order', affinity: 'auto', candidates }
  }

  upsertProvider(input: StoredProviderConfig): PublicProviderView {
    if (input && typeof input.id === 'string' && this.pools.has(input.id)) {
      throw Object.assign(new Error(`接口 ID "${input.id}" 与现有路由池冲突`), { statusCode: 400 })
    }
    const prev = this.providers.get(input?.id)
    const clean = this.secretStore.upsertSecrets(input, prev)
    this.registerProviderRuntime(clean)
    for (const pool of this.pools.values()) if (pool.members.some(m => m.providerId === clean.id)) this.registerPoolRuntime(pool)
    this.revision += 1; this.secretStore.saveProviders(this.providers.values())
    if (prev && normUrl(prev.baseUrl) !== normUrl(clean.baseUrl)) this.assetChangeHook?.({ kind: 'rebound', assetId: clean.id, detail: `${prev.baseUrl} -> ${clean.baseUrl}` })
    return this.secretStore.toPublicView(clean)
  }

  removeProvider(id: string): boolean {
    const prev = this.providers.get(id)
    if (!prev) return false
    this.providers.delete(id); this.secretStore.deleteSecrets(id, prev); this.runtime.unregisterProvider(id)
    for (const pool of this.pools.values()) if (pool.members.some(m => m.providerId === id)) this.registerPoolRuntime(pool)
    this.revision += 1; this.secretStore.saveProviders(this.providers.values())
    this.assetChangeHook?.({ kind: 'deleted', assetId: id })
    return true
  }

  listProviders(): PublicProviderView[] { return [...this.providers.values()].map(p => this.secretStore.toPublicView(p)) }

  async upsertPool(input: RoutingPoolConfig): Promise<RoutingPoolConfig & { readonly models: readonly StoredProviderModel[] }> {
    const valid = this.secretStore.validatePool(input, this.providers)
    await this.ensureProxyStarted()
    this.pools.set(valid.id, valid); this.registerPoolRuntime(valid); this.revision += 1; this.secretStore.savePools(this.pools.values())
    return { ...valid, models: this.derivePoolModels(valid) }
  }

  removePool(id: string): boolean {
    if (!this.pools.delete(id)) return false
    this.runtime.unregisterProvider(id); this.revision += 1; this.secretStore.savePools(this.pools.values())
    return true
  }

  listPools(): Array<RoutingPoolConfig & { readonly models: readonly StoredProviderModel[] }> {
    return [...this.pools.values()].map(pool => ({ ...pool, models: this.derivePoolModels(pool) }))
  }

  getRoutingStatus(): { readonly proxyActive: boolean; readonly pools: readonly RoutingPoolConfig[]; readonly states: Record<string, CandidateRuntimeState & { readonly coolingMs: number }>; readonly traces: readonly RouteTraceEntry[] } {
    const rawStates = this.router.getStatesSnapshot(), states: typeof rawStates = {}, scrub = (s?: string) => (s ? this.scrubError(s) : s)
    for (const [id, st] of Object.entries(rawStates)) states[id] = st.lastError ? { ...st, lastError: scrub(st.lastError) } : st
    const traces = this.router.getTraces().map(t => ({ ...t, tries: t.tries.map(tr => (tr.error ? { ...tr, error: scrub(tr.error) } : tr)) }))
    return { proxyActive: this.proxy.isRunning(), pools: this.listPools(), states, traces }
  }
  resetRoutingState(candidateId?: string): void { this.router.reset(candidateId) }
  hasTarget(id: string): boolean { return this.providers.has(id) || this.pools.has(id) }
  resolveRoleModelDetailed(role: keyof Settings['models'], settings: Settings): ResolvedRoleModel | undefined { return resolveDetailedFromCtx(this.resolverCtx(), role, settings) }
  resolveRoleModel(role: keyof Settings['models'], settings: Settings): { model: Model<Api>; roleConfig?: RoleModel } | undefined {
    const res = this.resolveRoleModelDetailed(role, settings); return res ? { model: res.model, ...(res.roleConfig ? { roleConfig: res.roleConfig } : {}) } : undefined
  }
  resolveRoleFallbackModel(role: keyof Settings['models'], settings: Settings, failedModelId?: string): Model<Api> | undefined { return resolveFallbackFromCtx(this.resolverCtx(), role, settings, failedModelId) }
  resolveExplicitModel(providerId: string | undefined, modelId: string | undefined): Model<Api> | undefined { return resolveExplicitFromCtx(this.resolverCtx(), providerId, modelId) }
  createTextCompletionFn(getSettings: () => Settings, role: keyof Settings['models'] = 'dreamer'): TextCompletionFn { return createRoleTextCompletionFn(this.resolverCtx(), getSettings, role) }

  resolveExternalCliEnv(targetId: string, harness: ExternalHarnessId, opts?: ResolveExternalCliEnvOptions): Record<string, string> | undefined {
    const pool = this.pools.get(targetId), p = this.providers.get(targetId)
    if (!pool && !p) return undefined
    const api = pool?.api ?? p!.api, origin = this.proxy.getOrigin()
    const memberProvs = pool ? pool.members.map(m => this.providers.get(m.providerId)).filter((x): x is StoredProviderConfig => Boolean(x)) : (p ? [p] : [])
    const hasSecret = memberProvs.some(mp => this.secretStore.hasAnyConfiguredKey(mp))
    if (harness === 'mcode') {
      if (hasSecret) throw Object.assign(new Error('mcode 暂不支持回环代签网关，已拒绝明文注入 MINIMAX_API_KEY (unmeasured)；请使用原生 mcode login'), { statusCode: 400, code: 'PLAINTEXT_KEY_FORBIDDEN' })
      return undefined
    }
    if (origin) {
      const tok = opts?.token ?? (opts?.threadId || opts?.taskId ? this.proxy.issueToken({ threadId: opts.threadId, taskId: opts.taskId, workspaceId: opts.workspaceId }) : this.proxy.token)
      const anthBase = `${origin}/m/${targetId}`
      return buildCliEnvForTarget(harness, api, `${anthBase}/v1`, anthBase, anthBase, tok)
    }
    if (hasSecret) throw Object.assign(new Error('本机回环代签网关未启动，已拒绝向外部执行器明文注入密钥 (unmeasured)'), { statusCode: 503, code: 'GATEWAY_UNAVAILABLE' })
    const directProv = memberProvs[0]
    if (!directProv) return undefined
    const base = normUrl(directProv.baseUrl)
    return buildCliEnvForTarget(harness, api, base, base.replace(/\/v1(?:\/messages)?$/i, ''), base.replace(/\/v\d+(?:alpha|beta)?$/i, ''))
  }

  fetchModels(input: { readonly providerId?: string; readonly baseUrl: string; readonly apiKey?: string; readonly api?: ProviderApiProtocol }) {
    return fetchProviderModels(this.resolverCtx(), input)
  }
  probeModel(input: { readonly providerId?: string; readonly baseUrl: string; readonly apiKey?: string; readonly model: string; readonly api?: ProviderApiProtocol }): Promise<ProbeResult> {
    return probeProviderModel(this.resolverCtx(), input)
  }
  probeTargetReadiness(targetId: string, timeoutMs = 3500): Promise<ReadinessProbeResult> {
    return probeTargetReadiness(this.resolverCtx(), targetId, timeoutMs)
  }
}
