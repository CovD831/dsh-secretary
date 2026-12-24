/** 多中转同协议路由池配置、成员实时冷却健康条与最近路由轨迹只读投影。 */
import { Activity, RefreshCw, RotateCcw, Trash2 } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { govApi } from '../../lib/api-gov'
import type { AffinityMode, ProviderSummary, RoutingPoolSummary, RoutingStatusResponse, RoutingStrategy } from '../../types'
import { SegmentedControl, type SegmentedOption } from './SegmentedControl'

const PROTOCOLS = ['openai-completions', 'openai-responses', 'anthropic-messages', 'google-generative-ai'] as const
const STRATEGIES: readonly SegmentedOption<RoutingStrategy>[] = [
  { value: 'order', label: '按序主备', title: '按顺序主备 (order)' },
  { value: 'rotate', label: '轮流分发', title: '轮流分发 (rotate)' },
  { value: 'fast', label: '首包最快', title: '首字节最快 (fast)' },
  { value: 'least-used', label: '最少用量', title: '1h 最少用量 (least-used)' },
]
const AFFINITIES: readonly SegmentedOption<AffinityMode>[] = [
  { value: 'auto', label: '5m 自动', title: '自动 Cache 亲和 (5 分钟)' },
  { value: 'session', label: '锁会话', title: '全程锁定会话 (session)' },
  { value: 'turn', label: '锁单轮', title: '仅同轮锁定 (turn)' },
  { value: 'off', label: '关闭', title: '关闭亲和 (off)' },
]

function parseModelMapText(raw: string): Record<string, string> | undefined {
  const out: Record<string, string> = {}
  for (const line of raw.split(/\r?\n/)) {
    const idx = line.indexOf('=')
    if (idx <= 0) continue
    const k = line.slice(0, idx).trim(), v = line.slice(idx + 1).trim()
    if (k && v) out[k] = v
  }
  return Object.keys(out).length > 0 ? out : undefined
}

