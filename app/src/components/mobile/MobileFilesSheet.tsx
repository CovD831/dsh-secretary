import { ArrowLeft, AtSign, Check, ChevronRight, Copy, Edit3, FileCode2, Folder, Home, Save, Search } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { api } from '../../lib/api'
import type { WorkspaceFileReadResult, WorkspaceTreeEntry } from '../../types'

interface MobileFilesSheetProps {
  readonly workspaceId: string
  readonly threadId?: string
  readonly inline?: boolean
  readonly onClose: () => void
  readonly onInsertFileRef: (path: string) => void
  readonly onToast: (msg: string) => void
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

export function MobileFilesSheet(props: MobileFilesSheetProps) {
  const [curDir, setCurDir] = useState('')
  const [entries, setEntries] = useState<WorkspaceTreeEntry[]>([])
  const [query, setQuery] = useState('')
  const [searchResults, setSearchResults] = useState<string[]>([])
  const [loading, setLoading] = useState(false)
  const [preview, setPreview] = useState<WorkspaceFileReadResult | null>(null)
  const [blobUrl, setBlobUrl] = useState('')
  const [editing, setEditing] = useState(false)
  const [editDraft, setEditDraft] = useState('')
  const [saving, setSaving] = useState(false)
  const [copied, setCopied] = useState(false)

  const loadTree = useCallback(async (dir: string) => {
    setLoading(true)
    try {
      const res = await api.getWorkspaceTree(props.workspaceId, dir, props.threadId)
      setEntries(res.entries)
    } catch (e) { props.onToast(e instanceof Error ? e.message : String(e)) }
    finally { setLoading(false) }
  }, [props.workspaceId, props.threadId, props.onToast])

  useEffect(() => {
    if (!query.trim()) { setSearchResults([]); void loadTree(curDir); return }
    let alive = true
    const timer = setTimeout(() => {
      setLoading(true)
      void api.searchFiles(props.workspaceId, query.trim(), props.threadId)
        .then(list => { if (alive) setSearchResults(list) })
        .catch(() => { if (alive) setSearchResults([]) })
        .finally(() => { if (alive) setLoading(false) })
    }, 150)
    return () => { alive = false; clearTimeout(timer) }
  }, [curDir, query, props.workspaceId, props.threadId, loadTree])

  useEffect(() => {
    setBlobUrl('')
    if (!preview || !['image', 'video', 'audio'].includes(preview.kind)) return
    let active = true
    let createdUrl = ''
    void api.fetchWorkspaceRawBlob(props.workspaceId, preview.path, props.threadId)
      .then(blob => {
        createdUrl = URL.createObjectURL(blob)
        if (active) setBlobUrl(createdUrl)
        else URL.revokeObjectURL(createdUrl)
      })
      .catch(e => { if (active) props.onToast(e instanceof Error ? e.message : String(e)) })
    return () => { active = false; if (createdUrl) URL.revokeObjectURL(createdUrl) }
  }, [preview, props.workspaceId, props.threadId, props.onToast])

  const openFile = async (path: string) => {
    setLoading(true); setEditing(false)
    try {
      const file = await api.readWorkspaceFile(props.workspaceId, path, props.threadId)
      setPreview(file)
      setEditDraft(file.content ?? '')
    } catch (e) { props.onToast(e instanceof Error ? e.message : String(e)) }
    finally { setLoading(false) }
  }

  const handleSave = async () => {
    if (!preview || preview.truncated || saving) return
    setSaving(true)
    try {
      await api.writeWorkspaceFile(props.workspaceId, { path: preview.path, content: editDraft, threadId: props.threadId })
      setPreview({ ...preview, content: editDraft, size: editDraft.length })
      setEditing(false)
      props.onToast(`已保存 ${preview.name}`)
    } catch (e) { props.onToast(e instanceof Error ? e.message : String(e)) }
    finally { setSaving(false) }
  }

  const handleCopy = async () => {
    if (!preview?.content) return
    try { await navigator.clipboard.writeText(preview.content); setCopied(true); setTimeout(() => setCopied(false), 1500) }
    catch { props.onToast('复制失败') }
  }

  const segments = curDir ? curDir.split('/').filter(Boolean) : []

  const body = (
    <div className="mob-scroll">
      {!preview ? (
          <>
            <div className="mob-search-bar">
              <Search size={15} className="muted" />
              <input className="mob-search-input" value={query} onChange={e => setQuery(e.target.value)} placeholder="搜索工作区文件…" />
            </div>

            {!query.trim() && (
              <div className="mob-breadcrumbs">
                <button type="button" className="mob-crumb" onClick={() => setCurDir('')}>根目录</button>
                {segments.map((seg, i) => {
                  const target = segments.slice(0, i + 1).join('/')
                  return (
                    <span key={target} className="mob-crumb-wrap">
                      <span className="muted">/</span>
                      <button type="button" className="mob-crumb" onClick={() => setCurDir(target)}>{seg}</button>
                    </span>
                  )
                })}
              </div>
            )}

            <div className="mob-file-list">
              {loading && entries.length === 0 && searchResults.length === 0 && <div className="mob-empty-card">加载中…</div>}
              {!loading && entries.length === 0 && searchResults.length === 0 && (
                <div className="mob-empty-card">{query.trim() ? '未找到匹配文件' : '当前目录暂无文件或工作区未就绪'}</div>
              )}

              {query.trim() ? searchResults.map(path => (
                <button key={path} type="button" className="mob-file-row" onClick={() => void openFile(path)}>
                  <FileCode2 size={16} className="muted" />
                  <span className="mob-file-name mono">{path}</span>
                  <ChevronRight size={15} className="muted" />
                </button>
              )) : entries.map(entry => (
                <button
                  key={entry.path} type="button" className="mob-file-row"
                  onClick={() => { if (entry.kind === 'dir') setCurDir(entry.path); else void openFile(entry.path) }}
                >
                  {entry.kind === 'dir' ? <Folder size={16} className="mob-dir-ico" /> : <FileCode2 size={16} className="muted" />}
                  <span className="mob-file-name mono">{entry.name}</span>
                  <span className="mob-file-meta tabular">
                    {entry.kind === 'file' ? formatSize(entry.size) : ''}
                    <ChevronRight size={15} className="muted" />
                  </span>
                </button>
              ))}
            </div>
          </>
        ) : (
          <div className="mob-file-preview">
            <div className="mob-card-row">
              <button type="button" className="btn btn-sm" onClick={() => { setPreview(null); setEditing(false) }}>
                <ArrowLeft size={14} /> 返回列表
              </button>
              <span className="muted mono tabular">{formatSize(preview.size)}</span>
            </div>
            <div className="mob-file-path mono">{preview.path}</div>

            <div className="mob-hstrip">
              <button type="button" className="mob-pill-btn" onClick={() => { props.onInsertFileRef(preview.path); props.onClose() }}>
                <AtSign size={13} /> 引用到对话
              </button>
              {preview.kind === 'text' && (
                <>
                  <button type="button" className="mob-pill-btn" onClick={() => void handleCopy()}>
                    {copied ? <Check size={13} /> : <Copy size={13} />} {copied ? '已复制' : '复制'}
                  </button>
                  {!preview.truncated && (!editing ? (
                    <button type="button" className="mob-pill-btn" onClick={() => { setEditDraft(preview.content ?? ''); setEditing(true) }}>
                      <Edit3 size={13} /> 编辑
                    </button>
                  ) : (
                    <>
                      <button type="button" className="btn btn-primary btn-sm" disabled={saving} onClick={() => void handleSave()}>
                        <Save size={13} /> {saving ? '保存中…' : '保存修改'}
                      </button>
                      <button type="button" className="btn btn-ghost btn-sm" onClick={() => setEditing(false)}>取消</button>
                    </>
                  ))}
                </>
              )}
            </div>

            {preview.kind === 'image' && blobUrl && <img className="mob-media-img" src={blobUrl} alt={preview.name} />}
            {preview.kind === 'video' && blobUrl && <video className="mob-media-video" src={blobUrl} controls playsInline />}
            {preview.kind === 'audio' && blobUrl && <audio className="mob-media-audio" src={blobUrl} controls />}
            {preview.kind === 'text' && (editing ? (
              <textarea className="mob-file-editor mono" rows={16} value={editDraft} onChange={e => setEditDraft(e.target.value)} />
            ) : (
              <pre className="mob-file-code mono">{preview.content ?? ''}</pre>
            ))}
            {preview.kind === 'binary' && <div className="mob-empty-card">二进制文件 ({preview.mimeType})，不支持文本预览。</div>}
            {preview.truncated && <div className="banner-info">文件较大，已截断预览前段内容。</div>}
          </div>
        )}
      </div>
  )

  if (props.inline) return <div className="mob-inline-pane">{body}</div>

  return (
    <div className="mob-overlay" role="dialog" aria-modal="true" aria-label="工作区文件">
      <header className="mob-head">
        <div className="mob-head-left">
          <button type="button" className="btn btn-ghost mob-head-icon-btn" aria-label="返回会话" onClick={props.onClose}>
            <ArrowLeft size={18} />
          </button>
          <div className="mob-head-stack">
            <strong className="mob-head-title">工作区文件</strong>
            <span className="mob-head-sub mono">{props.workspaceId}</span>
          </div>
        </div>
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => { setPreview(null); setQuery(''); setCurDir('') }}>
          <Home size={14} /> 根目录
        </button>
      </header>
      {body}
    </div>
  )
}
