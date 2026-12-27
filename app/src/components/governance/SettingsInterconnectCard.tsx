/** 外部智能体互联与能力分享包控制卡：本机回环管理访问令牌与两步预览安全导入。 */
import { Copy, KeyRound, Package, RefreshCw, ShieldCheck, Smartphone, X } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { interconnectApi, type AgentPackSummary, type InterconnectOverview } from '../../lib/api-interconnect'
import { MobilePairModal } from './MobilePairModal'

async function copyText(text: string): Promise<boolean> {
  if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) return false
  try { await navigator.clipboard.writeText(text); return true } catch { return false }
}

export function SettingsInterconnectCard(props: { readonly onMessage: (msg: string) => void }) {
  const [overview, setOverview] = useState<InterconnectOverview | null>(null)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState<string | null>(null)
  const [grantName, setGrantName] = useState('')
  const [envoyId, setEnvoyId] = useState('default')
  const [issuedToken, setIssuedToken] = useState<string | null>(null)
  const [packName, setPackName] = useState('')
  const [packJson, setPackJson] = useState('')
  const [previewSummary, setPreviewSummary] = useState<AgentPackSummary | null>(null)
  const [showPairModal, setShowPairModal] = useState(false)

  const reload = useCallback(async (silent = false) => {
    try {
      const data = await interconnectApi.getOverview()
      setOverview(data)
      if (data.envoys.length > 0 && !data.envoys.some(e => e.id === envoyId)) setEnvoyId(data.envoys[0]!.id)
    } catch (e) {
      if (!silent) props.onMessage(`读取互联状态失败：${e instanceof Error ? e.message : String(e)}`)
    } finally { setLoading(false) }
  }, [envoyId, props.onMessage])

  useEffect(() => { void reload(true) }, [reload])

  const handleToggleEnabled = async (next: boolean) => {
    setBusy('toggle')
    try {
      const res = await interconnectApi.updateConfig({ enabled: next })
      setOverview(prev => (prev ? { ...prev, config: res.config } : prev))
      props.onMessage(next ? '已开启外部智能体互联' : '已关闭外部智能体互联')
    } catch (e) { props.onMessage(`切换失败：${e instanceof Error ? e.message : String(e)}`) }
    finally { setBusy(null) }
  }

  const handleIssueGrant = async () => {
    const cleanName = grantName.trim()
    if (!cleanName) { props.onMessage('请先填写访问令牌名称'); return }
    setBusy('issue')
    try {
      const res = await interconnectApi.issueGrant({ name: cleanName, envoyId })
      setIssuedToken(res.plaintextToken)
      setGrantName('')
      setOverview(prev => (prev ? { ...prev, grants: [...prev.grants, res.grant] } : prev))
      props.onMessage(`已签发访问令牌「${res.grant.name}」，请立即复制保存`)
    } catch (e) { props.onMessage(`签发失败：${e instanceof Error ? e.message : String(e)}`) }
    finally { setBusy(null) }
  }

  const handleRevokeGrant = async (id: string, name: string) => {
    setBusy(`revoke:${id}`)
    try {
      await interconnectApi.revokeGrant(id)
      setOverview(prev => (prev ? { ...prev, grants: prev.grants.map(g => (g.id === id ? { ...g, revoked: true } : g)) } : prev))
      props.onMessage(`已撤销访问令牌「${name}」`)
    } catch (e) { props.onMessage(`撤销失败：${e instanceof Error ? e.message : String(e)}`) }
    finally { setBusy(null) }
  }

  const handleExportPack = async () => {
    setBusy('export')
    try {
      const res = await interconnectApi.exportAgentPack({ name: packName.trim() || '能力分享包' })
      setPackJson(JSON.stringify(res.pack, null, 2))
      setPreviewSummary(null)
      props.onMessage(`已导出能力分享包「${res.summary.name}」`)
    } catch (e) { props.onMessage(`导出失败：${e instanceof Error ? e.message : String(e)}`) }
    finally { setBusy(null) }
  }

  const parsePackPayload = (): unknown | null => {
    const raw = packJson.trim()
    if (!raw) { props.onMessage('请先粘贴或导出能力分享包内容'); return null }
    try { return JSON.parse(raw) } catch { props.onMessage('能力分享包格式无效，请检查内容是否完整'); return null }
  }

  const handlePreviewImport = async () => {
    const parsed = parsePackPayload()
    if (!parsed) return
    setBusy('preview')
    try {
      const res = await interconnectApi.importAgentPack({ pack: parsed, dryRun: true })
      setPreviewSummary(res.summary ?? null)
      props.onMessage('校验与预览完成，确认无误后再执行安全导入')
    } catch (e) {
      setPreviewSummary(null)
      props.onMessage(`校验失败：${e instanceof Error ? e.message : String(e)}`)
    } finally { setBusy(null) }
  }

  const handleConfirmImport = async () => {
    const parsed = parsePackPayload()
    if (!parsed) return
    setBusy('import')
    try {
      await interconnectApi.importAgentPack({ pack: parsed, dryRun: false, confirm: true })
      setPreviewSummary(null)
      props.onMessage('能力分享包已安全导入，新增资产默认为停用状态')
    } catch (e) { props.onMessage(`导入失败：${e instanceof Error ? e.message : String(e)}`) }
    finally { setBusy(null) }
  }

  const activeGrants = (overview?.grants ?? []).filter(g => !g.revoked)
  const enabled = Boolean(overview?.config.enabled)

  return (
    <>
      <section className="gov-section" data-setting-id="ops-remote-access" data-testid="settings-remote-access-card">
        <div className="gov-section-head">
          <h3 className="gov-section-title">手机配对与远程接入</h3>
          <button type="button" className="btn btn-xs" onClick={() => setShowPairModal(true)}>
            <Smartphone size={12} /> 打开配对与组网
          </button>
        </div>
        <div className="gov-row-sub">统一管理手机扫码配对、公网隧道、多设备中继、局域网监听与 Tailscale 跨机 SSH/A2A 组网。</div>
      </section>
      <section className="gov-section" data-setting-id="ops-interconnect" data-testid="settings-interconnect-card">
      <div className="gov-section-head">
        <h3 className="gov-section-title">外部智能体互联与能力包</h3>
        <div className="topbar-group">
          <span className={`pill ${enabled ? 'pill-sage' : 'pill-brass'}`}>{enabled ? '已开启' : '已关闭'}</span>
          <button type="button" className="btn btn-xs" disabled={busy !== null} onClick={() => void reload(false)}>
            <RefreshCw size={12} /> 刷新
          </button>
        </div>
      </div>

      <div className="gov-card">
        <div className="gov-card-head">
          <label className="check-label">
            <input type="checkbox" checked={enabled} disabled={loading || busy !== null} onChange={e => void handleToggleEnabled(e.target.checked)} />
            外部互联开关
          </label>
          <span className="muted mono tabular">{overview?.agentCardUrl ?? '/.well-known/agent-card.json'}</span>
        </div>

        <div className="field-row">
          <input className="input" aria-label="访问令牌名称" value={grantName} onChange={e => setGrantName(e.target.value)} placeholder="授权名称（如 外部协作节点）" />
          {(overview?.envoys.length ?? 0) > 1 && (
            <select className="select" aria-label="目标外交分身" value={envoyId} onChange={e => setEnvoyId(e.target.value)}>
              {overview!.envoys.map(ev => <option key={ev.id} value={ev.id}>{ev.name}</option>)}
            </select>
          )}
          <button type="button" className="btn btn-primary btn-xs" disabled={busy !== null} onClick={() => void handleIssueGrant()}>
            <KeyRound size={12} /> {busy === 'issue' ? '签发中…' : '签发访问令牌'}
          </button>
        </div>

        {issuedToken && (
          <div className="gov-banner-ok" role="status">
            <div className="gov-card-head">
              <div className="gov-row-main">
                <div>访问令牌仅展示一次，请立即复制保存：</div>
                <div className="mono">{issuedToken}</div>
              </div>
              <div className="topbar-group">
                <button type="button" className="btn btn-xs" onClick={async () => props.onMessage((await copyText(issuedToken)) ? '已复制访问令牌' : '请手动选中复制访问令牌')}>
                  <Copy size={12} /> 复制
                </button>
                <button type="button" className="btn btn-ghost btn-xs" onClick={() => setIssuedToken(null)}><X size={12} /> 关闭</button>
              </div>
            </div>
          </div>
        )}

        <div className="gov-list">
          {activeGrants.length === 0 ? (
            <div className="muted">暂无生效中的外部访问令牌。</div>
          ) : activeGrants.map(g => (
            <div key={g.id} className="gov-row">
              <div className="gov-row-main">
                <span className="gov-row-title">{g.name}</span>
                <span className="gov-row-sub mono tabular">{g.tokenMask} · 今日调用 {g.callsToday ?? 0}/{g.dailyCallLimit ?? 50}</span>
              </div>
              <button type="button" className="btn btn-danger btn-xs" disabled={busy !== null} onClick={() => void handleRevokeGrant(g.id, g.name)}>撤销</button>
            </div>
          ))}
        </div>
      </div>

      <div className="gov-card">
        <div className="gov-card-head">
          <span className="gov-row-title"><Package size={13} /> 能力分享包</span>
          <span className="muted">导出自动脱敏，导入先预览且默认停用</span>
        </div>
        <div className="field-row">
          <input className="input" aria-label="能力分享包名称" value={packName} onChange={e => setPackName(e.target.value)} placeholder="能力分享包名称（如 团队通用能力包）" />
          <button type="button" className="btn btn-xs" disabled={busy !== null} onClick={() => void handleExportPack()}>
            {busy === 'export' ? '导出中…' : '导出能力分享包'}
          </button>
        </div>
        <textarea
          className="gov-textarea mono"
          aria-label="能力分享包内容"
          rows={5}
          value={packJson}
          onChange={e => { setPackJson(e.target.value); setPreviewSummary(null) }}
          placeholder="粘贴能力分享包内容后先校验与预览"
        />
        <div className="topbar-group">
          {packJson.trim() && (
            <button type="button" className="btn btn-ghost btn-xs" onClick={async () => props.onMessage((await copyText(packJson)) ? '已复制能力分享包内容' : '请手动选中复制内容')}>
              <Copy size={12} /> 复制内容
            </button>
          )}
          <button type="button" className="btn btn-xs" disabled={busy !== null} onClick={() => void handlePreviewImport()}>
            <ShieldCheck size={12} /> {busy === 'preview' ? '校验中…' : '校验与预览'}
          </button>
          {previewSummary && (
            <button type="button" className="btn btn-primary btn-xs" disabled={busy !== null} onClick={() => void handleConfirmImport()}>
              {busy === 'import' ? '导入中…' : '确认安全导入（默认停用）'}
            </button>
          )}
        </div>
        {previewSummary && (
          <div className="banner-info mono tabular">
            预览：{previewSummary.name} · 技能 {previewSummary.skills.length} · 工作流 {previewSummary.workflows.length} · 护栏沉淀 {previewSummary.deposits.length} · 公开记忆 {previewSummary.publicMemoriesCount}
          </div>
        )}
      </div>
    </section>
    {showPairModal && <MobilePairModal onClose={() => setShowPairModal(false)} onToast={props.onMessage} />}
    </>
  )
}
