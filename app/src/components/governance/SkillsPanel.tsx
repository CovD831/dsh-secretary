/** 工作区/托管/本机导入 Skill 管理面板：按需扫描宿主候选目录并控制会话级启停，零盲目全局扫描。 */
import { FolderPlus, Search, Trash2 } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { apiExt, type DiscoveredSkillView, type HostSkillCandidate, type SkillSourceKind } from '../../lib/api-ext'

const SOURCE_META: Record<SkillSourceKind, { label: string; cls: string }> = {
  workspace: { label: '工作区', cls: 'pill-sage' },
  managed: { label: '托管', cls: 'pill-slate' },
  imported: { label: '本机导入', cls: 'pill-brass' },
}

export function SkillsPanel(props: { readonly onMessage: (msg: string) => void }) {
  const [skills, setSkills] = useState<DiscoveredSkillView[]>([])
  const [workspaces, setWorkspaces] = useState<Array<{ id: string; repository: string }>>([])
  const [wsId, setWsId] = useState('')
  const [importPath, setImportPath] = useState('')
  const [candidates, setCandidates] = useState<HostSkillCandidate[] | null>(null)
  const [busy, setBusy] = useState(false)

  const refresh = useCallback(async (targetWs?: string) => {
    try {
      const res = await apiExt.listSkills(targetWs)
      setSkills(res.skills)
      setWorkspaces(res.workspaces)
      if (!targetWs && !wsId && res.workspaces[0]) setWsId(res.workspaces[0].id)
    } catch (e) { props.onMessage(e instanceof Error ? e.message : String(e)) }
  }, [props.onMessage, wsId])

  useEffect(() => { void refresh(wsId || undefined) }, [wsId])

  const handleToggle = async (s: DiscoveredSkillView) => {
    setBusy(true)
    try {
      await apiExt.setSkillEnabled(s.name, !s.enabled)
      props.onMessage(`${s.enabled ? '已停用' : '已启用'} Skill「${s.name}」`)
      await refresh(wsId || undefined)
    } catch (e) { props.onMessage(e instanceof Error ? e.message : String(e)) }
    finally { setBusy(false) }
  }

  const handleImport = async (dir: string) => {
    if (!dir.trim()) { props.onMessage('请填写包含 SKILL.md 的本地目录路径'); return }
    setBusy(true)
    try {
      const res = await apiExt.importSkillDir(dir.trim())
      setImportPath('')
      props.onMessage(`已导入 Skill「${res.skill.name}」`)
      await refresh(wsId || undefined)
      if (candidates) setCandidates(prev => prev?.map(c => c.dir === res.skill.dir ? { ...c, alreadyImported: true } : c) ?? null)
    } catch (e) { props.onMessage(e instanceof Error ? e.message : String(e)) }
    finally { setBusy(false) }
  }

  const handleRemoveImport = async (s: DiscoveredSkillView) => {
    setBusy(true)
    try {
      await apiExt.removeImportedSkill(s.dir)
      props.onMessage(`已从导入白名单移除「${s.name}」（未删除磁盘原文件）`)
      await refresh(wsId || undefined)
    } catch (e) { props.onMessage(e instanceof Error ? e.message : String(e)) }
    finally { setBusy(false) }
  }

  const handleScanHost = async () => {
    setBusy(true)
    try {
      const res = await apiExt.discoverHostSkills()
      setCandidates(res.candidates)
      props.onMessage(`在本机 ~/.agents / ~/.claude 目录扫描到 ${res.candidates.length} 个候选 Skill`)
    } catch (e) { props.onMessage(e instanceof Error ? e.message : String(e)) }
    finally { setBusy(false) }
  }

  return (
    <div className="gov-section">
      <div className="gov-section-head">
        <span className="field-label">已挂载与自动发现的 Skill ({skills.length})</span>
        <div className="topbar-group">
          {workspaces.length > 0 && (
            <select className="select select-sm" aria-label="选择工作区" value={wsId} onChange={e => setWsId(e.target.value)}>
              {workspaces.map(w => <option key={w.id} value={w.id}>{w.id}</option>)}
            </select>
          )}
          <button type="button" className="btn btn-xs" disabled={busy} onClick={() => void handleScanHost()}>
            <Search size={12} /> 扫描本机 Skill
          </button>
        </div>
      </div>

      <div className="topbar-group">
        <input
          className="input mono"
          value={importPath}
          onChange={e => setImportPath(e.target.value)}
          placeholder="输入含 SKILL.md 的本地目录路径手动导入…"
        />
        <button type="button" className="btn btn-primary btn-xs" disabled={busy || !importPath.trim()} onClick={() => void handleImport(importPath)}>
          <FolderPlus size={12} /> 导入目录
        </button>
      </div>

      {candidates && (
        <div className="gov-card">
          <div className="gov-card-head">
            <strong className="gov-section-title">本机候选 Skill（按需显式导入）</strong>
            <button type="button" className="btn btn-ghost btn-xs" onClick={() => setCandidates(null)}>收起</button>
          </div>
          {candidates.length === 0 ? (
            <div className="muted">~/.agents/skills 与 ~/.claude/skills 下未发现可用 Skill。</div>
          ) : (
            <div className="gov-list">
              {candidates.map(c => (
                <div key={`${c.origin}:${c.dir}`} className="gov-row">
                  <div className="gov-row-main">
                    <span className="gov-row-title">
                      <span className="pill pill-slate mono">{c.origin}</span> {c.name}
                    </span>
                    <span className="gov-row-sub">{c.description} · <span className="mono">{c.dir}</span></span>
                  </div>
                  <button type="button" className="btn btn-xs btn-primary" disabled={busy || c.alreadyImported} onClick={() => void handleImport(c.dir)}>
                    {c.alreadyImported ? '已导入' : '导入'}
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      <div className="gov-list">
        {skills.length === 0 ? (
          <div className="muted">当前工作区未发现 `.agents/skills` / `.claude/skills`，也尚未导入 Skill。</div>
        ) : skills.map(s => {
          const badge = SOURCE_META[s.source]
          return (
            <div key={`${s.source}:${s.name}`} className="gov-row">
              <div className="gov-row-main">
                <span className="gov-row-title">
                  <span className={`pill ${badge.cls}`}>{badge.label}</span>
                  <span className="pill mono">{s.name}</span>
                  {!s.enabled && <span className="pill pill-rust">已停用</span>}
                </span>
                <span className="gov-row-sub">{s.description}</span>
                <span className="gov-row-sub mono">{s.dir}</span>
              </div>
              <div className="topbar-group">
                <button type="button" className="btn btn-ghost btn-xs" disabled={busy} onClick={() => void handleToggle(s)}>
                  {s.enabled ? '停用' : '启用'}
                </button>
                {s.source === 'imported' && (
                  <button type="button" className="btn btn-ghost btn-xs" title="从导入列表移除" disabled={busy} onClick={() => void handleRemoveImport(s)}>
                    <Trash2 size={12} />
                  </button>
                )}
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
}
