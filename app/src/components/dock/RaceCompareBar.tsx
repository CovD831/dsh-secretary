/** 赛马多选手对比与胜出合入控制条：实时汇总各选手 Diff/Token/费用/验收态，一键切换审阅并择优合入。 */
import { ArrowRightLeft, CheckCircle2, RefreshCw, Trophy, Zap } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { api } from '../../lib/api'
import type { RaceCompareResponse, RaceContenderComparison, ThreadRecord } from '../../types'
import { HarnessIcon } from '../HarnessIcon'

function dotClass(status: ThreadRecord['status']): string {
  if (status === 'running') return 'pulse-dot is-running'
  if (status === 'waiting_approval') return 'pulse-dot is-approval'
  if (status === 'resting') return 'pulse-dot is-resting'
  if (status === 'error') return 'pulse-dot is-error'
  return 'pulse-dot is-idle'
}

function formatTokens(total?: number): string {
  if (!total || total <= 0) return '—'
  return total >= 1000 ? `${(total / 1000).toFixed(1)}k` : String(total)
}

function renderVerdict(c: RaceContenderComparison) {
  const hasConflict = Boolean(c.preflight && c.preflight.conflicts.length > 0)
  const overall = c.acceptanceReport?.overall
  return (
    <span className="topbar-group">
      {hasConflict && <span className="pill pill-rust">冲突</span>}
      {overall === 'pass' && <span className="pill pill-sage">已通过</span>}
      {overall === 'fail' && <span className="pill pill-rust">未过</span>}
      {overall === 'unmeasured' && <span className="pill pill-brass">未测</span>}
      {!hasConflict && !overall && <span className="pill">待验</span>}
    </span>
  )
}

