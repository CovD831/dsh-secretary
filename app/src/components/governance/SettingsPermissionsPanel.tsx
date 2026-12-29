import { RotateCcw } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { api } from '../../lib/api'
import { readAssetPolicyDefaults, writeAssetPolicyDefault, type AssetPolicyDefaults } from '../../lib/api-assets'
import { apiExt, type PublicMcpServerView } from '../../lib/api-ext'
import type { AppSettings, ApprovalGrant, AssetPolicyScopeKind, AssetPolicyTier, PublicConnectorView, WatchItem, WorkflowRecipe } from '../../types'
import { AssetPolicyControl } from './AssetPolicyControl'
import { PermissionsSurfaceList } from './PermissionsSurfaceList'
import { SegmentedControl, type SegmentedOption } from './SegmentedControl'

type ApprovalMode = NonNullable<AppSettings['approvalMode']>

const APPROVAL_META: ReadonlyArray<readonly [ApprovalMode, string, string]> = [
  ['always-ask', '逐次确认', '本地写文件、执行命令及外部连接器写操作前均逐次弹窗询问'],
  ['smart-auto', '智能审批', '常规本地读写自动放行；高危命令、越界动作与外部连接器写操作默认询问'],
  ['full-trust', '全自动', '本地任务自动放行；外部连接器写操作与安全硬红线仍默认拦截询问'],
]
const APPROVAL_OPTIONS: readonly SegmentedOption<ApprovalMode>[] = APPROVAL_META.map(([value, label]) => ({ value, label }))

