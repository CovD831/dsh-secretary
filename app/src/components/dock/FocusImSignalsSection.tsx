/** 焦点收件箱「群聊情报待阅」分区：分级呈现未读 P0/P1 聚合信号与摘要，支持跟进/设提醒/归入事项/已读销账。 */
import { BellRing, Check, Clock, FileText, FolderPlus, MessageSquare } from 'lucide-react'
import { useState } from 'react'
import { ackImInbox } from '../../hooks/useImInbox'
import { api } from '../../lib/api'
import { opsRequestJson, type ImInboxOverview, type ImInboxSignalView } from '../../lib/api-inbound-signals'
import type { WorkItemRecord } from '../../types'

const PLAT_LABELS: Record<string, string> = { wechat: '微信', qq: 'QQ', telegram: 'Telegram', custom: '外部源' }

export interface FocusImSignalsSectionProps {
  readonly inbox: ImInboxOverview
  readonly openMatters: readonly WorkItemRecord[]
  readonly secBusy?: boolean
  readonly onOpenThread: (threadId: string) => void
  readonly onFollowUp?: (text: string) => Promise<void> | void
  readonly onRefreshFocus: () => void
  readonly onToast: (msg: string) => void
}

function prioPill(priority: string): { readonly cls: string; readonly label: string } {
  if (priority === 'P0') return { cls: 'pill-rust', label: 'P0 紧急群信号' }
  if (priority === 'P1') return { cls: 'pill-brass', label: 'P1 重点群信号' }
  return { cls: 'pill-slate', label: '群聊信号' }
}