export function RaceCompareBar(props: {
  readonly thread: ThreadRecord
  readonly threads: readonly ThreadRecord[]
  readonly onOpenThread: (id: string) => void
  readonly onThreadUpdated: () => void
  readonly onRefreshDiff: () => Promise<void>
  readonly onBanner: (msg: string) => void
  readonly onToast: (msg: string) => void
}) {
  const race = props.thread.race
  const raceId = race?.raceId ?? ''
  const [data, setData] = useState<RaceCompareResponse | null>(null)
  const [loading, setLoading] = useState(false)
  const [picking, setPicking] = useState<'merge' | 'keep' | null>(null)
  const [armedMerge, setArmedMerge] = useState(false)
  const [err, setErr] = useState('')
  const reqSeqRef = useRef(0)
  const prevPeerFpRef = useRef('')

  const peerFingerprint = useMemo(() => {
    if (!raceId) return ''
    return props.threads
      .filter(t => t.race?.raceId === raceId)
      .sort((a, b) => a.id.localeCompare(b.id))
      .map(t => `${t.id}:${t.status}:${t.updatedAt}:${t.race?.outcome ?? ''}:${t.diffStat?.additions ?? 0}:${t.diffStat?.deletions ?? 0}`)
      .join('|')
  }, [raceId, props.threads])

  const loadCompare = useCallback(async () => {
    if (!raceId) return
    const seq = ++reqSeqRef.current
    setLoading(true); setErr('')
    try {
      const res = await api.compareRace(raceId)
      if (reqSeqRef.current === seq) setData(res)
    } catch (e) {
      if (reqSeqRef.current === seq) setErr(e instanceof Error ? e.message : String(e))
    } finally {
      if (reqSeqRef.current === seq) setLoading(false)
    }
  }, [raceId])

  useEffect(() => {
    setArmedMerge(false)
    setData(null)
    prevPeerFpRef.current = ''
    void loadCompare()
  }, [raceId, loadCompare])

  useEffect(() => {
    if (!raceId) return
    if (!prevPeerFpRef.current) { prevPeerFpRef.current = peerFingerprint; return }
    if (prevPeerFpRef.current === peerFingerprint) return
    prevPeerFpRef.current = peerFingerprint
    const timer = setTimeout(() => { void loadCompare() }, 100)
    return () => clearTimeout(timer)
  }, [raceId, peerFingerprint, loadCompare])

  useEffect(() => {
    if (!armedMerge) return
    const timer = setTimeout(() => setArmedMerge(false), 4000)
    return () => clearTimeout(timer)
  }, [armedMerge])

  if (!race) return null

  const canPick = race.outcome !== 'discarded' && props.thread.status !== 'running' && props.thread.status !== 'waiting_approval' && !props.thread.worktreeMergedAt

  const handlePick = async (action: 'merge' | 'keep') => {
    setPicking(action); setErr(''); props.onBanner('')
    try {
      const out = await api.pickRaceWinner(race.raceId, {
        winnerThreadId: props.thread.id,
        action,
        cleanupLosers: true,
      })
      const msg = out.merged
        ? `已选为胜出并合入 ${out.merged.branch} → ${out.merged.baseBranch}（已清理 ${out.discardedThreadIds.length} 个淘汰分支）`
        : `已保留当前分支并清理 ${out.discardedThreadIds.length} 个淘汰分支`
      props.onBanner(msg)
      props.onToast(msg)
      props.onThreadUpdated()
      await Promise.all([props.onRefreshDiff(), loadCompare()])
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      setErr(msg)
      props.onBanner(msg)
    } finally {
      setPicking(null)
    }
  }

  return (
    <section className="race-compare-bar" aria-label="多执行器赛马对比">
      <div className="race-compare-head">
        <span className="topbar-group">
          <Zap size={13} />
          <strong>赛马对比</strong>
          <span className="pill mono tabular">{data?.contenders.length ?? (race.peerThreadIds.length + 1)} 路</span>
          {race.outcome === 'winner' && <span className="pill pill-sage"><Trophy size={11} /> 胜出</span>}
          {race.outcome === 'discarded' && <span className="pill pill-rust">已淘汰</span>}
        </span>
        <button type="button" className="btn btn-ghost btn-xs" disabled={loading} onClick={() => void loadCompare()} title="刷新赛马对比">
          <RefreshCw size={12} />
        </button>
      </div>

      <div className="race-compare-prompt" title={data?.prompt ?? race.prompt}>{data?.prompt ?? race.prompt}</div>
      {err && <div className="banner-err">{err}</div>}

      {data && (
        <div className="race-compare-table">
          {data.contenders.map(c => {
            const isCur = c.thread.id === props.thread.id
            const label = c.thread.race?.label || c.thread.title
            const outcome = c.thread.race?.outcome
            return (
              <div key={c.thread.id} className={`race-compare-row${isCur ? ' is-active' : ''}`}>
                <div className="race-compare-row-top">
                  <span className="topbar-group race-compare-id">
                    <span className={dotClass(c.thread.status)} />
                    <HarnessIcon harness={c.thread.harness} size={13} />
                    <strong>{label}</strong>
                    <span className="mono muted">{c.thread.harness}</span>
                    {outcome === 'winner' && <span className="pill pill-sage">胜出</span>}
                    {outcome === 'discarded' && <span className="pill pill-rust">已淘汰</span>}
                  </span>
                  {isCur ? (
                    <span className="pill pill-brass"><CheckCircle2 size={11} /> 当前审阅</span>
                  ) : (
                    <button type="button" className="btn btn-xs" onClick={() => props.onOpenThread(c.thread.id)}>
                      <ArrowRightLeft size={11} /> 切换审阅
                    </button>
                  )}
                </div>
                <div className="race-compare-row-meta">
                  <span className="diff-stat-chip mono tabular">
                    <span className="diff-stat-add">+{c.diff.totalAdditions}</span>
                    <span className="diff-stat-del">-{c.diff.totalDeletions}</span>
                    <span className="muted">({c.diff.files.length} 文件)</span>
                  </span>
                  <span className="mono muted tabular">
                    {formatTokens(c.thread.tokens?.total)}
                    {typeof c.thread.costTotal === 'number' && c.thread.costTotal > 0 ? ` · $${c.thread.costTotal.toFixed(2)}` : ''}
                  </span>
                  {renderVerdict(c)}
                </div>
              </div>
            )
          })}
        </div>
      )}

      {canPick && (
        <div className="race-compare-actions">
          <button
            type="button"
            className={`btn btn-xs ${armedMerge ? 'btn-danger' : 'btn-primary'}`}
            disabled={picking !== null}
            onClick={() => {
              if (!armedMerge) { setArmedMerge(true); return }
              setArmedMerge(false)
              void handlePick('merge')
            }}
            onBlur={() => setArmedMerge(false)}
          >
            <Trophy size={12} /> {picking === 'merge' ? '合入中…' : armedMerge ? '确认胜出并合入?' : '选为胜出并合入（自动清理淘汰分支）'}
          </button>
          <button
            type="button"
            className="btn btn-xs"
            disabled={picking !== null}
            onClick={() => void handlePick('keep')}
          >
            {picking === 'keep' ? '处理中…' : '仅保留此分支（清理其余）'}
          </button>
        </div>
      )}
    </section>
  )
}