export function RoutingPoolsSection(props: {
  readonly providers: readonly ProviderSummary[]
  readonly onMessage: (msg: string) => void
  readonly onPoolsChange?: (pools: readonly RoutingPoolSummary[]) => void
  readonly onRefresh: () => void
}) {
  const [status, setStatus] = useState<RoutingStatusResponse | null>(null)
  const [editingPoolId, setEditingPoolId] = useState<string | null>(null)
  const [poolId, setPoolId] = useState('')
  const [poolName, setPoolName] = useState('')
  const [poolApi, setPoolApi] = useState<string>('anthropic-messages')
  const [strategy, setStrategy] = useState<RoutingStrategy>('order')
  const [affinity, setAffinity] = useState<AffinityMode>('auto')
  const [selectedMembers, setSelectedMembers] = useState<string[]>([])
  const [modelMapText, setModelMapText] = useState('')
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null)

  const refreshStatus = useCallback(async () => {
    try {
      const s = await govApi.getRoutingStatus()
      setStatus(s)
      props.onPoolsChange?.(Array.isArray(s.pools) ? s.pools : [])
    } catch { /* ignore */ }
  }, [props.onPoolsChange])

  useEffect(() => { void refreshStatus() }, [refreshStatus, props.providers])

  const compatibleProviders = props.providers.filter(p => (p.api ?? 'openai-completions') === poolApi)
  const pools = status?.pools ?? []
  const states = status?.states ?? {}
  const traces = status?.traces ?? []
  const degradedEntries = Object.entries(states).filter(([, s]) => s.disabled || s.coolingMs > 0)

  const toggleMember = (id: string) => {
    setSelectedMembers(prev => prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id])
  }

  const resetForm = () => {
    setEditingPoolId(null); setPoolId(''); setPoolName(''); setSelectedMembers([]); setModelMapText('')
  }

  const savePool = async () => {
    const id = poolId.trim().toLowerCase()
    if (!id || selectedMembers.length === 0) {
      props.onMessage('请填写路由池 ID 并至少勾选 1 个同协议模型接口')
      return
    }
    try {
      const modelMap = parseModelMapText(modelMapText)
      await govApi.saveRoutingPool(id, {
        name: poolName.trim() || id,
        api: poolApi,
        strategy,
        affinity,
        members: selectedMembers.map(providerId => ({ providerId, enabled: true })),
        ...(modelMap ? { modelMap } : {}),
      })
      resetForm()
      props.onMessage(`已保存路由池 ${id}（包含 ${selectedMembers.length} 个上游成员）`)
      await refreshStatus()
      props.onRefresh()
    } catch (e) {
      props.onMessage(e instanceof Error ? e.message : String(e))
    }
  }

  const handleReset = async (candidateId?: string) => {
    try {
      const next = await govApi.resetRoutingState(candidateId)
      setStatus(next)
      props.onMessage(candidateId ? `已恢复候选 ${candidateId} 路由状态` : '已清空全部路由冷却与禁用状态')
    } catch (e) { props.onMessage(e instanceof Error ? e.message : String(e)) }
  }

  return (
    <section className="gov-section">
      <div className="gov-section-head">
        <h3 className="gov-section-title">同协议中转路由池与容灾状态（{pools.length}）</h3>
        <div className="topbar-group">
          <span className="pill mono">{status?.proxyActive ? '回环代理就绪' : '按需代理'}</span>
          <button type="button" className="btn btn-ghost btn-xs" onClick={() => void refreshStatus()}><RefreshCw size={12} /> 刷新状态</button>
          {degradedEntries.length > 0 && (
            <button type="button" className="btn btn-xs" onClick={() => void handleReset()}><RotateCcw size={12} /> 全部复位</button>
          )}
        </div>
      </div>

      {pools.length > 0 && (
        <div className="gov-list">
          {pools.map(pool => (
            <div key={pool.id} className="gov-row">
              <div className="gov-row-main">
                <span className="gov-row-title">
                  {pool.name} <span className="pill mono">{pool.api}</span> <span className="pill mono">{pool.strategy}</span>
                </span>
                <span className="gov-row-sub mono">
                  ID: {pool.id} · 成员: {pool.members.map(m => m.providerId).join(' → ')} · {pool.models.length} 个模型
                </span>
              </div>
              <div className="topbar-group">
                <button type="button" className="btn btn-ghost btn-xs" onClick={() => {
                  setEditingPoolId(pool.id); setPoolId(pool.id); setPoolName(pool.name); setPoolApi(pool.api)
                  setStrategy(pool.strategy); setAffinity(pool.affinity)
                  setSelectedMembers(pool.members.map(m => m.providerId))
                  setModelMapText(Object.entries(pool.modelMap ?? {}).map(([k, v]) => `${k}=${v}`).join('\n'))
                }}>编辑</button>
                {confirmDelete === pool.id ? (
                  <>
                    <button type="button" className="btn btn-danger btn-xs" onClick={async () => {
                      setConfirmDelete(null); await govApi.deleteRoutingPool(pool.id); await refreshStatus(); props.onRefresh()
                    }}>确认删除</button>
                    <button type="button" className="btn btn-ghost btn-xs" onClick={() => setConfirmDelete(null)}>取消</button>
                  </>
                ) : (
                  <button type="button" className="btn btn-ghost btn-xs" onClick={() => setConfirmDelete(pool.id)}><Trash2 size={12} /></button>
                )}
              </div>
            </div>
          ))}
        </div>
      )}

      {degradedEntries.length > 0 && (
        <div className="gov-list">
          {degradedEntries.map(([cid, st]) => (
            <div key={cid} className="gov-row">
              <div className="gov-row-main">
                <span className="gov-row-title mono">
                  {cid} <span className={`pill ${st.disabled ? 'pill-rust' : 'pill-brass'}`}>{st.disabled ? '鉴权停用 (401/403)' : `冷却 ${Math.ceil(st.coolingMs / 1000)}s (${st.cooldownKind ?? 'rate'})`}</span>
                </span>
                <span className="gov-row-sub mono">{st.lastError ?? `连续失败 ${st.strikes} 次`}</span>
              </div>
              <button type="button" className="btn btn-xs" onClick={() => void handleReset(cid)}><RotateCcw size={12} /> 恢复</button>
            </div>
          ))}
        </div>
      )}

      <details className="gov-details" open={editingPoolId !== null}>
        <summary>{editingPoolId ? `编辑路由池：${editingPoolId}` : '新建同协议多中转容灾路由池'}</summary>
        <div className="gov-details-body">
          <div className="field-row">
            <input className="input mono" value={poolId} disabled={Boolean(editingPoolId)} onChange={e => setPoolId(e.target.value)} placeholder="路由池 ID（如 claude-pool）" />
            <input className="input" value={poolName} onChange={e => setPoolName(e.target.value)} placeholder="显示名称（如 Claude 双中转池）" />
          </div>
          <div className="field-row">
            <select className="select mono" aria-label="路由池协议" value={poolApi} onChange={e => { setPoolApi(e.target.value); setSelectedMembers([]) }}>
              {PROTOCOLS.map(pr => <option key={pr} value={pr}>{pr}</option>)}
            </select>
            <div className="gov-seg-labeled">
              <span className="gov-seg-label">策略</span>
              <SegmentedControl size="xs" testId="pool-strategy-seg" ariaLabel="路由调度策略"
                options={STRATEGIES} value={strategy} onChange={setStrategy} />
            </div>
            <div className="gov-seg-labeled">
              <span className="gov-seg-label">亲和</span>
              <SegmentedControl size="xs" testId="pool-affinity-seg" ariaLabel="路由亲和策略"
                options={AFFINITIES} value={affinity} onChange={setAffinity} />
            </div>
          </div>
          <div className="gov-sec-block">
            <span className="gov-sec-label">选择成员接口（仅显示同协议 {poolApi}，禁止跨协议混池）</span>
            <div className="topbar-group">
              {compatibleProviders.length === 0 ? (
                <span className="gov-row-sub">暂无 {poolApi} 接口，请先在上方添加至少 1 个同协议中转站。</span>
              ) : compatibleProviders.map(p => (
                <button key={p.id} type="button" className={selectedMembers.includes(p.id) ? 'btn btn-primary btn-xs' : 'btn btn-ghost btn-xs'} onClick={() => toggleMember(p.id)}>
                  {selectedMembers.includes(p.id) ? `✓ ${p.id}` : p.id}
                </button>
              ))}
            </div>
          </div>
          <textarea className="gov-textarea mono" value={modelMapText} onChange={e => setModelMapText(e.target.value)} placeholder="可选：模型别名映射（每行一条，格式 alias=upstream-model，支持 * 通配符）" />
          <div className="topbar-group">
            <button type="button" className="btn btn-primary btn-xs" onClick={() => void savePool()}>{editingPoolId ? '更新路由池' : '保存路由池'}</button>
            {editingPoolId && <button type="button" className="btn btn-ghost btn-xs" onClick={resetForm}>取消编辑</button>}
          </div>
        </div>
      </details>

      {traces.length > 0 && (
        <details className="gov-details">
          <summary><Activity size={12} /> 最近路由轨迹（{traces.length} / 60）</summary>
          <div className="gov-details-body">
            {traces.slice(-15).reverse().map(t => (
              <div key={t.id} className="gov-row">
                <div className="gov-row-main">
                  <span className="gov-row-title mono">#{t.id} {t.targetId} · {t.requestedModel || '-'} → {t.winnerId ?? '失败'} ({t.status}, {t.durationMs}ms)</span>
                  <span className="gov-row-sub mono">亲和: {t.affinity.why}{t.lockedFamily ? ` · 锁族:${t.lockedFamily}` : ''} · 尝试: {t.tries.map(x => `${x.candidateId}:${x.ok ? 'ok' : (x.verdict ?? x.status)}`).join(' → ')}</span>
                </div>
              </div>
            ))}
          </div>
        </details>
      )}
    </section>
  )
}
