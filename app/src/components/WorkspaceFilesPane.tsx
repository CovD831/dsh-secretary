/** 桌面端两栏工作区文件浏览器：左侧模糊搜索与可点击面包屑目录树，右侧文本/媒体预览、就地编辑与 @ 引用回填。 */
import { AtSign, Check, Copy, Edit3, FileCode2, Folder, Home, RefreshCw, Save, Search, X } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { api } from '../lib/api'
import type { WorkspaceFileReadResult, WorkspaceTreeEntry } from '../types'

interface WorkspaceFilesPaneProps {
  readonly workspaceId: string
  readonly threadId?: string
  readonly onInsertFileRef: (path: string) => void
  readonly onToast: (msg: string) => void
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

export function WorkspaceFilesPane(props: WorkspaceFilesPaneProps) {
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

  useEffect(() => {
    setCurDir('')
    setQuery('')
    setSearchResults([])
    setPreview(null)
    setBlobUrl('')
    setEditing(false)
    setEditDraft('')
  }, [props.workspaceId, props.threadId])

  const loadTree = useCallback(async (dir: string) => {
    setLoading(true)
    try {
      const res = await api.getWorkspaceTree(props.workspaceId, dir, props.threadId)
      setEntries(res.entries)
    } catch (e) {
      props.onToast(e instanceof Error ? e.message : String(e))
    } finally {
      setLoading(false)
    }
  }, [props.workspaceId, props.threadId, props.onToast])

  useEffect(() => {
    if (!query.trim()) {
      setSearchResults([])
      void loadTree(curDir)
      return
    }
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
    return () => {
      active = false
      if (createdUrl) URL.revokeObjectURL(createdUrl)
    }
  }, [preview, props.workspaceId, props.threadId, props.onToast])

  const openFile = async (path: string) => {
    setLoading(true)
    setEditing(false)
    try {
      const file = await api.readWorkspaceFile(props.workspaceId, path, props.threadId)
      setPreview(file)
      setEditDraft(file.content ?? '')
    } catch (e) {
      props.onToast(e instanceof Error ? e.message : String(e))
    } finally {
      setLoading(false)
    }
  }

  const handleSave = async () => {
    if (!preview || preview.truncated || saving) return
    setSaving(true)
    try {
      await api.writeWorkspaceFile(props.workspaceId, { path: preview.path, content: editDraft, threadId: props.threadId })
      setPreview({ ...preview, content: editDraft, size: editDraft.length })
      setEditing(false)
      props.onToast(`已保存 ${preview.name}`)
    } catch (e) {
      props.onToast(e instanceof Error ? e.message : String(e))
    } finally {
      setSaving(false)
    }
  }

  const handleCopy = async () => {
    if (!preview?.content) return
    try {
      await navigator.clipboard.writeText(preview.content)
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch {
      props.onToast('复制失败')
    }
  }

  const segments = curDir ? curDir.split('/').filter(Boolean) : []

  return (
    <div className="ws-files-pane">
      <aside className="ws-files-tree" aria-label="工作区文件树">
        <div className="ws-files-search">
          <Search size={13} className="muted" />
          <input
            className="ws-files-search-input"
            value={query}
            onChange={e => setQuery(e.target.value)}
            placeholder="模糊搜索工作区文件…"
          />
          {query && (
            <button type="button" className="btn btn-ghost btn-xs" aria-label="清空搜索" onClick={() => setQuery('')}>
              <X size={12} />
            </button>
          )}
        </div>

        {!query.trim() && (
          <div className="ws-files-crumbs">
            <div className="ws-files-crumb-trail">
              <button type="button" className="ws-crumb-btn" onClick={() => setCurDir('')} title="返回根目录">
                <Home size={12} />
              </button>
              {segments.map((seg, i) => {
                const target = segments.slice(0, i + 1).join('/')
                return (
                  <span key={target} className="ws-crumb-wrap">
                    <span className="muted">/</span>
                    <button type="button" className="ws-crumb-btn mono" onClick={() => setCurDir(target)}>{seg}</button>
                  </span>
                )
              })}
            </div>
            <button type="button" className="btn btn-ghost btn-xs" onClick={() => void loadTree(curDir)} title="刷新目录">
              <RefreshCw size={12} />
            </button>
          </div>
        )}

        <div className="ws-files-list">
          {loading && entries.length === 0 && searchResults.length === 0 && (
            <div className="ws-files-hint muted">加载中…</div>
          )}
          {!loading && entries.length === 0 && searchResults.length === 0 && (
            <div className="ws-files-hint muted">{query.trim() ? '未找到匹配文件' : '当前目录为空'}</div>
          )}
          {query.trim() ? searchResults.map(path => (
            <button
              key={path}
              type="button"
              className={`ws-file-row${preview?.path === path ? ' is-active' : ''}`}
              onClick={() => void openFile(path)}
              title={path}
            >
              <FileCode2 size={14} className="muted" />
              <span className="ws-file-name mono">{path}</span>
            </button>
          )) : entries.map(entry => (
            <button
              key={entry.path}
              type="button"
              className={`ws-file-row${preview?.path === entry.path ? ' is-active' : ''}`}
              onClick={() => { if (entry.kind === 'dir') setCurDir(entry.path); else void openFile(entry.path) }}
              title={entry.path}
            >
              {entry.kind === 'dir' ? <Folder size={14} className="ws-dir-ico" /> : <FileCode2 size={14} className="muted" />}
              <span className="ws-file-name mono">{entry.name}</span>
              {entry.kind === 'file' && <span className="ws-file-size mono muted tabular">{formatSize(entry.size)}</span>}
            </button>
          ))}
        </div>
      </aside>

      <section className="ws-files-viewer" aria-label="文件内容预览">
        {!preview ? (
          <div className="ws-files-empty muted">从左侧选择文件以预览、编辑或 @ 引用到对话</div>
        ) : (
          <>
            <div className="ws-files-head">
              <div className="ws-files-path-wrap">
                <span className="ws-files-path mono" title={preview.path}>{preview.path}</span>
                <span className="muted mono tabular">{formatSize(preview.size)}</span>
              </div>
              <div className="topbar-group">
                <button
                  type="button"
                  className="btn btn-primary btn-xs"
                  onClick={() => props.onInsertFileRef(preview.path)}
                >
                  <AtSign size={12} /> @ 引用到对话
                </button>
                {preview.kind === 'text' && (
                  <>
                    <button type="button" className="btn btn-ghost btn-xs" onClick={() => void handleCopy()}>
                      {copied ? <Check size={12} /> : <Copy size={12} />} {copied ? '已复制' : '复制'}
                    </button>
                    {!preview.truncated && (!editing ? (
                      <button
                        type="button"
                        className="btn btn-ghost btn-xs"
                        onClick={() => { setEditDraft(preview.content ?? ''); setEditing(true) }}
                      >
                        <Edit3 size={12} /> 编辑
                      </button>
                    ) : (
                      <>
                        <button type="button" className="btn btn-primary btn-xs" disabled={saving} onClick={() => void handleSave()}>
                          <Save size={12} /> {saving ? '保存中…' : '保存'}
                        </button>
                        <button type="button" className="btn btn-ghost btn-xs" onClick={() => setEditing(false)}>取消</button>
                      </>
                    ))}
                  </>
                )}
              </div>
            </div>

            <div className="ws-files-body">
              {preview.truncated && <div className="banner-info">文件较大，已截断预览前段内容（只读）。</div>}
              {preview.kind === 'image' && blobUrl && <img className="ws-media-img" src={blobUrl} alt={preview.name} />}
              {preview.kind === 'video' && blobUrl && <video className="ws-media-video" src={blobUrl} controls />}
              {preview.kind === 'audio' && blobUrl && <audio className="ws-media-audio" src={blobUrl} controls />}
              {preview.kind === 'text' && (editing ? (
                <textarea className="ws-file-editor mono" value={editDraft} onChange={e => setEditDraft(e.target.value)} />
              ) : (
                <pre className="ws-file-code mono">{preview.content ?? ''}</pre>
              ))}
              {preview.kind === 'binary' && (
                <div className="ws-files-empty muted">二进制文件 ({preview.mimeType})，不支持文本预览。</div>
              )}
            </div>
          </>
        )}
      </section>
    </div>
  )
}
