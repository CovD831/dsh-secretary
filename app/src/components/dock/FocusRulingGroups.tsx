/** 焦点收件箱 4 类一等裁决渲染器：缺件票 / 工具审批（含同类折叠一键全批）/ 秘书选型 / 异步提案。 */
import { ChevronDown, ChevronRight, KeyRound, ShieldAlert } from 'lucide-react'
import { useMemo, useState } from 'react'
import { partitionAndFoldRulings } from '../../lib/ruling-groups'
import type { ApprovalGrantScope, BlockedPrereqKind, ConnectorPromptMeta, RulingItem } from '../../types'
import { RulingOptions } from '../composer/RulingOptions'
import type { GovTabId } from '../governance/GovernanceModal'

const PREREQ_LABEL: Record<BlockedPrereqKind, string> = {
  missing_key: '缺密钥',
  auth_expired: '登录过期',
  budget_exhausted: '预算硬停',
  rate_limited: '订阅限流',
}

export interface FocusRulingGroupsProps {
  readonly rulings: readonly RulingItem[]
  readonly onResolveRuling: (id: string, decision: 'approve' | 'reject', falseBlock?: boolean, grantScope?: ApprovalGrantScope, selectedOptionId?: string, note?: string) => Promise<void>
  readonly onConnectPrompt?: (meta: ConnectorPromptMeta) => void
  readonly onOpenGov?: (tab: GovTabId) => void
  readonly onToast?: (msg: string) => void
}

