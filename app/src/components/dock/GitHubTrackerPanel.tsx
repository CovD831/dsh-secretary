/** 右栏只读 GitHub Issues / PR & CI 面板：一键从 Issue 起 Worktree，或将失败 CI 摘要回喂当前直连工位。 */
import { ExternalLink, GitBranchPlus, GitPullRequest, RefreshCw, Wrench } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { p1Api } from '../../lib/api-p1'
import type { GitHubPrItem, GitHubWorkspaceOverview, ThreadRecord, WorkspaceDef } from '../../types'

interface GitHubTrackerPanelProps {
  readonly workspaces: readonly WorkspaceDef[]
  readonly activeWorkspaceId?: string
  readonly activeThread?: ThreadRecord
  readonly onSpawnedThread?: (thread: ThreadRecord, prefillPrompt: string) => void
  readonly onPrefillPrompt?: (prompt: string) => void
  readonly onOpenConnectors?: () => void
  readonly onToast: (msg: string) => void
}

type TrackerSubTab = 'issues' | 'prs'

const SOURCE_META: Record<GitHubWorkspaceOverview['source'], { label: string; cls: string }> = {
  connector: { label: '零明文连接器', cls: 'pill-sage' },
  gh: { label: '本机 gh CLI', cls: 'pill-slate' },
  none: { label: '未配置', cls: 'pill-brass' },
}

const CHECK_META: Record<GitHubPrItem['checkStatus'], { label: string; cls: string }> = {
  success: { label: 'CI 通过', cls: 'pill-sage' },
  failure: { label: 'CI 失败', cls: 'pill-rust' },
  pending: { label: '检查中', cls: 'pill-brass' },
  unknown: { label: '无检查', cls: 'pill-slate' },
}

