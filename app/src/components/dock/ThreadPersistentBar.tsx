/** 直连工位持续交付与自动验收控制条：状态/休眠横幅、折叠配置表单、一键验真与可折叠验收报告卡。 */
import { ChevronDown, Moon, Play, ShieldCheck, SlidersHorizontal } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { countTone, ratio, type Tone } from '../../lib/acceptance-format'
import { api } from '../../lib/api'
import type { TaskRecord, ThreadPersistentHaltedReason, ThreadRecord } from '../../types'
import { AcceptanceReportCard } from './AcceptanceReportCard'
import { PersistentScriptChips } from './PersistentScriptChips'

const HALTED_META: Record<ThreadPersistentHaltedReason, { readonly label: string; readonly tone: Tone }> = {
  passed: { label: '已通过', tone: 'sage' },
  '2-strike': { label: '2-strike 熔断', tone: 'rust' },
  max_rounds: { label: '达轮次上限', tone: 'brass' },
  budget_exhausted: { label: '预算耗尽', tone: 'rust' },
  deadline: { label: '已超期限', tone: 'rust' },
  tampered: { label: '防篡改拦截', tone: 'rust' },
  unmeasured: { label: '存在未测项', tone: 'brass' },
  needs_boss: { label: '待老板拍板', tone: 'rust' },
  manual_stop: { label: '已手动停止', tone: 'slate' },
}

const splitLines = (v: string): string[] => v.split('\n').map(s => s.trim()).filter(Boolean)
const splitPaths = (v: string): string[] => v.split(/[\n,]/).map(s => s.trim()).filter(Boolean)

function formatWakeTime(iso: string): string {
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
}

