/** 桌面端直连工位报错行内自救条：一键测通当前执行器、带上下文交接就绪引擎、重试上一轮或跳设置。 */
import { ArrowRightLeft, Play, RefreshCw, Settings, ShieldAlert } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { api } from '../../lib/api'
import { formatHumanError } from '../../lib/feed-digest'
import type { HarnessHandshakeResult, HarnessProbe, ThreadRecord, ThreadTimelineItem, WorkerHarnessId } from '../../types'
import { harnessDisplayName } from '../HarnessIcon'

export interface ThreadErrorRescueBarProps {
  readonly thread: ThreadRecord
  readonly timeline: readonly ThreadTimelineItem[]
  readonly harnesses?: readonly HarnessProbe[]
  readonly busy: boolean
  readonly onRetry: (text: string, files: string[]) => Promise<void>
  readonly onThreadUpdated: (th?: ThreadRecord) => void
  readonly onOpenSettings?: () => void
  readonly onToast: (msg: string) => void
}

export function ThreadErrorRescueBar(props: ThreadErrorRescueBarProps) {
  const [probeRes, setProbeRes] = useState<HarnessHandshakeResult | null>(null)
  const [busyAction, setBusyAction] = useState<'test' | 'handoff' | 'retry' | null>(null)

  const latestItem = props.timeline[props.timeline.length - 1]
  const isErrorState = props.thread.status === 'error'
    || (props.thread.status === 'idle' && latestItem?.kind === 'error')

  const candidates = useMemo<readonly { readonly id: WorkerHarnessId; readonly label: string }[]>(() => {
    const probes = props.harnesses ?? []
    if (probes.length === 0) {
      return props.thread.harness !== 'pi' ? [{ id: 'pi', label: harnessDisplayName('pi') }] : []
    }
    return probes
      .filter(h => h.id !== props.thread.harness && (h.id === 'pi' || h.readiness === 'ready'))
      .map(h => ({ id: h.id, label: harnessDisplayName(h.id) }))
  }, [props.harnesses, props.thread.harness])

  const [handoffTarget, setHandoffTarget] = useState<WorkerHarnessId | ''>('')

  useEffect(() => {
    setProbeRes(null)
    setBusyAction(null)
    setHandoffTarget(candidates[0]?.id ?? '')
  }, [props.thread.id, props.thread.harness, props.thread.status])

  useEffect(() => {
    if (!handoffTarget || !candidates.some(c => c.id === handoffTarget)) {
      setHandoffTarget(candidates[0]?.id ?? '')
    }
  }, [candidates, handoffTarget])

  const rawErrorText = props.thread.lastError?.trim()
    || (latestItem?.kind === 'error' ? latestItem.message : '')
    || '当前执行器或通道异常'
  const isCleanRestart = props.thread.status === 'idle'
    && (rawErrorText.startsWith('服务重启，上轮执行已中断')
      || (latestItem?.kind === 'error' && latestItem.id.startsWith('e-boot-')))
  if (!isErrorState || isCleanRestart) return null
  const errorText = formatHumanError(rawErrorText, 96)

  const runProbe = async () => {
    setBusyAction('test')
    try {
      const res = await api.testHarness(props.thread.harness)
      setProbeRes(res)
    } catch (e) {
      props.onToast(formatHumanError(e instanceof Error ? e.message : String(e)))
    } finally {
      setBusyAction(null)
    }
  }

  const runHandoff = async () => {
    if (!handoffTarget) return
    setBusyAction('handoff')
    try {
      const updated = await api.handoffThread(props.thread.id, handoffTarget)
      props.onThreadUpdated(updated)
      props.onToast(`已带上下文交接给 ${harnessDisplayName(handoffTarget)}`)
    } catch (e) {
      props.onToast(formatHumanError(e instanceof Error ? e.message : String(e)))
    } finally {
      setBusyAction(null)
    }
  }

  const runRetry = async () => {
    const lastUser = [...props.timeline].reverse().find(it => it.kind === 'user_message')
    const text = lastUser && lastUser.kind === 'user_message' ? lastUser.text : '请重试上一轮任务并继续完成。'
    const files = lastUser && lastUser.kind === 'user_message' && lastUser.files ? [...lastUser.files] : []
    setBusyAction('retry')
    try {
      await props.onRetry(text, files)
    } catch (e) {
      props.onToast(formatHumanError(e instanceof Error ? e.message : String(e)))
    } finally {
      setBusyAction(null)
    }
  }

  return (
    <div className="rescue-bar" data-testid="thread-error-rescue-bar" role="region" aria-label="工位异常自救">
      <div className="inline-stage-card is-err">
        <div className="inline-stage-head">
          <div className="topbar-group">
            <ShieldAlert size={14} />
            <strong className="inline-stage-title">{harnessDisplayName(props.thread.harness)} 异常</strong>
            <span className="inline-stage-sub">{errorText}</span>
          </div>
          <div className="inline-stage-actions">
            <button type="button" className="btn btn-xs" disabled={busyAction !== null || props.busy} onClick={() => void runProbe()}>
              <Play size={11} /> {busyAction === 'test' ? '测通中…' : '测通当前执行器'}
            </button>
            {candidates.length > 0 && handoffTarget && (
              <span className="topbar-group">
                <select
                  className="select select-sm rescue-select"
                  aria-label="选择交接目标执行器"
                  value={handoffTarget}
                  disabled={busyAction !== null || props.busy}
                  onChange={e => setHandoffTarget(e.target.value as WorkerHarnessId)}
                >
                  {candidates.map(c => <option key={c.id} value={c.id}>{c.label}</option>)}
                </select>
                <button type="button" className="btn btn-xs" disabled={busyAction !== null || props.busy} onClick={() => void runHandoff()}>
                  <ArrowRightLeft size={11} /> {busyAction === 'handoff' ? '交接中…' : '交接'}
                </button>
              </span>
            )}
            <button type="button" className="btn btn-primary btn-xs" disabled={busyAction !== null || props.busy} onClick={() => void runRetry()}>
              <RefreshCw size={11} /> {busyAction === 'retry' ? '发送中…' : '重试上一轮'}
            </button>
            {props.onOpenSettings && (
              <button type="button" className="btn btn-ghost btn-xs" onClick={props.onOpenSettings}>
                <Settings size={11} /> 去设置
              </button>
            )}
          </div>
        </div>
        {probeRes && (
          <div className={probeRes.ok ? 'harness-test-ok' : probeRes.status === 'error' ? 'harness-test-err' : 'harness-test-warn'}>
            {probeRes.ok ? '✓' : probeRes.status === 'error' ? '✕' : '!'} {probeRes.summary}
            {probeRes.detail ? `（${probeRes.detail}）` : ''} · <span className="mono tabular">{probeRes.latencyMs}ms</span>
          </div>
        )}
      </div>
    </div>
  )
}