export function FocusImSignalsSection(props: FocusImSignalsSectionProps) {
  const [busyKey, setBusyKey] = useState('')
  const [matterBySig, setMatterBySig] = useState<Record<string, string>>({})
  const { signals, latestDigest } = props.inbox
  if (signals.length === 0 && !latestDigest) return null

  const dispatchPrompt = async (prompt: string) => {
    if (props.onFollowUp) { await props.onFollowUp(prompt); return }
    const req = props.secBusy ? api.steerSecretaryChat(prompt, 'followUp') : api.sendSecretaryChat(prompt)
    void req.catch(err => props.onToast(err instanceof Error ? err.message : String(err)))
  }

  const runAction = async (key: string, fn: () => Promise<void>) => {
    setBusyKey(key)
    try { await fn() }
    catch (err) { props.onToast(err instanceof Error ? err.message : String(err)) }
    finally { setBusyKey('') }
  }

  const handleFollowUpSignal = (sig: ImInboxSignalView) => runAction(`go-${sig.signal_id}`, async () => {
    const plat = PLAT_LABELS[sig.platform] ?? '外部源'
    const prompt = `请帮我查证并跟进这条${plat}群聊信号（群：${sig.chat_name || '未命名'}；仅作参考核对，勿直接对外回复）：${sig.title}${sig.summary && sig.summary !== sig.title ? ` — ${sig.summary}` : ''}`
    await ackImInbox({ signalId: sig.signal_id })
    props.onOpenThread('secretary')
    await dispatchPrompt(prompt)
  })

  const handleRemindSignal = (sig: ImInboxSignalView) => runAction(`rem-${sig.signal_id}`, async () => {
    const targetMatterId = matterBySig[sig.signal_id] || props.openMatters[0]?.id || ''
    await api.createWatch({
      title: `[群聊] ${(sig.chat_name || sig.title).slice(0, 32)}：${(sig.summary || sig.title).slice(0, 60)}`,
      kind: 'reminder',
      urgency: 'now',
      dueAt: new Date(Date.now() + 30 * 60_000).toISOString(),
      ...(targetMatterId ? { workItemId: targetMatterId } : {}),
    })
    await ackImInbox({ signalId: sig.signal_id })
    props.onRefreshFocus()
    props.onToast('已设为 30 分钟后提醒追踪')
  })

  const handleAssignMatter = (sig: ImInboxSignalView) => runAction(`mat-${sig.signal_id}`, async () => {
    const plat = PLAT_LABELS[sig.platform] ?? '外部源'
    const noteText = `[${sig.priority}·${plat}] ${sig.chat_name || '群聊'}：${sig.summary.slice(0, 160)}`
    const targetId = matterBySig[sig.signal_id] || props.openMatters[0]?.id || ''
    if (targetId) {
      await opsRequestJson(`/api/work-items/${encodeURIComponent(targetId)}/notes`, {
        method: 'POST', body: JSON.stringify({ text: noteText }),
      })
    } else {
      await api.createWorkItem({
        kind: 'matter', spaceKind: 'general',
        title: `跟进群聊：${(sig.chat_name || sig.title).slice(0, 40)}`,
        doneMeans: '跟进确认群聊提及事项并闭环', note: noteText,
      })
    }
    await ackImInbox({ signalId: sig.signal_id })
    props.onRefreshFocus()
    props.onToast('已归入长期事项')
  })

  const handleAck = (opts: { signalId?: string; digestId?: string; all?: boolean }, toast: string) =>
    runAction(`ack-${opts.signalId ?? opts.digestId ?? 'all'}`, async () => {
      await ackImInbox(opts)
      props.onToast(toast)
    })

  const handleFollowUpDigest = () => latestDigest && runAction(`dig-${latestDigest.digest_id}`, async () => {
    const prompt = `请帮我把这条群聊时段摘要提炼成重点结论和待办（仅作参考核对，勿直接对外回复）：${latestDigest.headline}`
    await ackImInbox({ digestId: latestDigest.digest_id })
    props.onOpenThread('secretary')
    await dispatchPrompt(prompt)
  })

  return (
    <div className="field" data-testid="focus-im-signals-section">
      <div className="delivery-receipt-head">
        <span className="field-label"><BellRing size={12} /> 群聊情报待阅 ({signals.length})</span>
        <button type="button" className="btn btn-ghost btn-xs" disabled={Boolean(busyKey)} onClick={() => void handleAck({ all: true }, '已全部标为已读')}>
          <Check size={12} /> 全部已读
        </button>
      </div>

      {signals.map(sig => {
        const badge = prioPill(sig.priority)
        const plat = PLAT_LABELS[sig.platform] ?? '外部源'
        const cnt = sig.message_count ?? 1
        const selectedMatter = matterBySig[sig.signal_id] ?? props.openMatters[0]?.id ?? ''
        return (
          <div key={sig.signal_id} className="delivery-receipt" data-testid={`focus-im-card-${sig.signal_id}`}>
            <div className="delivery-receipt-head">
              <span className="topbar-group">
                <span className={`pill ${badge.cls}`}>{badge.label}</span>
                <strong>{sig.chat_name || sig.title}</strong>
                {sig.is_mention && <span className="pill pill-brass">@提及你</span>}
                {cnt > 1 && <span className="pill pill-slate tabular">合并 {cnt} 条</span>}
                {sig.truncated && <span className="pill pill-brass">长文已截断</span>}
                {(sig.media_types?.length ?? 0) > 0 && <span className="pill">含媒体附件</span>}
                <span className="pill">外部不可信源</span>
              </span>
              <span className="muted mono">{plat}</span>
            </div>
            <div className="delivery-receipt-lead">{sig.summary}</div>
            {sig.suggested_action && <div className="nav-row-meta">建议：{sig.suggested_action}</div>}
            {sig.raw_excerpt && (
              <details className="feed-raw-details">
                <summary>查看聚合上下文摘录</summary>
                <pre className="tool-pre">{sig.raw_excerpt}</pre>
              </details>
            )}
            <div className="ruling-dock-actions">
              <button type="button" className="btn btn-primary btn-xs" disabled={Boolean(busyKey)} onClick={() => void handleFollowUpSignal(sig)}>
                <MessageSquare size={12} /> 交给总秘跟进
              </button>
              <button type="button" className="btn btn-xs" disabled={Boolean(busyKey)} onClick={() => void handleRemindSignal(sig)}>
                <Clock size={12} /> 稍后提醒我
              </button>
              {props.openMatters.length > 1 && (
                <select className="select select-sm" aria-label="选择归入事项" value={selectedMatter} onChange={e => setMatterBySig(prev => ({ ...prev, [sig.signal_id]: e.target.value }))}>
                  {props.openMatters.map(m => <option key={m.id} value={m.id}>{m.title}</option>)}
                </select>
              )}
              <button type="button" className="btn btn-xs" disabled={Boolean(busyKey)} onClick={() => void handleAssignMatter(sig)}>
                <FolderPlus size={12} /> 归入事项
              </button>
              <button type="button" className="btn btn-ghost btn-xs" disabled={Boolean(busyKey)} onClick={() => void handleAck({ signalId: sig.signal_id }, '已标为已读')}>
                已读忽略
              </button>
            </div>
          </div>
        )
      })}

      {latestDigest && (
        <div className="delivery-receipt" data-testid="focus-im-digest-card">
          <div className="delivery-receipt-head">
            <span className="topbar-group">
              <FileText size={12} />
              <span className="pill pill-sage">群聊时段摘要</span>
              <strong>{latestDigest.headline}</strong>
            </span>
            <span className="muted mono tabular">{latestDigest.chat_count} 群 · {latestDigest.message_count} 条</span>
          </div>
          {latestDigest.markdown && (
            <details className="feed-raw-details">
              <summary>展开完整摘要原文</summary>
              <pre className="tool-pre">{latestDigest.markdown}</pre>
            </details>
          )}
          <div className="ruling-dock-actions">
            <button type="button" className="btn btn-primary btn-xs" disabled={Boolean(busyKey)} onClick={() => void handleFollowUpDigest()}>
              让总秘提炼待办
            </button>
            <button type="button" className="btn btn-ghost btn-xs" disabled={Boolean(busyKey)} onClick={() => void handleAck({ digestId: latestDigest.digest_id }, '摘要已标为已读')}>
              标为已读
            </button>
          </div>
        </div>
      )}
    </div>
  )
}