export function ThreadPersistentBar(props: {
  readonly thread: ThreadRecord
  readonly onThreadUpdated: () => void
  readonly onRefreshDiff: () => Promise<void>
  readonly onBanner: (msg: string) => void
  readonly onToast: (msg: string) => void
}) {
  const p = props.thread.persistent
  const rest = p?.rest
  const report = p?.latestAcceptanceReport
  const isResting = props.thread.status === 'resting'

  const [configOpen, setConfigOpen] = useState(false)
  const [reportOpen, setReportOpen] = useState(false)
  const [goal, setGoal] = useState(p?.goal ?? '')
  const [commands, setCommands] = useState((p?.acceptance?.commands ?? []).join('\n'))
  const [protectedPaths, setProtectedPaths] = useState((p?.acceptance?.protectedPaths ?? []).join('\n'))
  const [maxRounds, setMaxRounds] = useState(String(p?.maxRounds ?? 6))
  const [maxTokenBudget, setMaxTokenBudget] = useState(p?.maxTokenBudget ? String(p.maxTokenBudget) : '')
  const [busy, setBusy] = useState<'save' | 'verify' | 'wake' | null>(null)

  useEffect(() => {
    setGoal(p?.goal ?? '')
    setCommands((p?.acceptance?.commands ?? []).join('\n'))
    setProtectedPaths((p?.acceptance?.protectedPaths ?? []).join('\n'))
    setMaxRounds(String(p?.maxRounds ?? 6))
    setMaxTokenBudget(p?.maxTokenBudget ? String(p.maxTokenBudget) : '')
    setConfigOpen(false)
  }, [props.thread.id])

  useEffect(() => {
    if (configOpen) return
    setGoal(p?.goal ?? '')
    setCommands((p?.acceptance?.commands ?? []).join('\n'))
    setProtectedPaths((p?.acceptance?.protectedPaths ?? []).join('\n'))
    setMaxRounds(String(p?.maxRounds ?? 6))
    setMaxTokenBudget(p?.maxTokenBudget ? String(p.maxTokenBudget) : '')
  }, [configOpen, p])

  const syntheticTask = useMemo<TaskRecord | null>(() => {
    if (!report) return null
    return {
      id: props.thread.id,
      title: props.thread.title,
      mode: 'coding',
      status: props.thread.status,
      workDir: props.thread.workDir,
      createdAt: props.thread.createdAt,
      delivery: { acceptanceReport: { ...report, workItemId: undefined } },
    }
  }, [props.thread.id, props.thread.title, props.thread.status, props.thread.workDir, props.thread.createdAt, report])

  const saveConfig = async (enabled: boolean) => {
    setBusy('save')
    props.onBanner('')
    try {
      const parsedRounds = Math.min(20, Math.max(1, Math.round(Number(maxRounds)) || 6))
      const parsedBudget = Number(maxTokenBudget.trim())
      const budget = maxTokenBudget.trim() && Number.isFinite(parsedBudget) && parsedBudget > 0
        ? Math.round(parsedBudget)
        : undefined
      await api.updateThreadPersistent(props.thread.id, {
        enabled,
        ...(enabled ? {
          goal: goal.trim() || undefined,
          commands: splitLines(commands),
          protectedPaths: splitPaths(protectedPaths),
          maxRounds: parsedRounds,
          ...(budget ? { maxTokenBudget: budget } : {}),
        } : {}),
      })
      props.onThreadUpdated()
      props.onToast(enabled ? (p?.enabled ? '已保存持续交付配置' : '已开启持续交付模式') : '已关闭持续交付模式')
      if (!enabled) setConfigOpen(false)
    } catch (e) {
      props.onBanner(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(null)
    }
  }

  const verifyNow = async () => {
    setBusy('verify')
    props.onBanner('')
    try {
      const res = await api.verifyThreadPersistent(props.thread.id)
      props.onThreadUpdated()
      await props.onRefreshDiff()
      setReportOpen(true)
      const label = res.report.overall === 'pass' ? '验收通过' : res.report.overall === 'fail' ? '验收未通过' : '存在未测项'
      props.onToast(`立即验真完成：${label}`)
    } catch (e) {
      props.onBanner(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(null)
    }
  }

  const wakeNow = async () => {
    setBusy('wake')
    props.onBanner('')
    try {
      await api.wakeThreadPersistent(props.thread.id)
      props.onThreadUpdated()
      props.onToast('已唤醒工位继续执行')
    } catch (e) {
      props.onBanner(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(null)
    }
  }

  const haltMeta = p?.haltedReason ? HALTED_META[p.haltedReason] : null

  return (
    <section className="persist-bar" aria-label="持续交付与自动验收">
      <div className="persist-head">
        <div className="topbar-group">
          <button
            type="button"
            className="persist-toggle"
            aria-expanded={configOpen}
            onClick={() => setConfigOpen(v => !v)}
          >
            <span className="persist-mark">∞ 持续交付</span>
            <ChevronDown size={12} className={`acc-chev${configOpen ? ' is-open' : ''}`} />
          </button>
          {p && (p.enabled || p.round > 0) && (
            <span className={`pill ${p.enabled ? 'pill-brass' : ''} mono tabular`}>
              {p.round}/{p.maxRounds}
            </span>
          )}
          {isResting && <span className="pill pill-slate">休眠中</span>}
          {!isResting && haltMeta && <span className={`pill pill-${haltMeta.tone}`}>{haltMeta.label}</span>}
        </div>
        <div className="topbar-group">
          <button
            type="button"
            className="btn btn-xs"
            disabled={busy !== null}
            onClick={() => void verifyNow()}
            title="立即在当前工作区执行确定性命令与防篡改验真"
          >
            <ShieldCheck size={12} /> {busy === 'verify' ? '验真中…' : '立即验真'}
          </button>
          <button
            type="button"
            className={`btn btn-ghost btn-xs${configOpen ? ' is-active' : ''}`}
            onClick={() => setConfigOpen(v => !v)}
            title="展开或收起持续交付配置"
          >
            <SlidersHorizontal size={12} /> {configOpen ? '收起' : '配置'}
          </button>
        </div>
      </div>

      {isResting && (
        <div className="persist-rest-banner">
          <div className="persist-rest-main">
            <div className="topbar-group">
              <span className="pill pill-slate"><Moon size={11} /> 休眠等待中 · 0 Token</span>
              {rest?.wakeAt && <span className="muted mono tabular">唤醒 {formatWakeTime(rest.wakeAt)}</span>}
            </div>
            {rest?.reason && <div className="persist-rest-reason">{rest.reason}</div>}
            {rest?.checkCommand && <code className="mono persist-rest-cmd">探测: {rest.checkCommand}</code>}
            {rest?.lastObservation && <div className="muted persist-rest-obs">{rest.lastObservation}</div>}
          </div>
          <button type="button" className="btn btn-primary btn-xs" disabled={busy !== null} onClick={() => void wakeNow()}>
            <Play size={12} /> {busy === 'wake' ? '唤醒中…' : '立即唤醒'}
          </button>
        </div>
      )}

      {configOpen && (
        <div className="persist-form">
          <label className="field">
            <span className="field-label">交付目标（Goal）</span>
            <input
              className="input input-sm"
              value={goal}
              onChange={e => setGoal(e.target.value)}
              placeholder="描述持续自驱要达成的最终目标"
            />
          </label>
          <label className="field">
            <span className="field-label">验证命令（每行一条）</span>
            <textarea
              className="wf-json-editor mono"
              rows={2}
              value={commands}
              onChange={e => setCommands(e.target.value)}
              placeholder="pnpm typecheck&#10;pnpm test"
            />
            <PersistentScriptChips
              workspaceId={props.thread.workspaceId}
              threadId={props.thread.id}
              commandsText={commands}
              onToggleCommand={cmd => setCommands(prev => {
                const lines = splitLines(prev)
                return lines.includes(cmd) ? lines.filter(l => l !== cmd).join('\n') : [...lines, cmd].join('\n')
              })}
            />
          </label>
          <label className="field">
            <span className="field-label">受保护路径（逗号或换行分隔）</span>
            <textarea
              className="wf-json-editor mono"
              rows={2}
              value={protectedPaths}
              onChange={e => setProtectedPaths(e.target.value)}
              placeholder="tests/, package.json"
            />
          </label>
          <div className="field-row">
            <label className="field">
              <span className="field-label">最大轮次 (1–20)</span>
              <input
                className="input input-sm mono tabular"
                inputMode="numeric"
                value={maxRounds}
                onChange={e => setMaxRounds(e.target.value)}
              />
            </label>
            <label className="field">
              <span className="field-label">Token 预算（可选）</span>
              <input
                className="input input-sm mono tabular"
                inputMode="numeric"
                value={maxTokenBudget}
                onChange={e => setMaxTokenBudget(e.target.value)}
                placeholder="不限"
              />
            </label>
          </div>
          <div className="topbar-group">
            <button type="button" className="btn btn-primary btn-xs" disabled={busy !== null} onClick={() => void saveConfig(true)}>
              {busy === 'save' ? '保存中…' : p?.enabled ? '保存设置' : '开启持续'}
            </button>
            {p?.enabled && (
              <button type="button" className="btn btn-danger btn-xs" disabled={busy !== null} onClick={() => void saveConfig(false)}>
                关闭持续
              </button>
            )}
          </div>
        </div>
      )}

      {report && syntheticTask && (
        <div className="persist-report">
          <button
            type="button"
            className="persist-report-toggle"
            aria-expanded={reportOpen}
            onClick={() => setReportOpen(v => !v)}
          >
            <span className="topbar-group">
              <span>最新验收报告</span>
              <span className={`pill pill-${countTone(report.deterministic)} mono tabular`}>命令 {ratio(report.deterministic)}</span>
              {report.rubric.total > 0 && (
                <span className={`pill pill-${countTone(report.rubric)} mono tabular`}>核验 {ratio(report.rubric)}</span>
              )}
            </span>
            <ChevronDown size={12} className={`acc-chev${reportOpen ? ' is-open' : ''}`} />
          </button>
          {reportOpen && (
            <AcceptanceReportCard task={syntheticTask} onTaskUpdated={props.onThreadUpdated} onToast={props.onToast} />
          )}
        </div>
      )}
    </section>
  )
}
