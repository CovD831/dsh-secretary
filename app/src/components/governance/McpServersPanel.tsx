/** 受控 MCP 服务配置与本机发现面板：隔离于 <stateDir>/mcp.json、支持绑定安全存储凭据、默认 deferred。 */
import { Plus, Search, Trash2 } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { api } from '../../lib/api'
import { apiExt, type HostMcpCandidate, type McpExposure, type PublicMcpServerView } from '../../lib/api-ext'
import type { PublicConnectorView } from '../../types'

const EXPOSURE_LABELS: Record<McpExposure, string> = {
  deferred: '按需检索 (推荐)',
  codemode: '代码桥接 (codemode)',
  direct: '直接声明',
  hidden: '隐藏',
}

export function McpServersPanel(props: { readonly onMessage: (msg: string) => void; readonly vaultItems?: readonly PublicConnectorView[] }) {
  const [servers, setServers] = useState<PublicMcpServerView[]>([])
  const [errors, setErrors] = useState<string[]>([])
  const [loadedVault, setLoadedVault] = useState<PublicConnectorView[]>([])
  const [candidates, setCandidates] = useState<HostMcpCandidate[] | null>(null)
  const [showAdd, setShowAdd] = useState(false)
  const [transport, setTransport] = useState<'stdio' | 'http'>('stdio')
  const [srvName, setSrvName] = useState('')
  const [command, setCommand] = useState('')
  const [argsText, setArgsText] = useState('')
  const [url, setUrl] = useState('')
  const [bearerToken, setBearerToken] = useState('')
  const [secretRefId, setSecretRefId] = useState('')
  const [secretRefEnv, setSecretRefEnv] = useState('')
  const [secretRefHeader, setSecretRefHeader] = useState('Authorization')
  const [description, setDescription] = useState('')
  const [exposure, setExposure] = useState<McpExposure>('deferred')
  const [confirmDel, setConfirmDel] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const vaultTokens = (props.vaultItems ?? loadedVault).filter(c => c.kind === 'token')

  const refresh = useCallback(async () => {
    try {
      const res = await apiExt.listMcpServers()
      setServers(res.servers); setErrors(res.errors)
    } catch (e) { props.onMessage(e instanceof Error ? e.message : String(e)) }
  }, [props.onMessage])

  useEffect(() => { void refresh() }, [refresh])

  useEffect(() => {
    if (!showAdd || props.vaultItems) return
    let active = true
    void api.listConnectors()
      .then(list => { if (active) setLoadedVault(list) })
      .catch(e => { if (active) props.onMessage(e instanceof Error ? `读取安全存储列表失败：${e.message}` : String(e)) })
    return () => { active = false }
  }, [showAdd, props.vaultItems, props.onMessage])

  const handleSelectRef = (nextId: string) => {
    setSecretRefId(nextId)
    if (transport === 'stdio' && nextId && !secretRefEnv.trim()) {
      const hit = vaultTokens.find(t => t.id === nextId)
      if (hit?.envVarName) setSecretRefEnv(hit.envVarName)
    }
  }

  const handleSaveNew = async () => {
    const clean = srvName.trim()
    if (!clean) { props.onMessage('请填写 MCP 服务名称'); return }
    setBusy(true)
    try {
      const args = argsText.trim() ? argsText.trim().split(/\s+/) : []
      const refPayload = secretRefId
        ? {
            secretRefId,
            ...(transport === 'stdio' && secretRefEnv.trim() ? { secretRefEnv: secretRefEnv.trim() } : {}),
            ...(transport === 'http' ? { secretRefHeader: secretRefHeader.trim() || 'Authorization' } : {}),
          }
        : {}
      const res = await apiExt.saveMcpServer(clean, {
        type: transport === 'stdio' ? 'stdio' : 'streamable-http',
        ...(transport === 'stdio' ? { command: command.trim(), args } : {
          url: url.trim(),
          ...(!secretRefId && bearerToken.trim() ? { headers: { Authorization: `Bearer ${bearerToken.trim()}` } } : {}),
        }),
        ...refPayload,
        ...(description.trim() ? { description: description.trim() } : {}),
        exposure,
        enabled: true,
      })
      setServers(res.servers); setErrors(res.errors); setShowAdd(false)
      setSrvName(''); setCommand(''); setArgsText(''); setUrl(''); setBearerToken('')
      setSecretRefId(''); setSecretRefEnv(''); setSecretRefHeader('Authorization'); setDescription('')
      props.onMessage(`已保存 MCP 服务「${res.server.name}」（默认暴露模式：${res.server.exposure}）`)
    } catch (e) { props.onMessage(e instanceof Error ? e.message : String(e)) }
    finally { setBusy(false) }
  }

  const handleExposure = async (s: PublicMcpServerView, next: McpExposure) => {
    setBusy(true)
    try {
      const res = await apiExt.saveMcpServer(s.name, { exposure: next })
      setServers(res.servers); props.onMessage(`已更新 MCP 服务「${s.name}」暴露策略为 ${EXPOSURE_LABELS[next]}`)
    } catch (e) { props.onMessage(e instanceof Error ? e.message : String(e)) }
    finally { setBusy(false) }
  }

  const handleToggle = async (s: PublicMcpServerView) => {
    setBusy(true)
    try {
      const res = await apiExt.setMcpEnabled(s.name, !s.enabled)
      setServers(res.servers); props.onMessage(`${s.enabled ? '已停用' : '已启用'} MCP 服务「${s.name}」`)
    } catch (e) { props.onMessage(e instanceof Error ? e.message : String(e)) }
    finally { setBusy(false) }
  }

  const handleDelete = async (name: string) => {
    setBusy(true)
    try {
      const res = await apiExt.deleteMcpServer(name)
      setServers(res.servers); setConfirmDel(null)
      props.onMessage(`已删除 MCP 服务「${name}」`)
    } catch (e) { props.onMessage(e instanceof Error ? e.message : String(e)) }
    finally { setBusy(false) }
  }

  const handleDiscover = async () => {
    setBusy(true)
    try {
      const res = await apiExt.discoverHostMcp()
      setCandidates(res.candidates)
      props.onMessage(`在本机 Claude/Cursor/Codex/Pi 配置中发现 ${res.candidates.length} 个候选 MCP 服务`)
    } catch (e) { props.onMessage(e instanceof Error ? e.message : String(e)) }
    finally { setBusy(false) }
  }

  const handleImportCandidate = async (c: HostMcpCandidate) => {
    setBusy(true)
    try {
      const res = await apiExt.importHostMcp(c.name, c.origin)
      setServers(res.servers)
      setCandidates(prev => prev?.map(x => x.name === c.name && x.origin === c.origin ? { ...x, alreadyConfigured: true } : x) ?? null)
      props.onMessage(`已将「${c.name}」导入为待启用草稿（默认 deferred 按需检索），确认无误后点启用`)
    } catch (e) { props.onMessage(e instanceof Error ? e.message : String(e)) }
    finally { setBusy(false) }
  }

  const fillImGatewayPreset = () => {
    setSrvName('im-gateway'); setTransport('http'); setUrl('http://127.0.0.1:8765/mcp')
    setDescription('查询微信、QQ、Telegram 群聊高优告警、时段摘要与消息检索')
    setExposure('deferred'); setShowAdd(true)
  }

  return (
    <div className="gov-section">
      <div className="gov-section-head">
        <span className="field-label">受控 MCP 服务（隔离于 stateDir/mcp.json · 默认 deferred 防前缀膨胀 · 写操作需审批）</span>
        <div className="topbar-group">
          <button type="button" className="btn btn-xs" disabled={busy} onClick={fillImGatewayPreset}>
            填入群聊网关预设
          </button>
          <button type="button" className="btn btn-xs" disabled={busy} onClick={() => void handleDiscover()}>
            <Search size={12} /> 发现本机 MCP
          </button>
          <button type="button" className="btn btn-primary btn-xs" onClick={() => setShowAdd(v => !v)}>
            <Plus size={12} /> 新增 MCP 服务
          </button>
        </div>
      </div>

      {errors.length > 0 && <div className="banner-err">{errors.join('；')}</div>}

      {showAdd && (
        <div className="gov-card">
          <div className="field-row">
            <input className="input mono" value={srvName} onChange={e => setSrvName(e.target.value)} placeholder="服务标识（如 context7）" />
            <select className="select" value={transport} onChange={e => setTransport(e.target.value === 'http' ? 'http' : 'stdio')}>
              <option value="stdio">本地 stdio 子进程</option>
              <option value="http">远程 Streamable HTTP</option>
            </select>
          </div>
          {transport === 'stdio' ? (
            <div className="field-row">
              <input className="input mono" value={command} onChange={e => setCommand(e.target.value)} placeholder="command（如 npx）" />
              <input className="input mono" value={argsText} onChange={e => setArgsText(e.target.value)} placeholder="args（空格分隔）" />
            </div>
          ) : (
            <div className="field-row">
              <input className="input mono" value={url} onChange={e => setUrl(e.target.value)} placeholder="https://example.com/mcp" />
              {!secretRefId && (
                <input className="input mono" type="password" value={bearerToken} onChange={e => setBearerToken(e.target.value)} placeholder="Bearer Token（可选，Vault 加密落盘）" />
              )}
            </div>
          )}
          <div className="field-row">
            <select className="select" aria-label="绑定安全存储凭据" value={secretRefId} onChange={e => handleSelectRef(e.target.value)}>
              <option value="">不绑定安全存储凭据（可选）</option>
              {vaultTokens.map(t => (
                <option key={t.id} value={t.id}>{t.name} ({t.id}){t.secretMasked ? ` · ${t.secretMasked}` : ''}</option>
              ))}
            </select>
            {secretRefId && (transport === 'stdio' ? (
              <input className="input mono" aria-label="注入环境变量名" value={secretRefEnv} onChange={e => setSecretRefEnv(e.target.value)} placeholder="注入环境变量名（如 GITHUB_TOKEN）" />
            ) : (
              <input className="input mono" aria-label="注入 Header 名" value={secretRefHeader} onChange={e => setSecretRefHeader(e.target.value)} placeholder="Authorization" />
            ))}
          </div>
          <div className="field-row">
            <input className="input" value={description} onChange={e => setDescription(e.target.value)} placeholder="一句话用途说明（供 tool_search 检索）" />
            <select className="select" value={exposure} onChange={e => setExposure(e.target.value as McpExposure)}>
              {(Object.keys(EXPOSURE_LABELS) as McpExposure[]).map(k => <option key={k} value={k}>{EXPOSURE_LABELS[k]}</option>)}
            </select>
          </div>
          <div className="topbar-group">
            <button type="button" className="btn btn-primary btn-xs" disabled={busy} onClick={() => void handleSaveNew()}>保存服务</button>
            <button type="button" className="btn btn-ghost btn-xs" onClick={() => setShowAdd(false)}>取消</button>
          </div>
        </div>
      )}

      {candidates && (
        <div className="gov-card">
          <div className="gov-card-head">
            <strong className="gov-section-title">本机已安装的 MCP 候选（导入后默认禁用）</strong>
            <button type="button" className="btn btn-ghost btn-xs" onClick={() => setCandidates(null)}>收起</button>
          </div>
          {candidates.length === 0 ? (
            <div className="muted">~/.claude.json、~/.cursor/mcp.json、~/.codex/config.toml 与 ~/.pi/agent/mcp.json 中未发现候选服务。</div>
          ) : (
            <div className="gov-list">
              {candidates.map(c => (
                <div key={`${c.origin}:${c.name}`} className="gov-row">
                  <div className="gov-row-main">
                    <span className="gov-row-title">
                      <span className="pill pill-slate mono">{c.origin}</span>
                      <span className="pill mono">{c.name}</span>
                      <span className="pill">{c.transport.toUpperCase()}</span>
                    </span>
                    <span className="gov-row-sub mono">{c.summary}</span>
                  </div>
                  <button type="button" className="btn btn-xs btn-primary" disabled={busy || c.alreadyConfigured} onClick={() => void handleImportCandidate(c)}>
                    {c.alreadyConfigured ? '已接入' : '导入为草稿'}
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      <div className="gov-list">
        {servers.length === 0 ? (
          <div className="muted">尚未接入任何 MCP 服务。默认推荐使用 deferred 按需检索模式，避免无关工具 Schema 撑爆上下文。</div>
        ) : servers.map(s => (
          <div key={s.name} className="gov-row">
            <div className="gov-row-main">
              <span className="gov-row-title">
                <span className={`pill ${s.transport === 'http' ? 'pill-sage' : 'pill-slate'}`}>{s.transport.toUpperCase()}</span>
                <span className="pill mono">{s.name}</span>
                {s.secretRefId && <span className="pill pill-sage mono">引用凭据: {s.secretRefId}</span>}
                {!s.enabled && <span className="pill pill-brass">待启用 / 已停用</span>}
              </span>
              <span className="gov-row-sub mono">
                {s.transport === 'http' ? s.url : [s.command, ...(s.args ?? [])].join(' ')}
                {s.secretRefEnv ? ` · refEnv: ${s.secretRefEnv}` : ''}
                {s.secretRefHeader ? ` · refHeader: ${s.secretRefHeader}` : ''}
                {Object.keys(s.headersMasked).length > 0 ? ` · headers: [${Object.keys(s.headersMasked).join(', ')}]` : ''}
                {Object.keys(s.envMasked).length > 0 ? ` · env: [${Object.keys(s.envMasked).join(', ')}]` : ''}
              </span>
              {s.description && <span className="gov-row-sub">{s.description}</span>}
            </div>
            <div className="topbar-group">
              <select className="select select-sm" aria-label={`暴露策略 ${s.name}`} disabled={busy} value={s.exposure} onChange={e => void handleExposure(s, e.target.value as McpExposure)}>
                {(Object.keys(EXPOSURE_LABELS) as McpExposure[]).map(k => <option key={k} value={k}>{EXPOSURE_LABELS[k]}</option>)}
              </select>
              <button type="button" className="btn btn-xs btn-ghost" disabled={busy} onClick={() => void handleToggle(s)}>
                {s.enabled ? '停用' : '启用'}
              </button>
              {confirmDel === s.name ? (
                <>
                  <button type="button" className="btn btn-danger btn-xs" disabled={busy} onClick={() => void handleDelete(s.name)}>确认删除</button>
                  <button type="button" className="btn btn-ghost btn-xs" onClick={() => setConfirmDel(null)}>取消</button>
                </>
              ) : (
                <button type="button" className="btn btn-ghost btn-xs" aria-label={`删除 ${s.name}`} onClick={() => setConfirmDel(s.name)}>
                  <Trash2 size={12} />
                </button>
              )}
            </div>
          </div>
        ))}
      </div>
    </div>
  )
}
