/** 总秘对话流内 M6 记忆冲突轻卡：总秘空闲时在流底就地二选一，避免专门钻进治理弹窗。 */
import { GitCompareArrows, X } from 'lucide-react'
import { useState } from 'react'
import type { MemoryAttentionView } from '../../types'

export function MemoryConflictBanner(props: {
  readonly items: readonly MemoryAttentionView[]
  readonly secBusy: boolean
  readonly onResolve: (id: string, action: 'approve' | 'dismiss') => Promise<void>
  readonly onToast?: (msg: string) => void
}) {
  const [dismissed, setDismissed] = useState<Record<string, boolean>>({})
  const [busyId, setBusyId] = useState('')

  if (props.secBusy) return null
  const conflicts = props.items.filter(
    a => a.kind === 'conflict' && (a.status === 'pending' || a.status === 'asked') && !dismissed[a.id],
  )
  const item = conflicts[0]
  if (!item) return null

  const detail = item.question ?? item.summary ?? item.statement ?? item.id
  const act = async (action: 'approve' | 'dismiss') => {
    setBusyId(item.id)
    try { await props.onResolve(item.id, action) }
    catch (e) { props.onToast?.(e instanceof Error ? e.message : String(e)) }
    finally { setBusyId('') }
  }

  return (
    <div className="inline-stage-stack" aria-label="记忆冲突待确认">
      <section className="inline-stage-card is-warn" data-testid="memory-conflict-banner" role="region">
        <div className="inline-stage-head">
          <div className="topbar-group">
            <span className="pill pill-brass"><GitCompareArrows size={11} /> 记忆冲突{conflicts.length > 1 ? ` (${conflicts.length})` : ''}</span>
            <strong className="inline-stage-title">检测到同主题冲突，请就地选边</strong>
          </div>
          <div className="inline-stage-actions">
            <button type="button" className="btn btn-primary btn-xs" data-testid={`conflict-approve-${item.id}`} disabled={busyId === item.id} onClick={() => void act('approve')}>
              采纳新记录
            </button>
            <button type="button" className="btn btn-ghost btn-xs" data-testid={`conflict-dismiss-${item.id}`} disabled={busyId === item.id} onClick={() => void act('dismiss')}>
              保留原记录
            </button>
            <button type="button" className="btn btn-ghost btn-xs" aria-label="暂缓处理记忆冲突" onClick={() => setDismissed(prev => ({ ...prev, [item.id]: true }))}>
              <X size={12} />
            </button>
          </div>
        </div>
        <div className="inline-stage-sub">{detail}</div>
      </section>
    </div>
  )
}