export function SettingsPermissionsPanel(props: {
  readonly settings: AppSettings
  readonly workflows?: readonly WorkflowRecipe[]
  readonly onMessage: (msg: string) => void
  readonly onRefresh: () => void
}) {
  const { settings, onMessage, onRefresh } = props
  const [approvalMode, setApprovalMode] = useState<ApprovalMode>(settings.approvalMode ?? 'smart-auto')
  const [maxTaskTokens, setMaxTaskTokens] = useState(settings.maxTaskTokens ? String(settings.maxTaskTokens) : '')
  const [assetPolicies, setAssetPolicies] = useState<AssetPolicyDefaults>(() => readAssetPolicyDefaults())
  const [grants, setGrants] = useState<readonly ApprovalGrant[]>([])
  const [connectors, setConnectors] = useState<readonly PublicConnectorView[]>([])
  const [mcpServers, setMcpServers] = useState<readonly PublicMcpServerView[]>([])
  const [watches, setWatches] = useState<readonly WatchItem[]>([])
  const [workflows, setWorkflows] = useState<readonly WorkflowRecipe[]>(props.workflows ?? [])
  const [loading, setLoading] = useState(true)
  const [busyKey, setBusyKey] = useState<string | null>(null)
  const [resetOpen, setResetOpen] = useState(false)
  const [resetModeChecked, setResetModeChecked] = useState(true)
  const lastSavedTokensRef = useRef<number | null>(settings.maxTaskTokens ?? null)

  useEffect(() => {
    setApprovalMode(settings.approvalMode ?? 'smart-auto')
    setMaxTaskTokens(settings.maxTaskTokens ? String(settings.maxTaskTokens) : '')
    lastSavedTokensRef.current = settings.maxTaskTokens ?? null
  }, [settings.approvalMode, settings.maxTaskTokens])

  useEffect(() => { setWorkflows(props.workflows ?? []) }, [props.workflows])

  const loadSurfaces = useCallback(async () => {
    setLoading(true)
    const [gRes, cRes, mRes, wRes] = await Promise.allSettled([
      api.listGrants(), api.listConnectors(), apiExt.listMcpServers(), api.listWatches(false),
    ])
    if (gRes.status === 'fulfilled') setGrants(gRes.value)
    if (cRes.status === 'fulfilled') setConnectors(cRes.value)
    if (mRes.status === 'fulfilled') setMcpServers(mRes.value.servers ?? [])
    if (wRes.status === 'fulfilled') setWatches(wRes.value)
    const firstErr = [gRes, cRes, mRes, wRes].find(r => r.status === 'rejected')
    if (firstErr?.status === 'rejected') {
      onMessage(firstErr.reason instanceof Error ? firstErr.reason.message : String(firstErr.reason))
    }
    setLoading(false)
  }, [onMessage])

  useEffect(() => { void loadSurfaces() }, [loadSurfaces])

  const runAction = async (key: string, fn: () => Promise<void>) => {
    setBusyKey(key)
    try { await fn() }
    catch (e) { onMessage(e instanceof Error ? e.message : String(e)) }
    finally { setBusyKey(null) }
  }

  const handleApprovalChange = (next: ApprovalMode) => {
    const prev = approvalMode
    setApprovalMode(next)
    void runAction('approval', async () => {
      try {
        await api.patchSettings({ approvalMode: next })
        const label = APPROVAL_META.find(([id]) => id === next)?.[1] ?? next
        onMessage(`全局审批档位已切换为「${label}」`)
        onRefresh()
      } catch (e) {
        setApprovalMode(prev)
        throw e
      }
    })
  }

  const commitMaxTokens = () => {
    const raw = maxTaskTokens.trim()
    const prevVal = lastSavedTokensRef.current
    const prevText = prevVal ? String(prevVal) : ''
    let cleanMax: number | null = null
    if (raw) {
      const parsed = Number(raw)
      if (!Number.isFinite(parsed) || parsed <= 0) {
        setMaxTaskTokens(prevText)
        onMessage('单任务 Token 熔断上限须为正整数，或留空不限')
        return
      }
      cleanMax = Math.floor(parsed)
    }
    if (cleanMax === prevVal) return
    lastSavedTokensRef.current = cleanMax
    setMaxTaskTokens(cleanMax ? String(cleanMax) : '')
    void runAction('tokens', async () => {
      try {
        await api.patchSettings({ maxTaskTokens: cleanMax })
        onMessage(cleanMax ? `单任务 Token 熔断上限已保存为 ${cleanMax}` : '已取消单任务 Token 熔断上限')
        onRefresh()
      } catch (e) {
        lastSavedTokensRef.current = prevVal
        setMaxTaskTokens(prevText)
        throw e
      }
    })
  }

  const handleRevokeGrant = (grant: ApprovalGrant) =>
    void runAction(`grant:${grant.id}`, async () => {
      const res = await api.revokeGrant(grant.id)
      setGrants(res.items ?? grants.filter(g => g.id !== grant.id))
      onMessage(`已撤销授权「${grant.label}」`)
      onRefresh()
    })

  const handleToggleConnector = (conn: PublicConnectorView, field: 'readOnly' | 'enabled') =>
    void runAction(`${field === 'readOnly' ? 'conn-ro' : 'conn-en'}:${conn.id}`, async () => {
      const res = await api.saveConnector(conn.id, { [field]: !conn[field] })
      setConnectors(res.items)
      onMessage(`${conn.name}：${field === 'readOnly' ? (!conn.readOnly ? '已开启只读锁' : '已允许写入') : (!conn.enabled ? '已启用' : '已停用')}`)
      onRefresh()
    })

  const handleToggleMcp = (server: PublicMcpServerView) =>
    void runAction(`mcp:${server.name}`, async () => {
      const res = await apiExt.setMcpEnabled(server.name, !server.enabled)
      setMcpServers(res.servers ?? mcpServers.map(s => (s.name === server.name ? res.server : s)))
      onMessage(`${server.name}：${!server.enabled ? '已启用' : '已停用'}`)
      onRefresh()
    })

  const handleDisableWorkflow = (wf: WorkflowRecipe) =>
    void runAction(`wf:${wf.id}`, async () => {
      await api.setWorkflowEnabled(wf.id, false)
      setWorkflows(prev => prev.map(w => (w.id === wf.id ? { ...w, enabled: false } : w)))
      onMessage(`已停用自动化流程「${wf.name}」`)
      onRefresh()
    })

  const handleCancelWatch = (watch: WatchItem) =>
    void runAction(`watch:${watch.id}`, async () => {
      await api.resolveWatch(watch.id, 'cancel')
      setWatches(prev => prev.filter(w => w.id !== watch.id))
      onMessage(`已取消定时巡检「${watch.title}」`)
      onRefresh()
    })

  const handleConfirmReset = () =>
    void runAction('reset', async () => {
      const res = await api.revokeAllGrants({ resetApprovalMode: resetModeChecked })
      setGrants(res.items ?? [])
      if (resetModeChecked) setApprovalMode(res.approvalMode ?? 'smart-auto')
      setResetOpen(false)
      onMessage(`已清空 ${res.clearedCount} 条已记住授权${resetModeChecked ? '，审批档位已恢复为智能审批' : ''}`)
      onRefresh()
    })

  const handlePolicyDefault = (scope: AssetPolicyScopeKind, tier: AssetPolicyTier) => {
    setAssetPolicies(writeAssetPolicyDefault(scope, tier))
    onMessage(`已更新 ${scope} 默认策略预设为「${tier}」`)
  }

  const approvalHint = APPROVAL_META.find(([id]) => id === approvalMode)?.[2] ?? ''

  return (
    <div className="gov-section" data-testid="settings-permissions-panel">
      <section className="gov-section" data-setting-id="asset-policy-defaults">
        <div className="gov-section-head">
          <h3 className="gov-section-title">三类高风险资产默认策略</h3>
          <span className="gov-row-sub">仅限连接器 / 模型 / MCP</span>
        </div>
        <div className="gov-pref-list">
          {([['connector', '连接器资产'], ['model', '模型接口资产'], ['mcp', 'MCP 外部工具']] as const).map(([scope, title]) => (
            <div key={scope} className="gov-pref-row">
              <div className="gov-pref-copy">
                <span className="gov-pref-title">{title}</span>
                <span className="gov-pref-desc">标准档：读放行、可逆写首次问记住、不可逆锁死逐次</span>
              </div>
              <div className="gov-pref-ctrl">
                <AssetPolicyControl scope={scope} value={assetPolicies[scope]} onChange={t => handlePolicyDefault(scope, t)} />
              </div>
            </div>
          ))}
        </div>
      </section>

      <section className="gov-section" data-setting-id="permissions-default-policy">
        <div className="gov-section-head">
          <h3 className="gov-section-title">默认执行与外部访问策略</h3>
        </div>
        <div className="gov-pref-list">
          <div className="gov-pref-row">
            <div className="gov-pref-copy">
              <span className="gov-pref-title">全局审批档位</span>
              <span className="gov-pref-desc">{approvalHint}</span>
            </div>
            <div className="gov-pref-ctrl">
              <SegmentedControl testId="permissions-approval-seg" ariaLabel="全局审批档位" options={APPROVAL_OPTIONS}
                value={approvalMode} disabled={busyKey === 'approval' || busyKey === 'reset'} onChange={handleApprovalChange} />
            </div>
          </div>
          <div className="gov-pref-row">
            <div className="gov-pref-copy">
              <span className="gov-pref-title">单任务 Token 熔断上限</span>
              <span className="gov-pref-desc">超出上限自动中止该任务，留空表示不限制，失焦或回车即存</span>
            </div>
            <div className="gov-pref-ctrl">
              <input className="input input-sm mono gov-num-input" type="number" min={1} placeholder="不限"
                disabled={busyKey === 'tokens'} data-testid="permissions-max-tokens" value={maxTaskTokens}
                onChange={e => setMaxTaskTokens(e.target.value)} onBlur={commitMaxTokens}
                onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); commitMaxTokens() } }} />
            </div>
          </div>
        </div>
      </section>

      <section className="gov-section" data-setting-id="budget-watermarks">
        <div className="gov-section-head">
          <h3 className="gov-section-title">请求前预算硬停闸与次数保护</h3>
        </div>
        <div className="gov-card">
          <div className="gov-row-sub">80% 软预警推入收件箱提示不停机；100% 在下一次请求发起前预检拒放并生成缺件票（不掐半截代码流）。</div>
          <div className="gov-row-sub mono">初值参考：单工位 $1.6/$2.0 · 文本中转日 $10 · 生图生视频日 $5；未计量调用按次数熔断保护（媒体日 50 次 / Web 日 200 次）。</div>
        </div>
      </section>

      <PermissionsSurfaceList grants={grants} connectors={connectors} mcpServers={mcpServers}
        watches={watches} workflows={workflows} loading={loading} busyKey={busyKey}
        onRevokeGrant={handleRevokeGrant} onToggleConnectorReadOnly={c => handleToggleConnector(c, 'readOnly')}
        onToggleConnectorEnabled={c => handleToggleConnector(c, 'enabled')} onToggleMcpEnabled={handleToggleMcp}
        onDisableWorkflow={handleDisableWorkflow} onCancelWatch={handleCancelWatch} />

      <section className="gov-section" data-setting-id="permissions-reset">
        {!resetOpen ? (
          <button type="button" className="perm-reset-bar" data-testid="permissions-reset-trigger" onClick={() => setResetOpen(true)}>
            <RotateCcw size={14} /> 将批准授权重置为默认设置
          </button>
        ) : (
          <div className="perm-reset-confirm" data-testid="permissions-reset-panel">
            <div className="perm-reset-title">确认清空全部已记住授权？</div>
            <div className="perm-reset-desc">将清除所有本会话与长期记住的批准记录，并写入 M0 审计日志，后续敏感操作会重新询问确认。</div>
            <label className="perm-reset-check">
              <input type="checkbox" data-testid="permissions-reset-mode-checkbox" checked={resetModeChecked} onChange={e => setResetModeChecked(e.target.checked)} />
              <span>同时将全局审批档位恢复为“智能审批（默认）”</span>
            </label>
            <div className="perm-reset-actions">
              <button type="button" className="btn btn-danger btn-sm" data-testid="permissions-reset-confirm" disabled={busyKey === 'reset'} onClick={handleConfirmReset}>
                确认清空全部授权
              </button>
              <button type="button" className="btn btn-ghost btn-sm" data-testid="permissions-reset-cancel" disabled={busyKey === 'reset'} onClick={() => setResetOpen(false)}>
                取消
              </button>
            </div>
          </div>
        )}
      </section>
    </div>
  )
}
