/** 焦点收件箱「追踪关注事项」分区：支持挂载长期事项、即时检查与有用度反馈。 */
import { Bell, Check, ChevronRight, Plus, RefreshCw, ThumbsDown, ThumbsUp, Trash2, X } from 'lucide-react'
import { useState } from 'react'
import { api } from '../../lib/api'
import type { ThreadRecord, WatchItem, WorkItemRecord, WorkspaceDef } from '../../types'

interface FocusWatchSectionProps {
  readonly watches: readonly WatchItem[]
  readonly workItems: readonly WorkItemRecord[]
  readonly threads: readonly ThreadRecord[]
  readonly workspaces: readonly WorkspaceDef[]
  readonly onOpenThread: (threadId: string) => void
  readonly onRefreshFocus: () => void
  readonly onToast: (msg: string) => void
}

const KIND_LABELS: Record<WatchItem['kind'], string> = {
  reminder: '提醒', thread: '子会话', url: '网页', command: '命令',
}

export function FocusWatchSection(props: FocusWatchSectionProps) {
  const [adding, setAdding] = useState(false)
  const [title, setTitle] = useState('')
  const [kind, setKind] = useState<WatchItem['kind']>('reminder')
  const [dueMins, setDueMins] = useState('15')
  const [targetUrl, setTargetUrl] = useState('')
  const [checkCommand, setCheckCommand] = useState('')
  const [threadId, setThreadId] = useState('')
  const [workItemId, setWorkItemId] = useState('')
  const [onlyWhen, setOnlyWhen] = useState('')
  const [busyId, setBusyId] = useState('')

  const triggeredWatches = props.watches.filter(w => w.status === 'triggered')
  const activeWatches = props.watches.filter(w => w.status === 'active' || w.status === 'snoozed')
  const openMatters = props.workItems.filter(m => m.status !== 'done' && m.status !== 'cancelled')

  const handleCreateWatch = async () => {
    if (!title.trim()) { props.onToast('请先填写追踪标题'); return }
    try {
      const dueAt = kind === 'reminder'
        ? new Date(Date.now() + Math.max(1, Number(dueMins) || 15) * 60_000).toISOString()
        : undefined
      const linkedWsId = workItemId ? openMatters.find(m => m.id === workItemId)?.workspaceId : undefined
      await api.createWatch({
        title: title.trim(), kind, urgency: 'now',
        ...(dueAt ? { dueAt } : {}),
        ...(workItemId ? { workItemId } : {}),
        ...(kind === 'url' && targetUrl.trim() ? { targetUrl: targetUrl.trim() } : {}),
        ...(kind === 'command' && checkCommand.trim() ? { checkCommand: checkCommand.trim(), workspaceId: linkedWsId ?? props.workspaces[0]?.id } : {}),
        ...(kind === 'thread' && (threadId || props.threads[0]?.id) ? { threadId: threadId || props.threads[0]?.id } : {}),
        ...(onlyWhen.trim() ? { onlyWhen: onlyWhen.trim() } : {}),
      })
      setTitle(''); setTargetUrl(''); setCheckCommand(''); setOnlyWhen(''); setWorkItemId(''); setAdding(false)
      props.onRefreshFocus()
      props.onToast('已创建追踪事项')
    } catch (e) { props.onToast(e instanceof Error ? e.message : String(e)) }
  }

  const runWatchAction = async (id: string, fn: () => Promise<unknown>, okMsg: string) => {
    setBusyId(id)
    try { await fn(); props.onRefreshFocus(); props.onToast(okMsg) }
    catch (e) { props.onToast(e instanceof Error ? e.message : String(e)) }
    finally { setBusyId('') }
  }

  return (
    <div className="field">
      <div className="delivery-receipt-head">
        <span className="field-label"><Bell size={12} /> 追踪关注事项 ({triggeredWatches.length} 触发 / {activeWatches.length} 盯梢)</span>
        <button type="button" className="btn btn-ghost btn-xs" onClick={() => setAdding(v => !v)}>
          {adding ? <X size={12} /> : <Plus size={12} />} {adding ? '收起' : '新建追踪'}
        </button>
      </div>

      {adding && (
        <div className="delivery-receipt">
          <div className="field-row">
            <input className="input" value={title} onChange={e => setTitle(e.target.value)} placeholder="要追踪什么（如：15 分钟后复盘 / 盯状态页）" />
            <select className="select select-sm" value={kind} onChange={e => setKind(e.target.value as WatchItem['kind'])}>
              <option value="reminder">定时提醒</option>
              <option value="thread">盯子会话</option>
              <option value="url">盯公开网页</option>
              <option value="command">盯只读命令</option>
            </select>
          </div>
          {kind === 'reminder' && (
            <input className="input mono" value={dueMins} onChange={e => setDueMins(e.target.value)} placeholder="多少分钟后提醒（如 15）" />
          )}
          {kind === 'url' && (
            <input className="input mono" value={targetUrl} onChange={e => setTargetUrl(e.target.value)} placeholder="https://..." />
          )}
          {kind === 'command' && (
            <input className="input mono" value={checkCommand} onChange={e => setCheckCommand(e.target.value)} placeholder="安全只读命令（如 git status --short）" />
          )}
          {kind === 'thread' && (
            <select className="select select-sm" value={threadId || props.threads[0]?.id || ''} onChange={e => setThreadId(e.target.value)}>
              {props.threads.map(t => <option key={t.id} value={t.id}>{t.title}</option>)}
            </select>
          )}
          {openMatters.length > 0 && (
            <select className="select select-sm" value={workItemId} onChange={e => setWorkItemId(e.target.value)}>
              <option value="">独立追踪（不挂靠事项）</option>
              {openMatters.map(m => <option key={m.id} value={m.id}>#{m.number} {m.title}</option>)}
            </select>
          )}
          <div className="topbar-group">
            <input className="input" value={onlyWhen} onChange={e => setOnlyWhen(e.target.value)} placeholder="可选过滤条件：仅在命中该自然语言条件时打扰" />
            <button type="button" className="btn btn-primary btn-xs" onClick={() => void handleCreateWatch()}>保存</button>
          </div>
        </div>
      )}

      {[...triggeredWatches, ...activeWatches].map(w => {
        const linkedMatter = w.workItemId ? props.workItems.find(m => m.id === w.workItemId) : undefined
        return (
          <div key={w.id} className="delivery-receipt">
            <div className="delivery-receipt-head">
              <span className="topbar-group">
                <span className={`pill ${w.status === 'triggered' ? 'pill-rust' : 'pill-sage'}`}>
                  {w.status === 'triggered' ? 'Now' : KIND_LABELS[w.kind]}
                </span>
                {linkedMatter && <span className="pill">#{linkedMatter.number}</span>}
                <strong>{w.title}</strong>
              </span>
              <span className="topbar-group">
                <button type="button" className="btn btn-ghost btn-xs" disabled={busyId === w.id} title="立即检查" aria-label="立即检查" onClick={() => void runWatchAction(w.id, () => api.checkWatch(w.id), '已完成即时检查')}>
                  <RefreshCw size={12} />
                </button>
                <button type="button" className="btn btn-ghost btn-xs" disabled={busyId === w.id} title="标记完成" aria-label="标记完成" onClick={() => void runWatchAction(w.id, () => api.resolveWatch(w.id, 'done', { feedback: 'useful' }), '已标完成')}>
                  <Check size={12} />
                </button>
                <button type="button" className="btn btn-ghost btn-xs" disabled={busyId === w.id} title="取消追踪" aria-label="取消追踪" onClick={() => void runWatchAction(w.id, () => api.resolveWatch(w.id, 'cancel'), '已取消追踪')}>
                  <Trash2 size={12} />
                </button>
              </span>
            </div>
            {(w.lastObservation || w.onlyWhen || w.lastError) && (
              <div className="delivery-receipt-lead">
                {w.lastError ? `异常：${w.lastError}` : w.lastObservation ?? `条件：${w.onlyWhen}`}
              </div>
            )}
            <div className="topbar-group">
              {w.threadId && (
                <button type="button" className="btn btn-ghost btn-xs" onClick={() => props.onOpenThread(w.threadId!)}>
                  进入子会话 <ChevronRight size={12} />
                </button>
              )}
              {w.status === 'triggered' && (
                <>
                  <button type="button" className="btn btn-ghost btn-xs" onClick={() => void runWatchAction(w.id, () => api.resolveWatch(w.id, 'done', { feedback: 'useful' }), '已记有用并完成')}>
                    <ThumbsUp size={11} /> 有用
                  </button>
                  <button type="button" className="btn btn-ghost btn-xs" onClick={() => void runWatchAction(w.id, () => api.resolveWatch(w.id, 'cancel', { feedback: 'not_useful' }), '已记无用并关闭')}>
                    <ThumbsDown size={11} /> 无用
                  </button>
                </>
              )}
            </div>
          </div>
        )
      })}
    </div>
  )
}