export function FocusRulingGroups(props: FocusRulingGroupsProps) {
  const [expandedBatches, setExpandedBatches] = useState<Record<string, boolean>>({})
  const [rejectNotes, setRejectNotes] = useState<Record<string, string>>({})
  const [busyKey, setBusyKey] = useState('')
  const groups = useMemo(() => partitionAndFoldRulings(props.rulings), [props.rulings])

  const approveBatch = async (key: string, items: readonly RulingItem[]) => {
    setBusyKey(`batch:${key}`)
    try {
      for (const item of items) await props.onResolveRuling(item.id, 'approve', false, 'once')
      props.onToast?.(`已一键批准 ${items.length} 项同类操作`)
    } catch (e) { props.onToast?.(e instanceof Error ? e.message : String(e)) }
    finally { setBusyKey('') }
  }

  const handlePrereqFix = (r: RulingItem) => {
    if (r.connectorPrompt && props.onConnectPrompt) { props.onConnectPrompt(r.connectorPrompt); return }
    if (r.prereqKind === 'budget_exhausted' || r.prereqKind === 'rate_limited') props.onOpenGov?.('settings')
    else props.onOpenGov?.('connectors')
  }

  const renderSingleTool = (r: RulingItem) => (
    <div key={r.id} className="delivery-receipt" data-testid={`focus-tool-${r.id}`}>
      <div className="delivery-receipt-head">
        <span className="topbar-group">
          <span className="pill pill-rust">待裁决</span>
          {r.toolName && <span className="pill mono">{r.toolName}</span>}
        </span>
        {r.grantLabel && <span className="muted mono">{r.grantLabel}</span>}
      </div>
      <div className="delivery-receipt-lead">{r.question}</div>
      {r.inputSummary && <pre className="tool-pre">{r.inputSummary}</pre>}
      <input
        className="input input-sm"
        aria-label="拒绝附纠偏说明"
        placeholder="可选：填写拒绝纠偏说明…"
        value={rejectNotes[r.id] ?? ''}
        onChange={e => setRejectNotes(p => ({ ...p, [r.id]: e.target.value }))}
      />
      <div className="ruling-dock-actions">
        <button type="button" className="btn btn-primary btn-xs" onClick={() => void props.onResolveRuling(r.id, 'approve', false, 'once')}>允许本次</button>
        {(r.maxGrantScope === 'thread' || r.maxGrantScope === 'persistent') && (
          <button type="button" className="btn btn-xs" onClick={() => void props.onResolveRuling(r.id, 'approve', false, 'thread')}>允许此类（本会话）</button>
        )}
        {r.maxGrantScope === 'persistent' && (
          <button type="button" className="btn btn-xs" onClick={() => void props.onResolveRuling(r.id, 'approve', false, 'persistent')}>允许此类（永久）</button>
        )}
        <button type="button" className="btn btn-danger btn-xs" onClick={() => void props.onResolveRuling(r.id, 'reject', false, undefined, undefined, rejectNotes[r.id]?.trim() || undefined)}>
          {rejectNotes[r.id]?.trim() ? '拒绝并纠偏' : '拒绝'}
        </button>
      </div>
    </div>
  )

  return (
    <>
      {groups.prereqs.length > 0 && (
        <div className="field" data-testid="focus-prereq-section">
          <span className="field-label"><KeyRound size={12} /> 缺件阻塞票 ({groups.prereqs.length})</span>
          {groups.prereqs.map(r => {
            const pKind = r.prereqKind ?? 'missing_key'
            const fixText = pKind === 'budget_exhausted' ? '追加预算' : pKind === 'rate_limited' ? '切备胎模型' : '去补安全卡'
            return (
              <div key={r.id} className="delivery-receipt" data-testid={`focus-prereq-${r.id}`}>
                <div className="delivery-receipt-head">
                  <span className="topbar-group">
                    <span className="pill pill-rust">{PREREQ_LABEL[pKind]}</span>
                    {r.assetId && <span className="pill mono">{r.assetId}</span>}
                  </span>
                  <span className="muted">跨重启保留 · 补齐自动续跑</span>
                </div>
                <div className="delivery-receipt-lead">{r.question}</div>
                {r.inputSummary && <div className="gov-row-sub">{r.inputSummary}</div>}
                <div className="ruling-dock-actions">
                  <button type="button" className="btn btn-primary btn-xs" onClick={() => handlePrereqFix(r)}>{fixText}</button>
                  <button type="button" className="btn btn-xs" onClick={() => void props.onResolveRuling(r.id, 'approve')}>已补齐续跑</button>
                  <button type="button" className="btn btn-ghost btn-xs" onClick={() => void props.onResolveRuling(r.id, 'reject')}>取消任务</button>
                </div>
              </div>
            )
          })}
        </div>
      )}

      {groups.toolEntries.length > 0 && (
        <div className="field">
          <span className="field-label">待拍板审批 ({groups.toolEntries.reduce((s, e) => s + (e.kind === 'batch' ? e.items.length : 1), 0)})</span>
          {groups.toolEntries.map(entry => {
            if (entry.kind === 'single') return renderSingleTool(entry.ruling)
            const open = Boolean(expandedBatches[entry.key])
            return (
              <div key={entry.key} className="delivery-receipt" data-testid="ruling-batch-card">
                <div className="delivery-receipt-head">
                  <span className="topbar-group">
                    <span className="pill pill-brass tabular">同类审批 ×{entry.items.length}</span>
                    <strong>{entry.label}</strong>
                  </span>
                </div>
                <div className="delivery-receipt-lead">
                  {entry.items.map(i => i.question).slice(0, 2).join('；')}{entry.items.length > 2 ? '…' : ''}
                </div>
                <div className="ruling-dock-actions">
                  <button type="button" className="btn btn-primary btn-xs" data-testid="ruling-batch-approve-all" disabled={busyKey === `batch:${entry.key}`} onClick={() => void approveBatch(entry.key, entry.items)}>
                    {busyKey === `batch:${entry.key}` ? '批准中…' : `一键全批 (${entry.items.length})`}
                  </button>
                  <button type="button" className="btn btn-ghost btn-xs" data-testid="ruling-batch-toggle" onClick={() => setExpandedBatches(p => ({ ...p, [entry.key]: !open }))}>
                    {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />} {open ? '收起单批' : '展开单批'}
                  </button>
                </div>
                {open && entry.items.map(renderSingleTool)}
              </div>
            )
          })}
        </div>
      )}

      {groups.asks.length > 0 && (
        <div className="field">
          <span className="field-label">方案选型与提问 ({groups.asks.length})</span>
          {groups.asks.map(r => (
            <div key={r.id} className="delivery-receipt">
              <div className="delivery-receipt-head">
                <span className="pill pill-slate">待你选定</span>
              </div>
              <div className="delivery-receipt-lead">{r.question}</div>
              {r.options && r.options.length > 0 && (
                <RulingOptions options={r.options.slice(0, 3)} onSelect={optId => void props.onResolveRuling(r.id, 'approve', false, undefined, optId)} />
              )}
            </div>
          ))}
        </div>
      )}

      {groups.proposals.length > 0 && (
        <div className="field" data-testid="focus-proposal-section">
          <span className="field-label"><ShieldAlert size={12} /> 异步建议与外部回报 ({groups.proposals.length})</span>
          {groups.proposals.map(r => (
            <div key={r.id} className="delivery-receipt" data-testid={`focus-proposal-${r.id}`}>
              <div className="delivery-receipt-head">
                <span className="topbar-group">
                  <span className={`pill ${r.sourceTrust === 'external_untrusted' ? 'pill-rust' : 'pill-sage'}`}>
                    {r.sourceTrust === 'external_untrusted' ? '外部不可信源 · 仅提案' : '异步提案'}
                  </span>
                </span>
                <span className="muted">不阻塞主流程</span>
              </div>
              <div className="delivery-receipt-lead">{r.question}</div>
              {r.inputSummary && <div className="gov-row-sub">{r.inputSummary}</div>}
              <div className="ruling-dock-actions">
                <button type="button" className="btn btn-primary btn-xs" onClick={() => void props.onResolveRuling(r.id, 'approve')}>采纳</button>
                <button type="button" className="btn btn-ghost btn-xs" onClick={() => void props.onResolveRuling(r.id, 'reject')}>忽略</button>
              </div>
            </div>
          ))}
        </div>
      )}
    </>
  )
}
