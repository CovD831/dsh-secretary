/** 运维面板存储与瘦身卡：展示体积扫描、受管安全回收与外部陈旧历史两步确认清理。 */
import { HardDrive, RefreshCw, Trash2 } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { govApi } from '../../lib/api-gov'
import type { HygieneCandidateItem, StorageScanReport } from '../../types'

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes < 1024) return `${Math.round(bytes)} B`
  const units = ['KB', 'MB', 'GB']
  let v = bytes / 1024
  let i = 0
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i += 1 }
  return `${v >= 100 ? v.toFixed(0) : v.toFixed(1)} ${units[i]}`
}

function itemBadge(item: HygieneCandidateItem): { label: string; cls: string } {
  if (item.category === 'external-harness') return { label: item.harness ?? '外部会话', cls: 'pill-brass' }
  if (item.category === 'worktrees') return { label: item.provenance === 'managed' ? '托管工作树' : '外部工作树', cls: item.reclaimability === 'safe' ? 'pill-sage' : 'pill-brass' }
  return { label: item.provenance === 'external' ? '外部历史' : '待确认', cls: 'pill-brass' }
}

export function SettingsStorageCard(props: { readonly onMessage: (msg: string) => void }) {
  const [report, setReport] = useState<StorageScanReport | null>(null)
  const [busy, setBusy] = useState<'scan' | 'safe' | 'external' | null>(null)
  const [vacuumSqlite, setVacuumSqlite] = useState(false)
  const [confirmExternal, setConfirmExternal] = useState(false)

  const runScan = useCallback(async (silent = false) => {
    setBusy('scan')
    if (!silent) props.onMessage('')
    try {
      const rep = await govApi.scanStorage()
      setReport(rep)
      setConfirmExternal(false)
      if (!silent) {
        props.onMessage(`体积扫描完成：总计 ${formatBytes(rep.totalBytes)} · 可安全回收 ${formatBytes(rep.reclaimableBytes)} · 外部陈旧 ${formatBytes(rep.externalBytes)}`)
      }
    } catch (e) {
      if (!silent) props.onMessage(`体积扫描失败：${e instanceof Error ? e.message : String(e)}`)
    } finally {
      setBusy(null)
    }
  }, [props.onMessage])

  useEffect(() => { void runScan(true) }, [runScan])

  const runSafeClean = async () => {
    setBusy('safe')
    props.onMessage('正在执行受管安全瘦身…')
    try {
      const res = await govApi.cleanStorage({
        dryRun: false, includeExternal: false, confirmExternal: false,
        packMemoryGit: true, vacuumSqlite,
      })
      const fresh = await govApi.scanStorage().catch(() => res.reportBefore)
      setReport(fresh)
      const errNote = res.errors.length > 0 ? ` · ${res.errors.length} 项跳过` : ''
      props.onMessage(`安全瘦身完成：回收 ${formatBytes(res.reclaimedBytes)} · 清理 ${res.removedIds.length} 项${errNote}`)
    } catch (e) {
      props.onMessage(`安全瘦身失败：${e instanceof Error ? e.message : String(e)}`)
    } finally {
      setBusy(null)
    }
  }

  const runExternalClean = async () => {
    setBusy('external')
    setConfirmExternal(false)
    props.onMessage('正在清理陈旧外部历史…')
    try {
      const res = await govApi.cleanStorage({
        dryRun: false, includeExternal: true, confirmExternal: true,
        categories: ['external-harness'], packMemoryGit: false, vacuumSqlite: false,
      })
      const fresh = await govApi.scanStorage().catch(() => res.reportBefore)
      setReport(fresh)
      const errNote = res.errors.length > 0 ? ` · ${res.errors.length} 项跳过` : ''
      props.onMessage(`已清理陈旧外部历史：释放 ${formatBytes(res.reclaimedBytes)} · 删除 ${res.removedIds.length} 项${errNote}`)
    } catch (e) {
      props.onMessage(`外部历史清理失败：${e instanceof Error ? e.message : String(e)}`)
    } finally {
      setBusy(null)
    }
  }

  const reviewItems = (report?.items ?? []).filter(i => i.provenance === 'external' || i.reclaimability === 'confirm')
  const externalHarnessCount = reviewItems.filter(i => i.category === 'external-harness' && i.provenance === 'external').length
  const scannedTime = report?.generatedAt
    ? new Date(report.generatedAt).toLocaleTimeString('zh-CN', { hour12: false })
    : ''

  return (
    <section className="gov-section" data-setting-id="ops-storage" data-testid="settings-storage-card">
      <div className="gov-section-head">
        <div className="topbar-group">
          <h3 className="gov-section-title">存储与瘦身</h3>
          {scannedTime && <span className="muted mono tabular">{scannedTime}</span>}
        </div>
        <div className="topbar-group">
          <button type="button" className="btn btn-xs" disabled={busy !== null} onClick={() => void runScan(false)}>
            <RefreshCw size={12} /> {busy === 'scan' ? '扫描中…' : '扫描体积'}
          </button>
          <button type="button" className="btn btn-primary btn-xs" disabled={busy !== null} onClick={() => void runSafeClean()}>
            <HardDrive size={12} /> {busy === 'safe' ? '瘦身中…' : '安全瘦身'}
          </button>
        </div>
      </div>

      {!report ? (
        <div className="muted">正在读取状态目录与历史占用…</div>
      ) : (
        <>
          <div className="metric-strip">
            <div className="metric-card">
              <span className="metric-label">总占用</span>
              <span className="metric-value">{formatBytes(report.totalBytes)}</span>
            </div>
            <div className="metric-card">
              <span className="metric-label">可安全回收</span>
              <span className="metric-value">{formatBytes(report.reclaimableBytes)}</span>
            </div>
            <div className="metric-card">
              <span className="metric-label">陈旧外部历史</span>
              <span className={`metric-value${report.externalBytes > 0 ? ' is-warn' : ''}`}>{formatBytes(report.externalBytes)}</span>
            </div>
          </div>

          <div className="gov-card">
            <div className="gov-card-meta mono tabular">
              <span>记忆松散对象 {report.memoryLooseObjects}</span>
              <span>SQLite 主库 {formatBytes(report.sqliteBytes)}</span>
              <span>WAL {formatBytes(report.sqliteWalBytes)}</span>
            </div>
            <label className="check-label">
              <input type="checkbox" checked={vacuumSqlite} disabled={busy !== null} onChange={e => setVacuumSqlite(e.target.checked)} />
              压缩 SQLite 空闲页
            </label>
          </div>

          <details className="gov-details">
            <summary>陈旧外部历史与待确认工作树（{reviewItems.length} 项）</summary>
            <div className="gov-details-body">
              {reviewItems.length === 0 ? (
                <div className="muted">当前没有陈旧外部历史或待确认工作树。</div>
              ) : (
                <div className="doctor-check-list">
                  {reviewItems.map(item => {
                    const badge = itemBadge(item)
                    return (
                      <div key={item.id} className="doctor-check-row">
                        <span className={`pill ${badge.cls}`}>{badge.label}</span>
                        <div className="doctor-check-main">
                          <div className="topbar-group">
                            <span className="mono tabular">{formatBytes(item.sizeBytes)}</span>
                            <span className="doctor-check-detail">{item.reason}</span>
                          </div>
                          <div className="gov-row-sub mono">{item.path}</div>
                        </div>
                      </div>
                    )
                  })}
                </div>
              )}
              {externalHarnessCount > 0 && (
                <div className="topbar-group">
                  {confirmExternal ? (
                    <>
                      <button type="button" className="btn btn-danger btn-xs" disabled={busy !== null} onClick={() => void runExternalClean()}>
                        <Trash2 size={12} /> {busy === 'external' ? '删除中…' : '确认永久删除'}
                      </button>
                      <button type="button" className="btn btn-ghost btn-xs" disabled={busy !== null} onClick={() => setConfirmExternal(false)}>
                        取消
                      </button>
                    </>
                  ) : (
                    <button type="button" className="btn btn-danger btn-xs" disabled={busy !== null} onClick={() => setConfirmExternal(true)}>
                      <Trash2 size={12} /> 清理陈旧外部历史
                    </button>
                  )}
                </div>
              )}
            </div>
          </details>
        </>
      )}
    </section>
  )
}
