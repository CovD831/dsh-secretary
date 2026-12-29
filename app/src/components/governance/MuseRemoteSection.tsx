/** Muse 外部代理窄白名单控制块：节点签发与撤销、远端出口开关、VPS 增量同步、L2 任务派发与 L4 未测诚实标注。 */
import { KeyRound, RefreshCw, Send, ShieldAlert, Trash2 } from 'lucide-react'
import { useCallback, useEffect, useState, type FormEvent } from 'react'
import {
  assignMuseTask, cancelMuseTask, fetchMuseStatus, issueMusePeer, revokeMusePeer,
  setMuseRemoteAllowed, syncMuseMailbox, type MuseStatusResponse,
} from '../../lib/api-media-muse'

export function MuseRemoteSection(props: { readonly compact?: boolean; readonly onMessage: (msg: string) => void }) {
  const [status, setStatus] = useState<MuseStatusResponse | null>(null)
  const [peerName, setPeerName] = useState('Muse')
  const [issuedToken, setIssuedToken] = useState('')
  const [taskTitle, setTaskTitle] = useState('')
  const [taskPrompt, setTaskPrompt] = useState('')
  const [busyKey, setBusyKey] = useState('')

  const reload = useCallback(async () => {
    try { setStatus(await fetchMuseStatus()) } catch { /* wait next action */ }
  }, [])

  useEffect(() => {
    void reload()
    const onBus = () => { void reload() }
    window.addEventListener('dsh:phase4-event', onBus)
    return () => { window.removeEventListener('dsh:phase4-event', onBus) }
  }, [reload])

  const run = async (key: string, fn: () => Promise<void>) => {
    setBusyKey(key)
    try { await fn() }
    catch (e) { props.onMessage(e instanceof Error ? e.message : String(e)) }
    finally { setBusyKey('') }
  }

  const handleToggleRemote = () => {
    if (!status) return
    void run('toggle', async () => {
      const next = await setMuseRemoteAllowed(!status.allowRemote)
      setStatus(next)
      props.onMessage(next.allowRemote ? '已放开过渡期公网 /mcp/muse 入口' : '已关闭公网 /mcp/muse 直连出口（本机与 VPS 边缘信箱仍可用）')
    })
  }

  const handleIssuePeer = (e: FormEvent) => {
    e.preventDefault()
    void run('issue', async () => {
      const res = await issueMusePeer(peerName.trim() || 'Muse')
      setStatus(res.status); setIssuedToken(res.plaintextToken)
      props.onMessage(`已签发 Muse 节点「${res.peer.name}」，令牌仅本次展示`)
    })
  }

  const handleRevokePeer = (id: string) => {
    void run(`rev:${id}`, async () => {
      const res = await revokeMusePeer(id)
      setStatus(res.status)
      props.onMessage('已撤销该 Muse 节点令牌')
    })
  }

  const handleAssignTask = (e: FormEvent) => {
    e.preventDefault()
    if (!taskTitle.trim() || !taskPrompt.trim()) return
    void run('task', async () => {
      const res = await assignMuseTask({ title: taskTitle.trim(), prompt: taskPrompt.trim() })
      setStatus(res.status); setTaskTitle(''); setTaskPrompt('')
      props.onMessage(`已写入待拉取队列：${res.task.title}`)
    })
  }

  const handleSync = () => {
    void run('sync', async () => {
      const res = await syncMuseMailbox()
      setStatus(res.status)
      props.onMessage(`边缘信箱同步完成（新增 ${res.synced} 条变更）`)
    })
  }

  return (
    <div className="gov-section" data-testid="muse-remote-section">
      <div className="gov-section-head">
        <h3 className="gov-section-title">Muse 外部代理边缘信箱与极窄接口</h3>
        <div className="topbar-group">
          <span className={`pill ${status?.relayConnected ? 'pill-sage' : ''}`}>
            {status?.relayConnected ? 'VPS 边缘信箱已同步' : '本机直连 /mcp/muse'}
          </span>
          <button type="button" className="btn btn-ghost btn-xs" disabled={Boolean(busyKey)} onClick={handleSync}>
            <RefreshCw size={11} /> 同步信箱
          </button>
        </div>
      </div>

      <div className="gov-card">
        <div className="gov-row-main">
          <span className="gov-row-title">
            <ShieldAlert size={13} />
            <strong>白名单工具与边界：L1 汇报 / L2 派发 / L3 提问就绪 · L4 任务控制未测（仅可见）</strong>
          </span>
          <span className="gov-row-sub">
            {status?.l4Notice || '回传内容强制标记 external_untrusted 进入 M6 待裁，经老板确认后方可采纳入长期记忆。'}
          </span>
        </div>
        <div className="topbar-group">
          <button type="button" className={`btn btn-xs ${status?.allowRemote ? 'btn-primary' : 'btn-ghost'}`} disabled={Boolean(busyKey)} onClick={handleToggleRemote}>
            {status?.allowRemote ? '已开放远端隧道 /mcp/muse' : '仅本机回环 / VPS 中继'}
          </button>
          <span className="gov-row-sub mono">入口：{status?.mcpPath ?? '/mcp/muse'} · 已同步游标 #{status?.lastSyncedSeq ?? 0}</span>
        </div>
      </div>

      <form className="gov-inline-form" onSubmit={handleIssuePeer}>
        <input className="input input-sm" placeholder="节点名称" value={peerName} onChange={e => setPeerName(e.target.value)} />
        <button type="submit" className="btn btn-primary btn-xs" disabled={Boolean(busyKey)}>
          <KeyRound size={11} /> 签发单次令牌
        </button>
      </form>

      {issuedToken && (
        <div className="gov-card" data-testid="muse-issued-token">
          <span className="gov-row-title">一次性 Bearer 令牌（服务端仅留 SHA-256 摘要，请立即复制给 Muse）：</span>
          <code className="mono">{issuedToken}</code>
        </div>
      )}

      {(status?.peers?.length ?? 0) > 0 && (
        <div className="gov-list">
          {(status?.peers ?? []).map(p => (
            <div key={p.id} className="gov-row">
              <div className="gov-row-main">
                <span className="gov-row-title"><strong>{p.name}</strong></span>
                <span className="gov-row-sub mono">{p.tokenMask}{p.lastSeenAt ? ` · 最近活跃 ${p.lastSeenAt}` : ''}</span>
              </div>
              <button type="button" className="btn btn-ghost btn-xs" disabled={Boolean(busyKey)} onClick={() => handleRevokePeer(p.id)}>
                <Trash2 size={11} /> 撤销
              </button>
            </div>
          ))}
        </div>
      )}

      {!props.compact && (
        <>
          <form className="gov-inline-form" onSubmit={handleAssignTask}>
            <input className="input input-sm" placeholder="指派标题" value={taskTitle} onChange={e => setTaskTitle(e.target.value)} />
            <input className="input input-sm" placeholder="发送给 Muse 的任务指令" value={taskPrompt} onChange={e => setTaskPrompt(e.target.value)} />
            <button type="submit" className="btn btn-xs" disabled={Boolean(busyKey) || !taskTitle.trim() || !taskPrompt.trim()}>
              <Send size={11} /> 派发队列
            </button>
          </form>

          {(status?.tasks?.length ?? 0) > 0 && (
            <div className="gov-list">
              {(status?.tasks ?? []).slice(0, 6).map(t => (
                <div key={t.id} className="gov-row">
                  <div className="gov-row-main">
                    <span className="gov-row-title">{t.title}</span>
                    <span className="gov-row-sub">{t.ackSummary || t.ackError || t.prompt}</span>
                  </div>
                  <div className="topbar-group">
                    <span className="pill">{t.status}{t.ackStatus ? `·${t.ackStatus}` : ''}</span>
                    {(t.status === 'queued' || t.status === 'leased') && (
                      <button type="button" className="btn btn-ghost btn-xs" disabled={Boolean(busyKey)} onClick={() => void run(`ct:${t.id}`, async () => { const r = await cancelMuseTask(t.id); setStatus(r.status) })}>
                        取消
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </>
      )}
    </div>
  )
}
