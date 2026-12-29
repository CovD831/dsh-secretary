/** 设置页系统健康体检卡：接入 GET /api/doctor?tier=static|connect，零副作用展示诊断项与修复建议。 */
import { Activity, RefreshCw, ShieldCheck } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { govApi } from '../../lib/api-gov'
import { imMonitorApi, waitForBackendRestart } from '../../lib/api-inbound-signals'
import type { DoctorReport, DoctorStatus, DoctorTier } from '../../types'

const STATUS_META: Record<DoctorStatus, { readonly label: string; readonly cls: string }> = {
  ok: { label: '正常', cls: 'pill-sage' },
  warn: { label: '提示', cls: 'pill-brass' },
  fail: { label: '异常', cls: 'pill-rust' },
}

export function SettingsDoctorCard(props: { readonly onMessage: (msg: string) => void }) {
  const [report, setReport] = useState<DoctorReport | null>(null)
  const [busyTier, setBusyTier] = useState<DoctorTier | null>(null)
  const [restarting, setRestarting] = useState(false)

  const runCheck = useCallback(async (tier: DoctorTier, silent = false) => {
    setBusyTier(tier)
    if (!silent) props.onMessage('')
    try {
      const rep = await govApi.getDoctor(tier)
      setReport(rep)
      if (!silent) {
        props.onMessage(
          `体检完成（${tier === 'connect' ? '全面连通' : '静态自检'}）：${rep.summary.ok} 正常 · ${rep.summary.warn} 提示 · ${rep.summary.fail} 异常`,
        )
      }
    } catch (e) {
      if (!silent) props.onMessage(`体检失败：${e instanceof Error ? e.message : String(e)}`)
    } finally {
      setBusyTier(null)
    }
  }, [props.onMessage])

  useEffect(() => { void runCheck('static', true) }, [runCheck])

  const checkedTime = report?.checkedAt
    ? new Date(report.checkedAt).toLocaleTimeString('zh-CN', { hour12: false })
    : ''

  return (
    <section className="gov-section" data-testid="settings-doctor-card">
      <div className="gov-section-head">
        <div className="topbar-group">
          <h3 className="gov-section-title">系统健康体检</h3>
          {report?.summary && (
            <>
              <span className="pill pill-sage tabular">正常 {report.summary.ok}</span>
              {report.summary.warn > 0 && <span className="pill pill-brass tabular">提示 {report.summary.warn}</span>}
              {report.summary.fail > 0 && <span className="pill pill-rust tabular">异常 {report.summary.fail}</span>}
              {checkedTime && <span className="muted mono tabular">{checkedTime}</span>}
            </>
          )}
        </div>
        <div className="topbar-group">
          <button type="button" className="btn btn-xs" disabled={busyTier !== null} onClick={() => void runCheck('static')}>
            <ShieldCheck size={12} /> {busyTier === 'static' ? '自检中…' : '静态自检'}
          </button>
          <button type="button" className="btn btn-primary btn-xs" disabled={busyTier !== null || restarting} onClick={() => void runCheck('connect')}>
            <Activity size={12} /> {busyTier === 'connect' ? '检测中…' : '全面连通体检'}
          </button>
          <button
            type="button" className="btn btn-xs" disabled={busyTier !== null || restarting}
            onClick={() => void (async () => {
              setRestarting(true)
              props.onMessage('正在通知后台服务重启…')
              try {
                await imMonitorApi.runSystemAction('restart_service')
                const ok = await waitForBackendRestart()
                if (ok) { await runCheck('static', true); props.onMessage('后台服务已重启恢复') }
                else props.onMessage('等待后台重连超时，请刷新页面确认')
              } catch (e) {
                props.onMessage(e instanceof Error ? e.message : '重启失败')
              } finally { setRestarting(false) }
            })()}
          >
            <RefreshCw size={12} /> {restarting ? '重启重连中…' : '重启后台服务'}
          </button>
        </div>
      </div>

      {!report || !Array.isArray(report.checks) ? (
        <div className="muted">正在读取环境与服务诊断…</div>
      ) : (
        <div className="doctor-check-list">
          {(report.checks as DoctorReport['checks']).map(c => {
            const meta = STATUS_META[c.status]
            return (
              <div key={c.id} className="doctor-check-row">
                <span className={`pill ${meta.cls}`}>{meta.label}</span>
                <div className="doctor-check-main">
                  <div className="topbar-group">
                    <span className="mono muted">{c.id}</span>
                    <span className="doctor-check-detail">{c.detail}</span>
                  </div>
                  {c.fixHint && <div className="gov-row-sub">建议：{c.fixHint}</div>}
                </div>
              </div>
            )
          })}
        </div>
      )}
    </section>
  )
}