export function GitHubTrackerPanel(props: GitHubTrackerPanelProps) {
  const [wsId, setWsId] = useState(() => props.activeWorkspaceId || props.workspaces[0]?.id || '')
  const [subTab, setSubTab] = useState<TrackerSubTab>('issues')
  const [overview, setOverview] = useState<GitHubWorkspaceOverview | null>(null)
  const [loading, setLoading] = useState(false)
  const [busyKey, setBusyKey] = useState('')
  const [err, setErr] = useState('')

  useEffect(() => {
    if (props.activeWorkspaceId && props.workspaces.some(w => w.id === props.activeWorkspaceId)) {
      setWsId(props.activeWorkspaceId)
    } else if (!wsId || !props.workspaces.some(w => w.id === wsId)) {
      setWsId(props.workspaces[0]?.id ?? '')
    }
  }, [props.activeWorkspaceId, props.workspaces, wsId])

  const loadOverview = useCallback(async (refresh = false) => {
    if (!wsId) { setOverview(null); return }
    setLoading(true); setErr('')
    try {
      const data = await p1Api.getGitHubOverview(wsId, refresh)
      setOverview(data)
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
    } finally { setLoading(false) }
  }, [wsId])

  useEffect(() => { void loadOverview(false) }, [loadOverview])

  const handleSpawn = async (issueNumber: number, title: string, bodyPreview: string, htmlUrl: string) => {
    if (!wsId) return
    setBusyKey(`issue-${issueNumber}`)
    try {
      const res = await p1Api.spawnThreadFromIssue(wsId, {
        issueNumber, title, body: bodyPreview, htmlUrl, autoSend: false,
      })
      props.onSpawnedThread?.(res.thread, res.prompt)
      props.onToast(`已为 Issue #${issueNumber} 创建 Worktree 工位并预填提示词`)
    } catch (e) {
      props.onToast(e instanceof Error ? e.message : String(e))
    } finally { setBusyKey('') }
  }

  const handleFeedCi = async (pr: GitHubPrItem) => {
    if (!props.activeThread) return
    setBusyKey(`pr-${pr.number}`)
    try {
      const failed = pr.checks.filter(c => c.conclusion === 'failure' || c.conclusion === 'timed_out' || c.conclusion === 'cancelled' || c.status === 'failure')
      const res = await p1Api.feedCiFailureToThread(props.activeThread.id, {
        prNumber: pr.number,
        prTitle: pr.title,
        htmlUrl: pr.htmlUrl,
        failedChecks: failed.length > 0 ? failed : pr.checks,
        autoSend: false,
      })
      props.onPrefillPrompt?.(res.prompt)
      props.onToast(`已将 PR #${pr.number} 失败 CI 摘要填入输入框，请核对后发送`)
    } catch (e) {
      props.onToast(e instanceof Error ? e.message : String(e))
    } finally { setBusyKey('') }
  }

  if (props.workspaces.length === 0) {
    return <div className="banner-info">暂无工作区，请先在治理设置中添加 Git 工作区后再查看 GitHub Issues 与 PR。</div>
  }

  const src = overview ? SOURCE_META[overview.source] : null
  const issues = overview?.issues ?? []
  const prs = overview?.prs ?? []

  return (
    <div className="gov-list">
      <div className="diff-toolbar">
        <select className="select select-sm" aria-label="选择工作区" value={wsId} onChange={e => setWsId(e.target.value)}>
          {props.workspaces.map(w => <option key={w.id} value={w.id}>{w.id}</option>)}
        </select>
        <button type="button" className="btn btn-ghost btn-xs" disabled={loading || !wsId} onClick={() => void loadOverview(true)}>
          <RefreshCw size={12} /> {loading ? '刷新中…' : '刷新'}
        </button>
      </div>

      <div className="gov-subtabs" role="tablist">
        <button type="button" role="tab" className={`btn btn-xs${subTab === 'issues' ? ' btn-primary' : ' btn-ghost'}`} onClick={() => setSubTab('issues')}>
          Issues ({issues.length})
        </button>
        <button type="button" role="tab" className={`btn btn-xs${subTab === 'prs' ? ' btn-primary' : ' btn-ghost'}`} onClick={() => setSubTab('prs')}>
          PR &amp; CI ({prs.length})
        </button>
        <span className="btn-grow" />
        {overview?.repo && <span className="muted mono">{overview.repo}</span>}
        {src && <span className={`pill ${src.cls}`}>{src.label}</span>}
      </div>

      {err && <div className="banner-info">{err}</div>}

      {overview && (overview.source === 'none' || !overview.ok) && (
        <div className="gov-card">
          <div className="gov-row-sub">
            {overview.reason ?? '未检测到可用的 GitHub 连接器或本机 gh CLI 凭据，请先配置零明文 GitHub 连接器。'}
          </div>
          {props.onOpenConnectors && (
            <div className="topbar-group">
              <button type="button" className="btn btn-primary btn-xs" onClick={props.onOpenConnectors}>
                去配置连接器
              </button>
            </div>
          )}
        </div>
      )}

      {subTab === 'issues' ? (
        issues.length === 0 ? (
          !loading && <div className="muted">当前仓库暂无开放的 Issues。</div>
        ) : issues.map(item => (
          <div key={item.number} className="gov-card">
            <div className="gov-card-head">
              <span className="gov-row-title">
                <span className="pill mono">#{item.number}</span> {item.title}
              </span>
              {item.htmlUrl && (
                <a className="btn btn-ghost btn-xs" href={item.htmlUrl} target="_blank" rel="noreferrer" title="在 GitHub 打开">
                  <ExternalLink size={12} />
                </a>
              )}
            </div>
            {item.labels.length > 0 && (
              <div className="gov-card-meta">
                {item.labels.map(lb => <span key={lb} className="pill">{lb}</span>)}
              </div>
            )}
            <div className="gov-card-meta">
              <span>@{item.author}</span>
              {item.bodyPreview && <span>· {item.bodyPreview}</span>}
            </div>
            <div className="topbar-group">
              <button
                type="button"
                className="btn btn-primary btn-xs"
                disabled={busyKey === `issue-${item.number}`}
                onClick={() => void handleSpawn(item.number, item.title, item.bodyPreview, item.htmlUrl)}
              >
                <GitBranchPlus size={12} /> {busyKey === `issue-${item.number}` ? '创建中…' : '起 Worktree'}
              </button>
            </div>
          </div>
        ))
      ) : (
        prs.length === 0 ? (
          !loading && <div className="muted">当前仓库暂无开放的 Pull Requests。</div>
        ) : prs.map(pr => {
          const chk = CHECK_META[pr.checkStatus]
          return (
            <div key={pr.number} className="gov-card">
              <div className="gov-card-head">
                <span className="gov-row-title">
                  <GitPullRequest size={13} /> <span className="pill mono">#{pr.number}</span> {pr.title}
                </span>
                <span className="topbar-group">
                  {pr.draft && <span className="pill pill-slate">Draft</span>}
                  <span className={`pill ${chk.cls}`}>{chk.label}</span>
                </span>
              </div>
              <div className="gov-card-meta mono">
                {pr.headRef} → {pr.baseRef}
                {pr.htmlUrl && (
                  <a className="btn btn-ghost btn-xs" href={pr.htmlUrl} target="_blank" rel="noreferrer" title="在 GitHub 打开">
                    <ExternalLink size={12} />
                  </a>
                )}
              </div>
              {pr.checks.length > 0 && (
                <details className="gov-details">
                  <summary>查看检查项 ({pr.checks.length})</summary>
                  <div className="gov-details-body">
                    {pr.checks.map((c, idx) => (
                      <div key={`${c.name}-${idx}`} className="gov-row">
                        <span className="gov-row-sub mono">{c.name}</span>
                        <span className="pill">
                          {c.conclusion ?? c.status}
                        </span>
                      </div>
                    ))}
                  </div>
                </details>
              )}
              {pr.checkStatus === 'failure' && props.activeThread && (
                <div className="topbar-group">
                  <button
                    type="button"
                    className="btn btn-xs"
                    disabled={busyKey === `pr-${pr.number}`}
                    onClick={() => void handleFeedCi(pr)}
                  >
                    <Wrench size={12} /> {busyKey === `pr-${pr.number}` ? '整理中…' : '回喂失败 CI'}
                  </button>
                </div>
              )}
            </div>
          )
        })
      )}
    </div>
  )
}
