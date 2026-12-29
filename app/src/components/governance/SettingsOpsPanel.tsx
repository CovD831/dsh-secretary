/** 运维高阶配置子面板：联网检索、定时巡检调度与审批信任温度校准。 */
import { Play, Plus, Save, Trash2 } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { api } from '../../lib/api'
import { govApi } from '../../lib/api-gov'
import type { AppSettings, CalibrationStatus, PatrolStatusView, WebSearchConfigView } from '../../types'
import { SettingsDoctorCard } from './SettingsDoctorCard'
import { SettingsStorageCard } from './SettingsStorageCard'

const WEB_PROVIDERS = [
  ['auto', '自动选择'],
  ['bing-rss', 'Bing RSS 免密钥'],
  ['tavily', 'Tavily'],
  ['brave', 'Brave'],
  ['bocha', 'Bocha'],
  ['searxng', 'SearXNG 自建'],
] as const

export function SettingsOpsPanel(props: {
  readonly settings: AppSettings
  readonly onMessage: (msg: string) => void
  readonly onRefresh: () => void
}) {
  const [wsCfg, setWsCfg] = useState<WebSearchConfigView | null>(null)
  const [wsEnabled, setWsEnabled] = useState(false)
  const [wsProvider, setWsProvider] = useState('auto')
  const [wsBaseUrl, setWsBaseUrl] = useState('')
  const [wsApiKey, setWsApiKey] = useState('')
  const [clearKey, setClearKey] = useState(false)

  const [patrol, setPatrol] = useState<PatrolStatusView | null>(null)
  const [patrolBusy, setPatrolBusy] = useState(false)
  const [confirmJobId, setConfirmJobId] = useState<string | null>(null)
  const [pName, setPName] = useState('')
  const [pWs, setPWs] = useState(props.settings.workspaces[0]?.id ?? '')
  const [pCmd, setPCmd] = useState('')
  const [pAction, setPAction] = useState<'notify' | 'readonly_task'>('notify')

  const [cal, setCal] = useState<CalibrationStatus | null>(null)
  const [calBusy, setCalBusy] = useState(false)

  const loadAll = useCallback(async () => {
    const [ws, pat, c] = await Promise.all([
      govApi.getWebSearch().catch(() => null),
      govApi.getPatrol().catch(() => null),
      govApi.evalCalibration().catch(() => null),
    ])
    if (ws) {
      setWsCfg(ws)
      setWsEnabled(ws.enabled !== false)
      setWsProvider(ws.provider || 'auto')
      setWsBaseUrl(ws.baseUrl ?? '')
    }
    if (pat) setPatrol(pat)
    if (c) setCal(c)
  }, [])

  useEffect(() => { void loadAll() }, [loadAll])

  const saveWebSearch = async (overrides?: Partial<{ enabled: boolean; provider: string }>) => {
    const nextEnabled = overrides?.enabled ?? wsEnabled, nextProvider = overrides?.provider ?? wsProvider
    try {
      const saved = await govApi.saveWebSearch({
        enabled: nextEnabled, provider: nextProvider, baseUrl: wsBaseUrl.trim(),
        ...(wsApiKey.trim() ? { apiKey: wsApiKey.trim() } : {}), ...(clearKey ? { clearApiKey: true } : {}),
      })
      setWsCfg(saved); setWsApiKey(''); setClearKey(false)
      props.onMessage(`已保存联网检索配置（${saved.provider || nextProvider}）`)
      return true
    } catch (e) { props.onMessage(`保存失败：${e instanceof Error ? e.message : String(e)}`); return false }
  }

  const toggleWebSearchEnabled = async (next: boolean) => {
    const prev = wsEnabled
    setWsEnabled(next)
    const ok = await saveWebSearch({ enabled: next })
    if (!ok) setWsEnabled(prev)
  }

  const testWebSearch = async () => {
    props.onMessage('正在测试联网检索连通性…')
    try {
      const res = await govApi.testWebSearch('OpenAI API')
      props.onMessage(res.ok
        ? `联网测试成功 · ${res.provider} 返回 ${res.count ?? 0} 条 (${res.durationMs ?? 0}ms)`
        : `联网测试失败：${res.error ?? '未知错误'}`)
    } catch (e) { props.onMessage(`测试异常：${e instanceof Error ? e.message : String(e)}`) }
  }

  const gatePaused = Boolean(patrol?.paused ?? props.settings.paused)
  const togglePause = async () => {
    setPatrolBusy(true)
    try {
      const next = !gatePaused
      await api.patchSettings({ paused: next })
      const fresh = await govApi.getPatrol().catch(() => ({ jobs: patrol?.jobs ?? [], paused: next }))
      setPatrol(fresh)
      props.onMessage(next ? '已暂停巡检总闸' : '已恢复巡检总闸运行')
      props.onRefresh()
    } catch (e) { props.onMessage(`切换总闸失败：${e instanceof Error ? e.message : String(e)}`) }
    finally { setPatrolBusy(false) }
  }

  const runPatrolNow = async () => {
    setPatrolBusy(true); props.onMessage('正在执行一轮零 Token 巡检…')
    try {
      const res = await govApi.runPatrol(true)
      const fresh = await govApi.getPatrol().catch(() => patrol)
      if (fresh) setPatrol(fresh)
      props.onMessage(res.paused ? '总闸暂停中，本轮巡检已跳过' : `巡检完成 · 本轮检查 ${(res.ran ?? []).length} 项任务`)
    } catch (e) { props.onMessage(`巡检失败：${e instanceof Error ? e.message : String(e)}`) }
    finally { setPatrolBusy(false) }
  }

  const addPatrolJob = async () => {
    try {
      const res = await govApi.savePatrolJob({ name: pName.trim(), workspaceId: pWs, precheckCommand: pCmd.trim(), action: pAction })
      if (res.status) setPatrol(res.status)
      setPName(''); setPCmd('')
      props.onMessage(`已添加巡检任务 ${res.job?.name ?? ''}`)
    } catch (e) { props.onMessage(`创建失败：${e instanceof Error ? e.message : String(e)}`) }
  }

  const runFitCalibration = async () => {
    setCalBusy(true)
    try {
      const res = await govApi.fitCalibration({})
      if (res.ok) {
        const tVal = typeof res.scaler?.temperature === 'number' ? `T=${res.scaler.temperature.toFixed(2)}` : ''
        const ece = typeof res.eceAfter?.ece === 'number' ? ` · ECE ${res.eceAfter.ece.toFixed(4)}` : ''
        props.onMessage(`温度校准完成 ${tVal}${ece}`)
        const fresh = await govApi.evalCalibration().catch(() => null)
        if (fresh) setCal(fresh)
      } else {
        props.onMessage(res.reason || '样本不足，暂无法拟合')
      }
    } catch (e) { props.onMessage(`校准失败：${e instanceof Error ? e.message : String(e)}`) }
    finally { setCalBusy(false) }
  }

  const customById = new Map((patrol?.customJobs ?? []).map(c => [c.id, c]))
  const scaler = cal?.currentScaler
  const eceRep = cal?.eceReport

  return (
    <div className="gov-section">
      <SettingsDoctorCard onMessage={props.onMessage} />
      <SettingsStorageCard onMessage={props.onMessage} />
      <section className="gov-section">
        <div className="gov-section-head">
          <h3 className="gov-section-title">联网检索</h3>
          <label className="check-label">
            <input type="checkbox" checked={wsEnabled} disabled={!wsCfg} onChange={e => void toggleWebSearchEnabled(e.target.checked)} />
            {wsCfg ? '启用联网检索' : '读取中…'}
          </label>
        </div>
        <div className="field-row">
          <label className="field">
            <span className="field-label">搜索引擎</span>
            <select className="select mono" value={wsProvider} onChange={e => {
              const next = e.target.value, prev = wsProvider
              setWsProvider(next); void saveWebSearch({ provider: next }).then(ok => { if (!ok) setWsProvider(prev) })
            }}>
              {WEB_PROVIDERS.map(([v, label]) => <option key={v} value={v}>{label}</option>)}
            </select>
          </label>
          <label className="field">
            <span className="field-label">接口密钥</span>
            <input className="input mono" type="password" value={wsApiKey} onChange={e => setWsApiKey(e.target.value)}
              placeholder={wsCfg?.keyConfigured ? `已配置（${wsCfg.keyMasked ?? '****'}），留空保留` : '自动选择或免密钥可留空'} />
          </label>
        </div>
        <label className="field">
          <span className="field-label">服务地址</span>
          <input className="input mono" value={wsBaseUrl} onChange={e => setWsBaseUrl(e.target.value)} placeholder="https://searxng.example.com（仅自建必填）" />
        </label>
        <div className="topbar-group">
          <button type="button" className="btn btn-primary btn-xs" onClick={() => void saveWebSearch()}><Save size={12} /> 保存联网配置</button>
          <button type="button" className="btn btn-xs" onClick={() => void testWebSearch()}>测试联网</button>
          {wsCfg?.keyConfigured && (
            <label className="check-label"><input type="checkbox" checked={clearKey} onChange={e => setClearKey(e.target.checked)} />清除已存密钥</label>
          )}
        </div>
      </section>

      <section className="gov-section">
        <div className="gov-section-head">
          <h3 className="gov-section-title">定时巡检</h3>
          <div className="topbar-group">
            <span className={`pill ${gatePaused ? 'pill-brass' : 'pill-sage'}`}>总闸：{gatePaused ? '暂停中' : '运行中'}</span>
            <button type="button" className="btn btn-xs" disabled={patrolBusy || !patrol} onClick={() => void togglePause()}>
              {gatePaused ? '恢复运行' : '暂停总闸'}
            </button>
            <button type="button" className="btn btn-primary btn-xs" disabled={patrolBusy} onClick={() => void runPatrolNow()}>
              <Play size={12} /> {patrolBusy ? '巡检中…' : '立即巡检'}
            </button>
          </div>
        </div>
        {!patrol ? (
          <div className="muted">正在加载巡检任务…</div>
        ) : !Array.isArray(patrol.jobs) || patrol.jobs.length === 0 ? (
          <div className="muted">暂无已注册巡检任务。</div>
        ) : (
          <div className="gov-list">
            {(patrol.jobs ?? []).map(j => {
              const id = j.jobId ?? j.id ?? ''
              const custom = customById.get(id)
              const isCustom = j.kind === 'custom' || Boolean(custom)
              const trig = j.triggerCount ?? j.triggeredCount ?? 0
              const summary = j.lastSummary || (j.lastPrecheckResult === 'error' ? j.lastError : '') || (custom ? `${custom.workspaceId} · ${custom.precheckCommand}` : '')
              return (
                <div key={id} className="gov-card">
                  <div className="gov-card-head">
                    <div className="gov-card-meta">
                      <strong className="gov-row-title">{j.name ?? id}</strong>
                      <span className="pill pill-slate">{isCustom ? '自定义' : '内置'}</span>
                      {j.lastPrecheckResult && (
                        <span className={`pill ${j.lastPrecheckResult === 'error' ? 'pill-rust' : j.lastPrecheckResult === 'triggered' ? 'pill-brass' : 'pill-sage'}`}>
                          {j.lastPrecheckResult}
                        </span>
                      )}
                      <span className="mono">运行 {j.runCount ?? 0} / 触发 {trig}</span>
                    </div>
                    {isCustom && (confirmJobId === id ? (
                      <span className="topbar-group">
                        <button type="button" className="btn btn-danger btn-xs" onClick={async () => {
                          setConfirmJobId(null)
                          try {
                            const res = await govApi.deletePatrolJob(id)
                            if (res.status) setPatrol(res.status)
                            props.onMessage(`已删除巡检任务 ${j.name ?? id}`)
                          } catch (e) { props.onMessage(`删除失败：${e instanceof Error ? e.message : String(e)}`) }
                        }}>确认删除</button>
                        <button type="button" className="btn btn-ghost btn-xs" onClick={() => setConfirmJobId(null)}>取消</button>
                      </span>
                    ) : (
                      <button type="button" className="btn btn-ghost btn-xs" onClick={() => setConfirmJobId(id)}><Trash2 size={12} /></button>
                    ))}
                  </div>
                  {summary && <div className="gov-row-sub mono">{summary}</div>}
                </div>
              )
            })}
          </div>
        )}
        <details className="gov-details">
          <summary>新增自定义只读预检任务</summary>
          <div className="gov-details-body">
            <div className="field-row">
              <input className="input" value={pName} onChange={e => setPName(e.target.value)} placeholder="任务名称（如 未推送提交检查）" />
              <select className="select mono" value={pWs} onChange={e => setPWs(e.target.value)}>
                {props.settings.workspaces.length ? props.settings.workspaces.map(w => <option key={w.id} value={w.id}>{w.id}</option>) : <option value="">请先添加工作区</option>}
              </select>
            </div>
            <div className="field-row">
              <input className="input mono" value={pCmd} onChange={e => setPCmd(e.target.value)} placeholder="预检命令（非零退出触发）" />
              <select className="select mono" value={pAction} onChange={e => setPAction(e.target.value as 'notify' | 'readonly_task')}>
                <option value="notify">仅提醒</option>
                <option value="readonly_task">派发只读排查</option>
              </select>
            </div>
            <div className="topbar-group">
              <button type="button" className="btn btn-primary btn-xs" onClick={() => void addPatrolJob()}><Plus size={12} /> 添加巡检任务</button>
            </div>
          </div>
        </details>
      </section>

      <section className="gov-section">
        <div className="gov-section-head">
          <h3 className="gov-section-title">审批信任温度校准</h3>
          <button type="button" className="btn btn-xs" disabled={calBusy} onClick={() => void runFitCalibration()}>
            {calBusy ? '校准中…' : '运行温度校准'}
          </button>
        </div>
        <div className="gov-card">
          <div className="gov-card-meta mono">
            <span className={`pill ${scaler?.fitted ? 'pill-sage' : 'pill-brass'}`}>
              {!cal ? '读取中…' : scaler?.fitted ? `已拟合 T=${Number(scaler.temperature).toFixed(2)}` : '未拟合 / 样本不足'}
            </span>
            {cal && <span>样本 {cal.labeledCount ?? 0}（正常 {cal.cleanCount ?? 0} / 缺陷 {cal.defectCount ?? 0} / 阈值 {cal.minSamples ?? 20}）</span>}
            {cal && (
              <span>
                {eceRep?.state === 'measured' && typeof eceRep.ece === 'number'
                  ? `ECE ${eceRep.ece.toFixed(3)}${typeof eceRep.rawEce === 'number' ? `（前 ${eceRep.rawEce.toFixed(3)}）` : ''}`
                  : `ECE unmeasured${eceRep?.reason ? `（${eceRep.reason}）` : ''}`}
              </span>
            )}
          </div>
        </div>
      </section>
    </div>
  )
}
