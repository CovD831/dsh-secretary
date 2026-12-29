import { Pencil, Pin, Plus, Search, Trash2, Undo2, X } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { api } from '../../lib/api'
import { govApi } from '../../lib/api-gov'
import type { AppSettings, MemoryBelievabilityMetrics, MemoryCommitInfo, MemoryFactView, MemoryListResponse } from '../../types'
import { MemoryAdvancedDrawer } from './MemoryAdvancedDrawer'
import { SegmentedControl } from './SegmentedControl'

type LayerKey = 'all' | 'm2' | 'm1' | 'm3' | 'm4'
type ConcreteLayer = 'm1' | 'm2' | 'm3' | 'm4'
const ATTENTION_KIND_LABELS: Record<string, string> = {
  conflict: '记忆冲突', ruling: '待确认判断', verification: '待核实', 'deposit-proposal': '新习惯建议',
}

function renderStatement(text: string) {
  const parts = text.replace(/\*\*([^*]+)\*\*/g, '$1').split(/`([^`\n]+)`/g)
  return parts.length === 1 ? parts[0]!.replace(/`/g, '') : parts.map((p, i) => (i % 2 === 1 ? <code key={i} className="mono">{p}</code> : p.replace(/`/g, '')))
}
const formatScope = (scope?: string) => !scope || scope === 'global' ? '全局' : scope.startsWith('workspace:') ? scope.slice(10) : scope.startsWith('asset:') ? `资产 ${scope.slice(6)}` : scope
const scopeToWs = (scope?: string) => scope?.startsWith('workspace:') ? scope.slice(10) : undefined
const toLayer = (l: string): ConcreteLayer => (['m1', 'm2', 'm3', 'm4'].includes(l) ? l : 'm2') as ConcreteLayer
const extractProposal = (item: { proposedStatement?: string; question?: string }) =>
  item.proposedStatement?.trim() || (/vs\s*新提议「([\s\S]+)」$/u.exec(item.question ?? '')?.[1]?.trim() ?? '')

export function MemoryTab(props: { readonly onMessage: (msg: string) => void; readonly settings?: AppSettings; readonly onRefresh?: () => void }) {
  const [data, setData] = useState<MemoryListResponse | null>(null)
  const [metrics, setMetrics] = useState<MemoryBelievabilityMetrics | null>(null)
  const [history, setHistory] = useState<MemoryCommitInfo[] | null>(null)
  const [includeInvalidated, setIncludeInvalidated] = useState(false)
  const [layerFilter, setLayerFilter] = useState<LayerKey | 'asset'>('all')
  const [searchQ, setSearchQ] = useState('')
  const [adding, setAdding] = useState(false)
  const [newText, setNewText] = useState('')
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editText, setEditText] = useState('')
  const [expandedId, setExpandedId] = useState<string | null>(null)
  const [autoMem, setAutoMem] = useState(props.settings?.autoMemorize !== false)
  const [undoItem, setUndoItem] = useState<{ statement: string; layer: ConcreteLayer; workspaceKey?: string; resident?: boolean } | null>(null)

  useEffect(() => { setAutoMem(props.settings?.autoMemorize !== false) }, [props.settings?.autoMemorize])

  const refreshAll = useCallback(async (showInv = includeInvalidated) => {
    try {
      const [mem, met, hist] = await Promise.all([
        govApi.listMemory(showInv), govApi.memoryMetrics().catch(() => null), govApi.memoryHistory(15).catch(() => null),
      ])
      setData(mem); if (met) setMetrics(met); if (hist) setHistory(hist.items ?? [])
    } catch (e) { props.onMessage(`读取记忆失败：${e instanceof Error ? e.message : String(e)}`) }
  }, [includeInvalidated, props.onMessage])

  useEffect(() => { void refreshAll(includeInvalidated) }, [includeInvalidated])

  const toggleAutoMem = async () => {
    const prev = autoMem
    setAutoMem(!prev)
    try {
      await api.patchSettings({ autoMemorize: !prev })
      props.onMessage(!prev ? '已开启自动记忆' : '已暂停自动记忆（手动添加不受影响）')
      props.onRefresh?.()
    } catch (e) { setAutoMem(prev); props.onMessage(`切换失败：${e instanceof Error ? e.message : String(e)}`) }
  }

  const handleAdd = async () => {
    const statement = newText.trim()
    if (!statement) return
    const wsKey = layerFilter === 'm3' ? props.settings?.workspaces?.[0]?.id : undefined
    const layer: ConcreteLayer = layerFilter === 'all' || layerFilter === 'asset' || (layerFilter === 'm3' && !wsKey) ? 'm2' : layerFilter
    try {
      await govApi.createMemoryEntry({ statement, layer, ...(wsKey ? { workspaceKey: wsKey } : {}) })
      setNewText(''); setAdding(false); props.onMessage('已记住新内容')
      await refreshAll(includeInvalidated)
    } catch (e) { props.onMessage(`添加失败：${e instanceof Error ? e.message : String(e)}`) }
  }

  const handleEditCommit = async (entry: MemoryFactView) => {
    const statement = editText.trim()
    if (!statement || statement === entry.statement) { setEditingId(null); return }
    try {
      await govApi.updateMemoryEntry(entry.id, { statement, layer: toLayer(entry.layer), resident: entry.resident })
      setEditingId(null); props.onMessage('已更新记忆内容')
      await refreshAll(includeInvalidated)
    } catch (e) { props.onMessage(`更新失败：${e instanceof Error ? e.message : String(e)}`) }
  }

  const handleTogglePin = async (entry: MemoryFactView) => {
    try {
      if (entry.resident) await govApi.unpinMemory(entry.id)
      else await govApi.pinMemory(entry.id)
      props.onMessage(entry.resident ? '已取消常驻' : '已设为常驻记忆')
      await refreshAll(includeInvalidated)
    } catch (e) { props.onMessage(`操作失败：${e instanceof Error ? e.message : String(e)}`) }
  }

  const handleForget = async (entry: MemoryFactView) => {
    const workspaceKey = scopeToWs(entry.scope)
    setData(prev => prev ? { ...prev, entries: prev.entries.filter(x => x.id !== entry.id) } : prev)
    setUndoItem({ statement: entry.statement, layer: toLayer(entry.layer), ...(workspaceKey ? { workspaceKey } : {}), resident: entry.resident })
    try { await govApi.tombstoneMemory(entry.id); await refreshAll(includeInvalidated) }
    catch (e) { setUndoItem(null); props.onMessage(`忘掉失败：${e instanceof Error ? e.message : String(e)}`); await refreshAll(includeInvalidated) }
  }

  const handleAttention = async (id: string, action: 'approve' | 'dismiss') => {
    try { await govApi.memoryAttention(id, action); await refreshAll(includeInvalidated) }
    catch (e) { props.onMessage(`处理失败：${e instanceof Error ? e.message : String(e)}`) }
  }

  const handleUndo = async () => {
    if (!undoItem) return
    const target = undoItem
    setUndoItem(null)
    try {
      await govApi.createMemoryEntry(target)
      props.onMessage('已撤回并恢复记忆')
      await refreshAll(includeInvalidated)
    } catch (e) { props.onMessage(`撤回失败：${e instanceof Error ? e.message : String(e)}`) }
  }

  const q = searchQ.trim().toLowerCase()
  const filtered = (data?.entries ?? []).filter(e =>
    (layerFilter === 'all' || (layerFilter === 'asset' ? Boolean(e.scope?.startsWith('asset:')) : e.layer === layerFilter))
    && (!q || `${e.statement} ${formatScope(e.scope)}`.toLowerCase().includes(q)))
  const openAttention = (data?.attention ?? []).filter(a => a.status === 'pending' || a.status === 'asked')

  return (
    <div className="gov-section">
      <div className="gov-row-sub">真源裁决序：实时代码与测试 &gt; 仓库文档 &gt; 长期记忆（含资产档案）&gt; 本地缓存</div>
      <div className="mem-toolbar">
        <div className="vault-search-wrap">
          <Search size={13} className="vault-search-icon" />
          <input className="input vault-search-input" value={searchQ} onChange={e => setSearchQ(e.target.value)} placeholder="搜索记忆…" aria-label="搜索记忆" />
        </div>
        <button type="button" className="btn btn-primary btn-xs" onClick={() => setAdding(v => !v)}><Plus size={12} /> 添加</button>
        <label className="check-label mem-auto-toggle">
          <input type="checkbox" checked={autoMem} onChange={() => void toggleAutoMem()} aria-label="自动记忆" />自动记忆
        </label>
      </div>
      {adding && (
        <div className="mem-inline-add">
          <input
            className="input" autoFocus value={newText} onChange={e => setNewText(e.target.value)}
            placeholder="输入想记住的偏好、事实或规律，按回车添加…" aria-label="新记忆内容"
            onKeyDown={e => { if (e.key === 'Enter') void handleAdd(); if (e.key === 'Escape') { setAdding(false); setNewText('') } }}
          />
          <button type="button" className="btn btn-ghost btn-xs" onClick={() => { setAdding(false); setNewText('') }}>取消</button>
        </div>
      )}
      {undoItem && (
        <div className="mem-undo-bar" role="status">
          <span className="mem-undo-copy">已忘掉「{undoItem.statement}」</span>
          <div className="topbar-group">
            <button type="button" className="btn btn-xs" onClick={() => void handleUndo()}><Undo2 size={12} /> 撤回</button>
            <button type="button" className="btn btn-ghost btn-xs" aria-label="关闭提示" onClick={() => setUndoItem(null)}><X size={12} /></button>
          </div>
        </div>
      )}
      {openAttention.length > 0 && (
        <section className="gov-section">
          <h3 className="gov-section-title">待你确认（{openAttention.length}）</h3>
          <div className="gov-list">
            {openAttention.map(item => {
              const proposed = extractProposal(item)
              return (
                <div key={item.id} className="gov-row">
                  <div className="gov-row-main">
                    <span className="gov-row-title">
                      <span className={`pill ${item.kind === 'conflict' ? 'pill-rust' : 'pill-brass'}`}>{ATTENTION_KIND_LABELS[item.kind ?? ''] ?? '待确认'}</span>
                      <span>{item.question ?? item.summary ?? item.statement ?? item.id}</span>
                    </span>
                    {proposed && <span className="gov-row-sub">新提议：{proposed}</span>}
                  </div>
                  <div className="topbar-group">
                    <button type="button" className="btn btn-primary btn-xs" onClick={() => void handleAttention(item.id, 'approve')}>{item.kind === 'conflict' ? '采纳新提议' : '确认'}</button>
                    <button type="button" className="btn btn-ghost btn-xs" onClick={() => void handleAttention(item.id, 'dismiss')}>{item.kind === 'conflict' ? '保留现行' : '忽略'}</button>
                  </div>
                </div>
              )
            })}
          </div>
        </section>
      )}
      <div className="mem-filter-row">
        <SegmentedControl
          size="xs" ariaLabel="记忆分类" value={layerFilter} onChange={setLayerFilter}
          options={[{ value: 'all', label: '全部' }, { value: 'm2', label: '习惯偏好' }, { value: 'm1', label: '事实与背景' }, { value: 'm3', label: '项目档案' }, { value: 'asset', label: '资产档案' }, { value: 'm4', label: '经验规律' }]}
        />
      </div>
      {filtered.length === 0 ? (
        <div className="muted">{q ? '没有找到匹配的记忆。' : '当前分类暂无记忆。点击「+ 添加」或开启自动记忆即可积累。'}</div>
      ) : (
        <div className="gov-list">
          {filtered.map(e => {
            const invalidated = Boolean(e.invalidatedBy)
            const isEditing = editingId === e.id
            const isExpanded = expandedId === e.id
            return (
              <div key={e.id} className="gov-row mem-row">
                <div className="gov-row-main">
                  {isEditing ? (
                    <input
                      className="input" autoFocus value={editText} aria-label="编辑记忆内容" onChange={ev => setEditText(ev.target.value)}
                      onKeyDown={ev => { if (ev.key === 'Enter') void handleEditCommit(e); if (ev.key === 'Escape') setEditingId(null) }}
                    />
                  ) : (
                    <button type="button" className="mem-row-trigger" onClick={() => setExpandedId(isExpanded ? null : e.id)}>
                      <span className="gov-row-title">
                        <span>{renderStatement(e.statement)}</span>
                        {e.resident && <span className="pill pill-brass">常驻</span>}
                        {invalidated && <span className="pill pill-slate">已忘掉</span>}
                      </span>
                      <span className="gov-row-sub">{formatScope(e.scope)}</span>
                    </button>
                  )}
                  {isExpanded && e.verbatimQuote && <span className="gov-row-sub">原话：「{e.verbatimQuote}」</span>}
                  {isExpanded && invalidated && e.invalidationReason && <span className="gov-row-sub">原因：{e.invalidationReason}</span>}
                </div>
                {!invalidated && !isEditing && (
                  <div className="topbar-group">
                    <button type="button" className={`btn btn-ghost btn-xs${e.resident ? ' is-pinned' : ''}`} aria-label={e.resident ? '取消常驻' : '设为常驻'} title={e.resident ? '取消常驻' : '设为常驻'} onClick={() => void handleTogglePin(e)}><Pin size={12} /></button>
                    <button type="button" className="btn btn-ghost btn-xs" aria-label="编辑记忆" title="编辑记忆" onClick={() => { setEditingId(e.id); setEditText(e.statement) }}><Pencil size={12} /></button>
                    <button type="button" className="btn btn-ghost btn-xs" aria-label="忘掉记忆" title="忘掉记忆" onClick={() => void handleForget(e)}><Trash2 size={12} /></button>
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}
      <MemoryAdvancedDrawer
        dreamer={data?.dreamer} memoryDir={data?.memoryDir} metrics={metrics} history={history}
        includeInvalidated={includeInvalidated} onToggleInvalidated={setIncludeInvalidated}
        onRefresh={refreshAll} onMessage={props.onMessage} renderStatement={renderStatement}
      />
    </div>
  )
}
