/** 长期记忆治理页签：可信度指标、自动整理与巩固、待你确认事项、分层记忆撤销、一键恢复与记忆召回验证。 */
import { RefreshCw, RotateCcw, Search, Sparkles } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { govApi } from '../../lib/api-gov'
import type {
  MemoryBelievabilityMetrics, MemoryCommitInfo, MemoryListResponse, MemoryRecallResponse,
} from '../../types'

const LAYER_LABELS: Record<string, string> = { m1: '事实与背景', m2: '习惯偏好', m3: '项目档案', m4: '经验规律' }
const ATTENTION_KIND_LABELS: Record<string, string> = {
  conflict: '记忆冲突',
  ruling: '待确认判断',
  verification: '待核实',
  'deposit-proposal': '新习惯建议',
}
type AttentionRow = MemoryListResponse['attention'][number] & { readonly kind?: string; readonly question?: string }
const fmtTime = (iso?: string) => {
  if (!iso) return ''
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
}
function renderStatement(text: string) {
  const parts = text.replace(/\*\*([^*]+)\*\*/g, '$1').split(/`([^`\n]+)`/g)
  return parts.length === 1 ? parts[0]!.replace(/`/g, '') : parts.map((p, i) => (i % 2 === 1 ? <code key={i} className="mono">{p}</code> : p.replace(/`/g, '')))
}

export function MemoryTab(props: { readonly onMessage: (msg: string) => void }) {
  const [data, setData] = useState<MemoryListResponse | null>(null)
  const [metrics, setMetrics] = useState<MemoryBelievabilityMetrics | null>(null)
  const [history, setHistory] = useState<MemoryCommitInfo[] | null>(null)
  const [includeInvalidated, setIncludeInvalidated] = useState(false)
  const [layerFilter, setLayerFilter] = useState<'all' | 'm2' | 'm1' | 'm3' | 'm4'>('all')
  const [dreamBusy, setDreamBusy] = useState(false)
  const [confirmEntryId, setConfirmEntryId] = useState<string | null>(null)
  const [confirmRevertHash, setConfirmRevertHash] = useState<string | null>(null)
  const [recallQ, setRecallQ] = useState('')
  const [recallRes, setRecallRes] = useState<MemoryRecallResponse | null>(null)
  const [recallErr, setRecallErr] = useState('')

  const refreshAll = useCallback(async (showInv = includeInvalidated, rerunRecall = false) => {
    try {
      const [mem, met, hist] = await Promise.all([
        govApi.listMemory(showInv),
        govApi.memoryMetrics().catch(() => null),
        govApi.memoryHistory(15).catch(() => null),
      ])
      setData(mem)
      if (met) setMetrics(met)
      if (hist) setHistory(hist.items ?? [])
      if (rerunRecall && recallQ.trim()) {
        govApi.memoryRecall(recallQ.trim()).then(r => { setRecallRes(r); setRecallErr('') }).catch(e => setRecallErr(e instanceof Error ? e.message : String(e)))
      }
    } catch (e) { props.onMessage(`读取记忆失败：${e instanceof Error ? e.message : String(e)}`) }
  }, [includeInvalidated, recallQ, props.onMessage])

  useEffect(() => { void refreshAll(includeInvalidated) }, [includeInvalidated])

  const runDream = async () => {
    setDreamBusy(true); props.onMessage('正在从历史会话提炼并校验长期记忆…')
    try {
      const res = await govApi.memoryDream(true)
      props.onMessage(res.skipped
        ? (res.reason || '当前没有新增会话需要巩固')
        : `做梦巩固完成（${res.report?.status ?? 'ok'}）：提炼 ${res.report?.extracted ?? 0} 条，准入 ${res.report?.accepted ?? 0} 条`)
      await refreshAll(includeInvalidated)
    } catch (e) { props.onMessage(`做梦失败：${e instanceof Error ? e.message : String(e)}`) }
    finally { setDreamBusy(false) }
  }

  const runRecall = async () => {
    const q = recallQ.trim()
    if (!q) { setRecallRes(null); setRecallErr(''); return }
    try { setRecallRes(await govApi.memoryRecall(q)); setRecallErr('') }
    catch (e) { setRecallErr(e instanceof Error ? e.message : String(e)) }
  }

  const allEntries = data?.entries ?? []
  const filteredEntries = layerFilter === 'all' ? allEntries : allEntries.filter(e => e.layer === layerFilter)
  const openAttention: readonly AttentionRow[] = (data?.attention ?? []).filter(a => a.status === 'pending' || a.status === 'asked')
  const dreamer = data?.dreamer
  const rateText = typeof metrics?.repeatQuestionRate === 'number' ? `${(metrics.repeatQuestionRate * 100).toFixed(1)}%` : '—'
  const rateSub = typeof metrics?.totalQuestions === 'number' ? `${metrics.repeatQuestions ?? 0}/${metrics.totalQuestions} (${metrics.windowDays ?? 7}d)` : '等待样本'

  return (
    <div className="gov-section">
      <div className="metric-strip">
        <div className="metric-card">
          <span className="metric-label">重复提问率</span>
          <span className="metric-value mono">{rateText}</span>
          <span className="gov-row-sub mono">{rateSub}</span>
        </div>
        <div className="metric-card">
          <span className="metric-label">假回忆数</span>
          <span className={`metric-value mono${(metrics?.falseRecallCount ?? 0) > 0 ? ' is-warn' : ''}`}>{metrics?.falseRecallCount ?? '—'}</span>
          <span className="gov-row-sub">被纠正/否定召回</span>
        </div>
        <div className="metric-card">
          <span className="metric-label">近 7 天纠正</span>
          <span className="metric-value mono">{metrics?.weeklyCorrectedMemories ?? '—'}</span>
          <span className="gov-row-sub">撤销/修正记录</span>
        </div>
      </div>

      <section className="gov-section">
        <div className="gov-section-head">
          <div>
            <h3 className="gov-section-title">自动整理与巩固</h3>
            <div className="gov-row-sub">
              {!dreamer ? '正在读取巩固状态…' : dreamer.running ? '自动做梦巩固进行中…'
                : dreamer.lastReport ? `上次巩固（${dreamer.lastReport.status}）：提炼 ${dreamer.lastReport.extracted} 条，准入 ${dreamer.lastReport.accepted} 条`
                  : '空闲，将在会话闲置时或点击右侧按钮巩固长期记忆。'}
            </div>
          </div>
          <div className="topbar-group">
            <label className="check-label">
              <input type="checkbox" checked={includeInvalidated} onChange={e => setIncludeInvalidated(e.target.checked)} />
              显示已撤销
            </label>
            <button type="button" className="btn btn-ghost btn-xs" onClick={() => void refreshAll(includeInvalidated)}>
              <RefreshCw size={12} /> 刷新
            </button>
            <button type="button" className="btn btn-primary btn-xs" disabled={dreamBusy} onClick={() => void runDream()}>
              <Sparkles size={12} /> {dreamBusy ? '巩固中…' : '立即巩固'}
            </button>
          </div>
        </div>
      </section>

      {openAttention.length > 0 && (
        <section className="gov-section">
          <h3 className="gov-section-title">待你确认（{openAttention.length}）</h3>
          <div className="gov-list">
            {openAttention.map(item => (
              <div key={item.id} className="gov-row">
                <div className="gov-row-main">
                  <span className="gov-row-title">
                    <span className={`pill ${item.kind === 'conflict' ? 'pill-rust' : 'pill-brass'}`} title={item.kind}>
                      {ATTENTION_KIND_LABELS[item.kind ?? ''] ?? '待确认'}
                    </span>{' '}
                    {item.question ?? item.summary ?? item.statement ?? item.id}
                  </span>
                </div>
                <div className="topbar-group">
                  <button type="button" className="btn btn-primary btn-xs" onClick={async () => { await govApi.memoryAttention(item.id, 'approve'); await refreshAll(includeInvalidated) }}>{item.kind === 'conflict' ? '采纳新提议' : '确认'}</button>
                  <button type="button" className="btn btn-ghost btn-xs" onClick={async () => { await govApi.memoryAttention(item.id, 'dismiss'); await refreshAll(includeInvalidated) }}>{item.kind === 'conflict' ? '保留现行' : '忽略'}</button>
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      <section className="gov-section">
        <div className="gov-section-head">
          <h3 className="gov-section-title">已记住的内容（{filteredEntries.length}）</h3>
          <div className="topbar-group">
            {([['all', `全部 ${allEntries.length}`], ['m2', '习惯偏好'], ['m1', '事实与背景'], ['m3', '项目档案'], ['m4', '经验规律']] as const).map(([k, label]) => (
              <button key={k} type="button" className={`btn btn-xs${layerFilter === k ? ' btn-primary' : ' btn-ghost'}`} title={k === 'all' ? undefined : k} onClick={() => setLayerFilter(k)}>
                {label}
              </button>
            ))}
          </div>
        </div>
        {filteredEntries.length === 0 ? (
          <div className="muted">当前分类尚无记忆条目。对话中告知长期偏好或点击「立即巩固」会自动沉淀。</div>
        ) : (
          <div className="gov-list">
            {filteredEntries.map(e => {
              const invalidated = Boolean(e.invalidatedBy)
              return (
                <div key={e.id} className="gov-card">
                  <div className="gov-card-head">
                    <div className="gov-card-meta">
                      <span className="pill" title={e.layer}>{LAYER_LABELS[e.layer] ?? e.layer}</span>
                      {e.resident && <span className="pill pill-brass">常驻注入</span>}
                      <span>{e.scope ?? 'global'}</span>
                      {e.observedAt && <span className="mono">{fmtTime(e.observedAt)}</span>}
                    </div>
                    <div className="topbar-group">
                      {invalidated ? (
                        <span className="pill pill-slate">已撤销</span>
                      ) : confirmEntryId === e.id ? (
                        <>
                          <button
                            type="button"
                            className="btn btn-danger btn-xs"
                            onClick={async () => {
                              setConfirmEntryId(null)
                              try {
                                await govApi.tombstoneMemory(e.id)
                                props.onMessage(`已撤销记忆条目 ${e.id}`)
                                await refreshAll(includeInvalidated, true)
                              } catch (err) { props.onMessage(`撤销失败：${err instanceof Error ? err.message : String(err)}`) }
                            }}
                          >
                            确认撤销
                          </button>
                          <button type="button" className="btn btn-ghost btn-xs" onClick={() => setConfirmEntryId(null)}>取消</button>
                        </>
                      ) : (
                        <button type="button" className="btn btn-ghost btn-xs" onClick={() => setConfirmEntryId(e.id)}>撤销</button>
                      )}
                    </div>
                  </div>
                  <div className="gov-row-title">{renderStatement(e.statement)}</div>
                  {e.verbatimQuote && <div className="gov-row-sub">原话引证：「{e.verbatimQuote}」</div>}
                  {invalidated && e.invalidationReason && <div className="gov-row-sub">撤销原因：{e.invalidationReason}</div>}
                </div>
              )
            })}
          </div>
        )}
      </section>

      <details className="gov-details">
        <summary title="基于 Git 提交历史的一键 git revert 回滚">修改历史与一键恢复（{history?.length ?? 0}）</summary>
        <div className="gov-details-body">
          {!history ? (
            <div className="muted">正在读取记忆 Git 提交历史…</div>
          ) : history.length === 0 ? (
            <div className="muted">暂无记忆 Git 提交记录。</div>
          ) : history.map(c => (
            <div key={c.hash} className="gov-card">
              <div className="gov-card-head">
                <span className="gov-row-title">
                  <span className="pill mono">{c.shortHash || c.hash.slice(0, 7)}</span> {c.subject || '(无提交说明)'}
                  {c.at && <span className="muted mono"> · {fmtTime(c.at)}</span>}
                </span>
                <div className="topbar-group">
                  {!c.revertable ? (
                    <span className="pill pill-slate" title="含 M0 事件脊提交，不可回滚">基础记录不可回滚</span>
                  ) : confirmRevertHash === c.hash ? (
                    <>
                      <button
                        type="button"
                        className="btn btn-danger btn-xs"
                        onClick={async () => {
                          setConfirmRevertHash(null)
                          try {
                            await govApi.revertMemoryCommit(c.hash)
                            props.onMessage(`已通过 git revert 撤销 ${c.shortHash || c.hash}`)
                            await refreshAll(includeInvalidated, true)
                          } catch (err) { props.onMessage(`git revert 失败：${err instanceof Error ? err.message : String(err)}`) }
                        }}
                      >
                        确认 git revert
                      </button>
                      <button type="button" className="btn btn-ghost btn-xs" onClick={() => setConfirmRevertHash(null)}>取消</button>
                    </>
                  ) : (
                    <button type="button" className="btn btn-ghost btn-xs" onClick={() => setConfirmRevertHash(c.hash)}>
                      <RotateCcw size={12} /> 撤销此提交
                    </button>
                  )}
                </div>
              </div>
              {c.files.length > 0 && <div className="gov-row-sub mono">{c.files.join(', ')}</div>}
            </div>
          ))}
        </div>
      </details>

      <section className="gov-section">
        <h3 className="gov-section-title">验证记忆召回</h3>
        <div className="topbar-group">
          <input
            className="input"
            value={recallQ}
            onChange={e => setRecallQ(e.target.value)}
            placeholder="输入关键词验证记忆召回与实际注入片段…"
            onKeyDown={e => { if (e.key === 'Enter') void runRecall() }}
          />
          <button type="button" className="btn btn-sm" onClick={() => void runRecall()}><Search size={13} /> 检索</button>
        </div>
        {recallErr && <div className="banner-err">{recallErr}</div>}
        {recallRes && (
          <div className="gov-section">
            <div className="gov-row-sub">
              匹配 {recallRes.entries.length} 条（常驻 {recallRes.residentEntries?.length ?? 0} / 触发 {recallRes.triggeredEntries?.length ?? 0} / 检索 {recallRes.retrievedEntries?.length ?? 0}）· 对话片段 {recallRes.transcriptHits?.length ?? 0} 条
            </div>
            {recallRes.entries.length > 0 && (
              <div className="gov-list">
                {recallRes.entries.slice(0, 8).map(e => (
                  <div key={e.id} className="gov-row">
                    <div className="gov-row-main">
                      <span className="gov-row-title"><span className="pill" title={e.layer}>{LAYER_LABELS[e.layer] ?? e.layer}</span> {renderStatement(e.statement)}</span>
                      <span className="gov-row-sub mono">{e.scope ?? 'global'} · {e.pagePath ?? e.id}</span>
                    </div>
                  </div>
                ))}
              </div>
            )}
            {recallRes.text.trim() && (
              <details className="gov-details" open={recallRes.entries.length === 0}>
                <summary>查看实际注入给秘书的记忆片段</summary>
                <pre className="gov-pre mono">{recallRes.text.trim()}</pre>
              </details>
            )}
          </div>
        )}
      </section>
    </div>
  )
}
