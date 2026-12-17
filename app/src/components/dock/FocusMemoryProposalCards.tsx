/** 收件箱专属 M6 待确认分诊卡与克制型护栏建议卡（严禁直出对话流，总秘忙时不弹、7 天静默防打扰）。 */
import { ShieldPlus, Sparkles } from 'lucide-react'
import { useState } from 'react'
import { proposalSnoozeKey, selectVisibleProposal, snoozeProposal } from '../../lib/focus-count'
import type { EvalProposalItem, MemoryAttentionView } from '../../types'

const KIND_PROMPTS: Record<string, { readonly badge: string; readonly prompt: string }> = {
  conflict: { badge: '记忆冲突', prompt: '检测到记忆冲突，是否采纳新记录？' },
  ruling: { badge: '规则判断', prompt: '需要你确认一条规则判断' },
  verification: { badge: '待核实', prompt: '待核实一条记忆是否仍然准确' },
  'deposit-proposal': { badge: '习惯建议', prompt: '我注意到一条可记作长期习惯的规律' },
}

interface FocusMemoryProposalCardsProps {
  readonly memoryAttention: readonly MemoryAttentionView[]
  readonly evalProposals: readonly EvalProposalItem[]
  readonly secBusy: boolean
  readonly onResolveMemoryAttention?: (id: string, action: 'approve' | 'dismiss') => Promise<void>
  readonly onAdoptProposal?: (item: EvalProposalItem) => Promise<void>
  readonly onOpenModules?: () => void
  readonly onToast: (msg: string) => void
}

export function FocusMemoryProposalCards(props: FocusMemoryProposalCardsProps) {
  const [busyId, setBusyId] = useState('')
  const [snoozedKeys, setSnoozedKeys] = useState<Record<string, boolean>>({})

  const openAttention = props.memoryAttention.filter(a => a.status === 'pending' || a.status === 'asked')
  const candidate = selectVisibleProposal(props.evalProposals, props.secBusy)
  const proposal = candidate && !snoozedKeys[proposalSnoozeKey(candidate)] ? candidate : undefined

  if (openAttention.length === 0 && !proposal) return null

  const handleResolve = async (id: string, action: 'approve' | 'dismiss') => {
    if (!props.onResolveMemoryAttention) return
    setBusyId(id)
    try { await props.onResolveMemoryAttention(id, action) }
    catch (e) { props.onToast(e instanceof Error ? e.message : String(e)) }
    finally { setBusyId('') }
  }

  const handleAdopt = async (item: EvalProposalItem) => {
    if (!props.onAdoptProposal) { props.onOpenModules?.(); return }
    const k = proposalSnoozeKey(item)
    setBusyId(k)
    try { await props.onAdoptProposal(item) }
    catch (e) { props.onToast(e instanceof Error ? e.message : String(e)) }
    finally { setBusyId('') }
  }

  return (
    <>
      {openAttention.length > 0 && (
        <div className="field">
          <span className="field-label"><Sparkles size={12} /> 记忆待确认 ({openAttention.length})</span>
          {openAttention.map(item => {
            const copy = KIND_PROMPTS[item.kind ?? ''] ?? { badge: '待确认', prompt: '有一条记忆需要你确认' }
            const detail = item.question ?? item.summary ?? item.statement ?? item.id
            const tone = item.kind === 'conflict' || item.kind === 'ruling' ? 'pill-rust' : 'pill-brass'
            return (
              <div key={item.id} className="delivery-receipt">
                <div className="delivery-receipt-head">
                  <span className="topbar-group">
                    <span className={`pill ${tone}`}>{copy.badge}</span>
                    <strong>{copy.prompt}</strong>
                  </span>
                </div>
                <div className="delivery-receipt-lead">{detail}</div>
                <div className="ruling-dock-actions">
                  <button
                    type="button" className="btn btn-primary btn-xs" disabled={busyId === item.id}
                    onClick={() => void handleResolve(item.id, 'approve')}
                  >
                    确认/记住
                  </button>
                  <button
                    type="button" className="btn btn-ghost btn-xs" disabled={busyId === item.id}
                    onClick={() => void handleResolve(item.id, 'dismiss')}
                  >
                    不用/忽略
                  </button>
                </div>
              </div>
            )
          })}
        </div>
      )}

      {proposal && (
        <div className="field">
          <span className="field-label"><ShieldPlus size={12} /> 护栏建议</span>
          <div className="delivery-receipt">
            <div className="delivery-receipt-head">
              <span className="topbar-group">
                <span className="pill pill-sage">经验沉淀</span>
                <strong>要不要把这条反复出现的经验存为自动护栏？先静默观察确认不误拦再自动拦截</strong>
              </span>
            </div>
            <div className="delivery-receipt-lead">{proposal.summary}</div>
            <div className="ruling-dock-actions">
              <button
                type="button" className="btn btn-primary btn-xs" disabled={busyId === proposalSnoozeKey(proposal)}
                onClick={() => void handleAdopt(proposal)}
              >
                去试跑配置
              </button>
              <button
                type="button" className="btn btn-ghost btn-xs"
                onClick={() => {
                  const key = proposalSnoozeKey(proposal)
                  snoozeProposal(key)
                  setSnoozedKeys(prev => ({ ...prev, [key]: true }))
                  props.onToast('已静默 7 天')
                }}
              >
                7 天内不再提示
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  )
}
