import { RefreshCw, RotateCcw, Search, Sparkles } from 'lucide-react'
import { useState } from 'react'
import { govApi } from '../../lib/api-gov'
import type { MemoryBelievabilityMetrics, MemoryCommitInfo, MemoryDreamerStatus, MemoryRecallResponse } from '../../types'

const LAYER_LABELS: Record<string, string> = { m1: '事实与背景', m2: '习惯偏好', m3: '项目档案', m4: '经验规律' }
function fmtTime(iso?: string): string {
  if (!iso) return ''
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
}

export function MemoryAdvancedDrawer(props: {
  readonly dreamer?: MemoryDreamerStatus; readonly memoryDir?: string
  readonly metrics: MemoryBelievabilityMetrics | null; readonly history: MemoryCommitInfo[] | null
  readonly includeInvalidated: boolean; readonly onToggleInvalidated: (next: boolean) => void
  readonly onRefresh: (showInv?: boolean) => Promise<void>; readonly onMessage: (msg: string) => void
  readonly renderStatement: (text: string) => unknown
}) {
  const [dreamBusy, setDreamBusy] = useState(false)
  const [confirmRevertHash, setConfirmRevertHash] = useState<string | null>(null)
  const [recallQ, setRecallQ] = useState('')
  const [recallRes, setRecallRes] = useState<MemoryRecallResponse | null>(null)
  const [recallErr, setRecallErr] = useState('')

  const runDream = async () => {
    setDreamBusy(true); props.onMessage('正在从历史会话提炼并校验长期记忆…')
    try {
      const res = await govApi.memoryDream(true)
      props.onMessage(res.skipped ? (res.reason || '当前没有新增会话需要整理') : `整理完成：提炼 ${res.report?.extracted ?? 0} 条，新增 ${res.report?.accepted ?? 0} 条`)
      await props.onRefresh(props.includeInvalidated)
    } catch (e) { props.onMessage(`整理失败：${e instanceof Error ? e.message : String(e)}`) }
    finally { setDreamBusy(false) }
  }
  const runRecall = async () => {
    const q = recallQ.trim()
    if (!q) { setRecallRes(null); setRecallErr(''); return }
    try { setRecallRes(await govApi.memoryRecall(q)); setRecallErr('') }
    catch (e) { setRecallErr(e instanceof Error ? e.message : String(e)) }
  }

  const rateText = typeof props.metrics?.repeatQuestionRate === 'number' ? `${(props.metrics.repeatQuestionRate * 100).toFixed(1)}%` : '—'
  const rateSub = typeof props.metrics?.totalQuestions === 'number' ? `${props.metrics.repeatQuestions ?? 0}/${props.metrics.totalQuestions}` : '等待样本'

  return (
    <details className="gov-details" data-testid="memory-advanced-drawer">
      <summary>维护与高级诊断</summary>
      <div className="gov-details-body">
        <div className="gov-section-head">
          <div>
            <div className="gov-section-title">自动整理与巩固</div>
            <div className="gov-row-sub">
              {!props.dreamer ? '空闲，可随时手动整理记忆。'
                : props.dreamer.running ? '正在后台整理记忆…'
                  : props.dreamer.lastReport ? `上次整理：提炼 ${props.dreamer.lastReport.extracted} 条，新增 ${props.dreamer.lastReport.accepted} 条`
                    : '空闲，将在对话闲置时或点击右侧按钮整理。'}
            </div>
          </div>
          <div className="topbar-group">
            <label className="check-label"><input type="checkbox" checked={props.includeInvalidated} onChange={e => props.onToggleInvalidated(e.target.checked)} />显示已忘掉</label>
            <button type="button" className="btn btn-ghost btn-xs" onClick={() => void props.onRefresh(props.includeInvalidated)}><RefreshCw size={12} /> 刷新</button>
            <button type="button" className="btn btn-primary btn-xs" disabled={dreamBusy} onClick={() => void runDream()}><Sparkles size={12} /> {dreamBusy ? '整理中…' : '立即整理记忆'}</button>
          </div>
        </div>
        <div className="metric-strip">
          <div className="metric-card"><span className="metric-label">重复提问率</span><span className="metric-value mono">{rateText}</span><span className="gov-row-sub mono">{rateSub}</span></div>
          <div className="metric-card"><span className="metric-label">假回忆数</span><span className={`metric-value mono${(props.metrics?.falseRecallCount ?? 0) > 0 ? ' is-warn' : ''}`}>{props.metrics?.falseRecallCount ?? '—'}</span><span className="gov-row-sub">被纠正/否定召回</span></div>
          <div className="metric-card"><span className="metric-label">近 7 天纠正</span><span className="metric-value mono">{props.metrics?.weeklyCorrectedMemories ?? '—'}</span><span className="gov-row-sub">撤销/修正记录</span></div>
        </div>
        <div className="gov-section">
          <div className="gov-section-title">测试记忆召回</div>
          <div className="topbar-group">
            <input className="input" value={recallQ} onChange={e => setRecallQ(e.target.value)} placeholder="输入关键词测试召回与注入片段…" onKeyDown={e => { if (e.key === 'Enter') void runRecall() }} />
            <button type="button" className="btn btn-sm" onClick={() => void runRecall()}><Search size={13} /> 检索</button>
          </div>
          {recallErr && <div className="banner-err">{recallErr}</div>}
          {recallRes && (
            <div className="gov-section">
              <div className="gov-row-sub">匹配 {recallRes.entries.length} 条（常驻 {recallRes.residentEntries?.length ?? 0} / 触发 {recallRes.triggeredEntries?.length ?? 0} / 检索 {recallRes.retrievedEntries?.length ?? 0}）</div>
              {recallRes.entries.length > 0 && (
                <div className="gov-list">
                  {recallRes.entries.slice(0, 8).map(e => (
                    <div key={e.id} className="gov-row">
                      <div className="gov-row-main">
                        <span className="gov-row-title"><span className="pill">{LAYER_LABELS[e.layer] ?? '记忆'}</span> {props.renderStatement(e.statement) as never}</span>
                      </div>
                    </div>
                  ))}
                </div>
              )}
              {recallRes.text.trim() && (
                <details className="gov-details" open={recallRes.entries.length === 0}>
                  <summary>查看注入片段</summary>
                  <pre className="gov-pre mono">{recallRes.text.trim()}</pre>
                </details>
              )}
            </div>
          )}
        </div>
        <div className="gov-section">
          <div className="gov-section-title">恢复历史版本（{props.history?.length ?? 0}）</div>
          {!props.history ? <div className="muted">正在读取历史记录…</div>
            : props.history.length === 0 ? <div className="muted">暂无可恢复的历史版本。</div>
              : (
                <div className="gov-list">
                  {props.history.map(c => (
                    <div key={c.hash} className="gov-row">
                      <div className="gov-row-main">
                        <span className="gov-row-title">{c.subject || '记忆变更记录'}</span>
                        <span className="gov-row-sub mono">{c.at ? fmtTime(c.at) : c.shortHash || c.hash.slice(0, 7)}</span>
                      </div>
                      <div className="topbar-group">
                        {!c.revertable ? <span className="pill pill-slate">基础记录</span>
                          : confirmRevertHash === c.hash ? (
                            <>
                              <button
                                type="button" className="btn btn-danger btn-xs"
                                onClick={async () => {
                                  setConfirmRevertHash(null)
                                  try { await govApi.revertMemoryCommit(c.hash); props.onMessage('已恢复到此版本前'); await props.onRefresh(props.includeInvalidated) }
                                  catch (err) { props.onMessage(`恢复失败：${err instanceof Error ? err.message : String(err)}`) }
                                }}
                              >确认恢复</button>
                              <button type="button" className="btn btn-ghost btn-xs" onClick={() => setConfirmRevertHash(null)}>取消</button>
                            </>
                          ) : <button type="button" className="btn btn-ghost btn-xs" onClick={() => setConfirmRevertHash(c.hash)}><RotateCcw size={12} /> 恢复到此版本前</button>}
                      </div>
                    </div>
                  ))}
                </div>
              )}
        </div>
        {props.memoryDir && <div className="gov-row-sub mono">本地记忆目录：{props.memoryDir}</div>}
      </div>
    </details>
  )
}
