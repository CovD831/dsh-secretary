/** Phase 2 信任与预算控制面路由：批量裁决、资产三档策略与请求前预算开关/加额。 */
import type { ApprovalGrantScope } from '../runtime/approval-grants.ts'
import type { AssetPolicyScopeKind, AssetPolicyStore, AssetPolicyTier } from '../runtime/asset-policy.ts'
import type { BudgetConfig, BudgetGate } from '../runtime/budget-gate.ts'
import type { SecretaryHost } from '../runtime/secretary-host.ts'
import type { ExtraRouteHandler } from './http-server.ts'

const httpErr = (statusCode: number, msg: string) => Object.assign(new Error(msg), { statusCode })
const optStr = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined)
const VALID_SCOPES = new Set<AssetPolicyScopeKind>(['connector', 'model', 'mcp'])
const VALID_TIERS = new Set<AssetPolicyTier>(['readonly', 'standard', 'strict'])

function sendCaught(sendJson: (status: number, body: unknown) => void, err: unknown): void {
  if (err instanceof SyntaxError) { sendJson(400, { error: `JSON 请求体格式非法：${err.message}` }); return }
  const rec = err && typeof err === 'object' ? (err as { statusCode?: unknown }) : undefined
  const status = typeof rec?.statusCode === 'number' && rec.statusCode >= 400 && rec.statusCode < 600 ? rec.statusCode : 500
  sendJson(status, { error: err instanceof Error ? err.message : String(err) })
}

export function createTrustRoutes(deps: {
  readonly host: SecretaryHost
  readonly assetPolicies: AssetPolicyStore
  readonly budgetGate: BudgetGate
}): ExtraRouteHandler {
  return async (req, _res, url, readJson, sendJson) => {
    const method = (req.method ?? 'GET').toUpperCase()
    const path = url.pathname
    try {
      if (method === 'POST' && path === '/api/rulings/batch-resolve') {
        const b = await readJson<Record<string, unknown>>()
        if (b.decision !== 'approve' && b.decision !== 'reject') throw httpErr(400, 'decision 必须为 approve 或 reject')
        const ids = Array.isArray(b.ids) ? b.ids.filter((x): x is string => typeof x === 'string' && x.trim().length > 0) : undefined
        const groupKey = optStr(b.groupKey)
        if ((!ids || ids.length === 0) && !groupKey) throw httpErr(400, '请提供 ids 或 groupKey')
        const gs = b.grantScope === 'thread' || b.grantScope === 'persistent' || b.grantScope === 'once'
          ? (b.grantScope as ApprovalGrantScope) : undefined
        const res = deps.host.rulings.resolveBatch({ ...(ids ? { ids } : {}), ...(groupKey ? { groupKey } : {}) }, {
          decision: b.decision, ...(optStr(b.selectedOptionId) ? { selectedOptionId: optStr(b.selectedOptionId) } : {}),
          ...(optStr(b.note) ? { note: optStr(b.note) } : {}), ...(b.falseBlock === true ? { falseBlock: true } : {}),
          ...(gs ? { grantScope: gs } : {}),
        })
        sendJson(200, { ok: true, items: res.resolved, skipped: res.skipped })
        return true
      }

      if (method === 'GET' && path === '/api/assets/policies') {
        sendJson(200, deps.assetPolicies.getSnapshot())
        return true
      }

      if (method === 'PUT' && path === '/api/assets/policies') {
        const b = await readJson<Record<string, unknown>>()
        const defaults = b.defaults && typeof b.defaults === 'object' && !Array.isArray(b.defaults)
          ? (b.defaults as Record<string, unknown>) : undefined
        if (defaults) {
          for (const [s, t] of Object.entries(defaults)) {
            if (!VALID_SCOPES.has(s as AssetPolicyScopeKind) || !VALID_TIERS.has(t as AssetPolicyTier)) throw httpErr(400, '非法 defaults 资产策略')
            deps.assetPolicies.setScopeDefault(s as AssetPolicyScopeKind, t as AssetPolicyTier)
          }
          sendJson(200, deps.assetPolicies.getSnapshot())
          return true
        }
        const scope = optStr(b.scope) as AssetPolicyScopeKind | undefined
        const tierRaw = b.tier === null ? null : (optStr(b.tier) as AssetPolicyTier | undefined)
        const assetId = optStr(b.assetId)
        if (!scope || !VALID_SCOPES.has(scope)) throw httpErr(400, 'scope 仅支持 connector / model / mcp')
        if (assetId) {
          if (tierRaw !== null && (!tierRaw || !VALID_TIERS.has(tierRaw))) throw httpErr(400, 'tier 仅支持 readonly / standard / strict 或 null')
          sendJson(200, deps.assetPolicies.setAssetOverride(scope, assetId, tierRaw))
          return true
        }
        if (!tierRaw || !VALID_TIERS.has(tierRaw)) throw httpErr(400, 'tier 仅支持 readonly / standard / strict')
        sendJson(200, deps.assetPolicies.setScopeDefault(scope, tierRaw))
        return true
      }

      if (method === 'GET' && path === '/api/assets/budgets') {
        sendJson(200, deps.budgetGate.getSnapshot())
        return true
      }

      if (method === 'PUT' && path === '/api/assets/budgets') {
        const b = await readJson<Partial<BudgetConfig>>()
        sendJson(200, deps.budgetGate.updateConfig(b))
        return true
      }

      if (method === 'POST' && path === '/api/assets/budgets/override') {
        const b = await readJson<Record<string, unknown>>()
        const assetId = optStr(b.assetId), threadId = optStr(b.threadId)
        const extraUsd = typeof b.extraUsd === 'number' && Number.isFinite(b.extraUsd) ? b.extraUsd : undefined
        const extraCalls = typeof b.extraCalls === 'number' && Number.isFinite(b.extraCalls) ? b.extraCalls : undefined
        if (!assetId && !threadId) throw httpErr(400, '请提供 assetId 或 threadId')
        const snap = deps.budgetGate.grantOverride({ ...(assetId ? { assetId } : {}), ...(threadId ? { threadId } : {}), ...(extraUsd !== undefined ? { extraUsd } : {}), ...(extraCalls !== undefined ? { extraCalls } : {}) })
        if (b.resolveRulings !== false) {
          for (const r of deps.host.rulings.list({ status: 'pending' })) {
            if (r.kind !== 'blocked_prereq' || r.prereqKind !== 'budget_exhausted') continue
            if ((threadId && r.taskId === threadId) || (assetId && r.assetId === assetId)) {
              deps.host.rulings.resolve(r.id, { decision: 'approve', note: '老板已追加预算额度' })
            }
          }
        }
        sendJson(200, { ok: true, budget: snap })
        return true
      }

      return false
    } catch (err) {
      sendCaught(sendJson, err)
      return true
    }
  }
}
