/** 复用型 Git Diff 视图（Unified / Split 双模式 + 文件列表 + 单文件回滚 + 行内批量批注返工），供直连工位与后台任务共用。 */
import { Check, ChevronDown, ChevronUp, Columns2, MessageSquarePlus, RotateCcw, Rows3, WrapText } from 'lucide-react'
import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { highlightCodeLine } from '../../lib/code-highlight'
import { buildSplitRows, parseUnifiedPatch, type DiffLine } from '../../lib/diff-parser'
import type { DiffLineComment, StructuredDiff } from '../../types'
import { ExistingComments, InlineCommentBox, StagedBasket, sameAnchor, type DiffAnchor, type StagedComment } from './DiffCommentDrawer'

export type BatchCommentInput = { readonly path: string; readonly line: number; readonly side?: 'old' | 'new'; readonly comment: string }

const rowClass = (t: DiffLine['type']) => (t === 'add' ? 'diff-row-add' : t === 'del' ? 'diff-row-del' : t === 'hunk' ? 'diff-row-hunk' : '')
const lineAnchor = (path: string, ln: DiffLine | undefined): DiffAnchor | null => {
  if (!ln || ln.type === 'hunk') return null
  if (ln.type === 'del') return ln.oldLine === null ? null : { path, line: ln.oldLine, side: 'old' }
  return ln.newLine === null ? null : { path, line: ln.newLine, side: 'new' }
}
const readWrapPref = () => {
  try { return localStorage.getItem('dsh.diff.wrap') === '1' } catch { return false }
}
function renderHighlighted(text: string, filePath?: string): ReactNode {
  if (!text) return null
  return highlightCodeLine(text, filePath).map((tok, i) =>
    tok.cls ? <span key={i} className={tok.cls}>{tok.text}</span> : tok.text,
  )
}

export function DiffTableView(props: {
  readonly diff: StructuredDiff | null
  readonly loading: boolean
  readonly viewMode: 'unified' | 'split'
  readonly onViewModeChange: (m: 'unified' | 'split') => void
  readonly selectedPath: string
  readonly onSelectPath: (path: string) => void
  readonly branch?: string
  readonly canRevertFile?: boolean
  readonly armedRevertPath?: string
  readonly onRevertFile?: (path: string) => void
  readonly canComment?: boolean
  readonly comments?: readonly DiffLineComment[]
  readonly onSubmitBatchComments?: (items: BatchCommentInput[]) => Promise<void>
  readonly onToggleResolveComment?: (id: string, resolved: boolean) => void
  readonly emptyText?: string
}) {
  const [open, setOpen] = useState<DiffAnchor | null>(null)
  const [staged, setStaged] = useState<StagedComment[]>([])
  const [submitting, setSubmitting] = useState(false)
  const [wrap, setWrap] = useState(readWrapPref)
  const [hunkIdx, setHunkIdx] = useState(0)
  const [viewedKeys, setViewedKeys] = useState<Record<string, boolean>>({})
  const tableRef = useRef<HTMLTableElement>(null)

  const fileKey = (f: { readonly path: string; readonly additions: number; readonly deletions: number }) =>
    `${f.path}:${f.additions}:${f.deletions}`
  const files = props.diff?.files ?? []
  const viewedCount = files.filter(f => Boolean(viewedKeys[fileKey(f)])).length
  const toggleViewed = (f: { readonly path: string; readonly additions: number; readonly deletions: number }) => {
    const k = fileKey(f)
    setViewedKeys(prev => ({ ...prev, [k]: !prev[k] }))
  }

  const activeFile = useMemo(
    () => props.diff?.files.find(f => f.path === props.selectedPath) ?? props.diff?.files[0],
    [props.diff, props.selectedPath],
  )
  const parsedLines = useMemo(() => parseUnifiedPatch(activeFile?.patch ?? ''), [activeFile])
  const splitRows = useMemo(() => (props.viewMode === 'split' ? buildSplitRows(parsedLines) : []), [props.viewMode, parsedLines])
  const unifiedHunkIdx = useMemo(() => {
    let c = 0
    return parsedLines.map(l => (l.type === 'hunk' ? c++ : -1))
  }, [parsedLines])
  const splitHunkIdx = useMemo(() => {
    let c = 0
    return splitRows.map(r => (r.type === 'hunk' ? c++ : -1))
  }, [splitRows])
  const hunkCount = useMemo(() => parsedLines.filter(l => l.type === 'hunk').length, [parsedLines])
  const path = activeFile?.path ?? ''
  const commentable = Boolean(props.canComment && props.onSubmitBatchComments)

  useEffect(() => { setHunkIdx(0) }, [path])

  const toggleWrap = () => {
    setWrap(prev => {
      const next = !prev
      try { localStorage.setItem('dsh.diff.wrap', next ? '1' : '0') } catch { /* ignore */ }
      return next
    })
  }

  const jumpHunk = useCallback((dir: 1 | -1) => {
    if (hunkCount === 0) return
    const next = (hunkIdx + dir + hunkCount) % hunkCount
    setHunkIdx(next)
    const row = tableRef.current?.querySelectorAll('tr.diff-row-hunk')[next]
    row?.scrollIntoView({ block: 'center', behavior: 'smooth' })
  }, [hunkCount, hunkIdx])

  useEffect(() => {
    if (hunkCount === 0) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'F7') return
      e.preventDefault()
      jumpHunk(e.shiftKey ? -1 : 1)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [hunkCount, jumpHunk])

  const begin = (a: DiffAnchor | null) => {
    if (!commentable || !a || window.getSelection()?.toString()) return
    setOpen(a)
  }
  const stage = (text: string, a: DiffAnchor): StagedComment[] => {
    const next = text.trim() ? [...staged, { ...a, key: `${Date.now()}-${staged.length}`, comment: text.trim() }] : staged
    setStaged(next)
    return next
  }
  const submit = async (items: StagedComment[]) => {
    if (!props.onSubmitBatchComments || items.length === 0) return
    setSubmitting(true)
    try {
      await props.onSubmitBatchComments(items.map(({ path: p, line, side, comment }) => ({ path: p, line, side, comment })))
      setStaged([]); setOpen(null)
    } catch { /* 错误已由上层 toast，保留暂存篮便于重试 */ }
    finally { setSubmitting(false) }
  }

  const extras = (a: DiffAnchor | null, span: number) => {
    if (!a) return null
    const existing = (props.comments ?? []).filter(c => c.path === a.path && c.line === a.line && (c.side ?? 'new') === a.side)
    const composing = sameAnchor(open, a)
    if (existing.length === 0 && !composing) return null
    return (
      <tr className="diff-comment-row">
        <td colSpan={span}>
          {existing.length > 0 && <ExistingComments items={existing} onToggle={props.onToggleResolveComment} />}
          {composing && (
            <InlineCommentBox
              anchor={a}
              submitting={submitting}
              onStage={text => { stage(text, a); setOpen(null) }}
              onSubmitAll={text => void submit(stage(text, a))}
              onCancel={() => setOpen(null)}
            />
          )}
        </td>
      </tr>
    )
  }

  const codeCell = (a: DiffAnchor | null, cls: string, children: ReactNode) => (
    <td className={`${cls}${commentable && a ? ' diff-code is-commentable' : ''}`} onClick={() => begin(a)}>
      {children}
      {commentable && a && (
        <button type="button" className="diff-cmt-btn" title="批注此行" aria-label="批注此行" onClick={e => { e.stopPropagation(); setOpen(a) }}>
          <MessageSquarePlus size={11} />
        </button>
      )}
    </td>
  )

  return (
    <>
      <div className="diff-toolbar">
        <div className="topbar-group">
          <span className="pill pill-sage mono">+{props.diff?.totalAdditions ?? 0}</span>
          <span className="pill pill-rust mono">-{props.diff?.totalDeletions ?? 0}</span>
          {props.branch && <span className="pill mono">{props.branch}</span>}
          {files.length > 0 && (
            <span className={`pill tabular${viewedCount === files.length ? ' pill-sage' : ' pill-slate'}`} data-testid="diff-viewed-progress">
              已阅 {viewedCount}/{files.length}
            </span>
          )}
        </div>
        <div className="topbar-group">
          {hunkCount > 0 && (
            <>
              <button type="button" className="btn btn-ghost btn-xs" onClick={() => jumpHunk(-1)} title="上一个 Hunk (Shift+F7)" aria-label="上一个 Hunk">
                <ChevronUp size={13} />
              </button>
              <span className="pill mono">{hunkIdx + 1}/{hunkCount}</span>
              <button type="button" className="btn btn-ghost btn-xs" onClick={() => jumpHunk(1)} title="下一个 Hunk (F7)" aria-label="下一个 Hunk">
                <ChevronDown size={13} />
              </button>
            </>
          )}
          <button type="button" className={`btn btn-ghost btn-xs${wrap ? ' is-active' : ''}`} onClick={toggleWrap} title="自动换行" aria-label="自动换行">
            <WrapText size={13} />
          </button>
          <button type="button" className={`btn btn-ghost btn-xs${props.viewMode === 'unified' ? ' is-active' : ''}`} onClick={() => props.onViewModeChange('unified')} title="Unified 视图">
            <Rows3 size={13} />
          </button>
          <button type="button" className={`btn btn-ghost btn-xs${props.viewMode === 'split' ? ' is-active' : ''}`} onClick={() => props.onViewModeChange('split')} title="Split 视图">
            <Columns2 size={13} />
          </button>
        </div>
      </div>

      {props.diff && props.diff.files.length > 0 ? (
        <>
          <div className="diff-file-list">
            {files.map(f => {
              const pending = staged.filter(s => s.path === f.path).length
              const viewed = Boolean(viewedKeys[fileKey(f)])
              return (
                <div key={f.path} className={`diff-file-row${activeFile?.path === f.path ? ' is-active' : ''}${viewed ? ' is-viewed' : ''}`}>
                  <button type="button" className="diff-file-btn mono" onClick={() => props.onSelectPath(f.path)}>
                    <span className="nav-row-title-text">{f.status} {f.path}</span>
                    <span>{pending > 0 ? `批注 ${pending} · ` : ''}+{f.additions}/-{f.deletions}</span>
                  </button>
                  <button
                    type="button"
                    className={`diff-viewed-btn${viewed ? ' is-viewed' : ''}`}
                    data-testid={`diff-file-viewed-${f.path}`}
                    aria-pressed={viewed}
                    title={viewed ? '取消已阅标记' : '标为已阅'}
                    onClick={() => toggleViewed(f)}
                  >
                    <Check size={11} />
                  </button>
                </div>
              )
            })}
          </div>

          {commentable && (
            <StagedBasket
              items={staged}
              submitting={submitting}
              onRemove={key => setStaged(prev => prev.filter(s => s.key !== key))}
              onClear={() => setStaged([])}
              onSubmit={() => void submit(staged)}
            />
          )}

          {activeFile && (
            <div className="diff-table-wrap">
              {props.canRevertFile && props.onRevertFile && (
                <div className="dock-head">
                  <span className="mono nav-row-title-text">{activeFile.path}</span>
                  <button type="button" className={`btn btn-xs ${props.armedRevertPath === activeFile.path ? 'btn-danger' : 'btn-ghost'}`} onClick={() => props.onRevertFile?.(activeFile.path)}>
                    <RotateCcw size={12} /> {props.armedRevertPath === activeFile.path ? '确认回滚?' : '回滚单文件'}
                  </button>
                </div>
              )}
              <table ref={tableRef} className={`diff-table${wrap ? ' is-wrap' : ''}`}>
                <tbody>
                  {props.viewMode === 'unified'
                    ? parsedLines.map((ln, idx) => {
                        const a = lineAnchor(path, ln)
                        const hOrd = unifiedHunkIdx[idx] ?? -1
                        const focused = hOrd >= 0 && hOrd === hunkIdx
                        const lnCls = `diff-ln${commentable && a ? ' is-clickable' : ''}`
                        return (
                          <Fragment key={idx}>
                            <tr className={`${rowClass(ln.type)}${focused ? ' is-focused' : ''}`}>
                              <td className={lnCls} onClick={() => begin(a)}>{ln.oldLine ?? ''}</td>
                              <td className={lnCls} onClick={() => begin(a)}>{ln.newLine ?? ''}</td>
                              {codeCell(a, '', ln.type === 'hunk' ? ln.text : <>{ln.type === 'add' ? '+' : ln.type === 'del' ? '-' : ' '}{renderHighlighted(ln.text, path)}</>)}
                            </tr>
                            {extras(a, 3)}
                          </Fragment>
                        )
                      })
                    : splitRows.map((row, idx) => {
                        const hOrd = splitHunkIdx[idx] ?? -1
                        if (row.type === 'hunk') return <tr key={idx} className={`diff-row-hunk${hOrd === hunkIdx ? ' is-focused' : ''}`}><td colSpan={4}>{row.hunkHeader}</td></tr>
                        const rightA = lineAnchor(path, row.right)
                        const leftA = row.left?.type === 'del' ? lineAnchor(path, row.left) : null
                        const leftClickA = leftA ?? (row.left?.type === 'context' ? rightA : null)
                        return (
                          <Fragment key={idx}>
                            <tr>
                              <td className={`diff-ln${row.left?.type === 'del' ? ' diff-row-del' : ''}${commentable && leftClickA ? ' is-clickable' : ''}`} onClick={() => begin(leftClickA)}>{row.left?.oldLine ?? ''}</td>
                              {codeCell(leftClickA, row.left?.type === 'del' ? 'diff-row-del' : '', renderHighlighted(row.left?.text ?? '', path))}
                              <td className={`diff-ln${row.right?.type === 'add' ? ' diff-row-add' : ''}${commentable && rightA ? ' is-clickable' : ''}`} onClick={() => begin(rightA)}>{row.right?.newLine ?? ''}</td>
                              {codeCell(rightA, row.right?.type === 'add' ? 'diff-row-add' : '', renderHighlighted(row.right?.text ?? '', path))}
                            </tr>
                            {extras(leftA, 4)}
                            {extras(rightA, 4)}
                          </Fragment>
                        )
                      })}
                </tbody>
              </table>
            </div>
          )}
        </>
      ) : (
        <div className="muted">{props.loading ? '正在采集 Git Diff…' : (props.emptyText ?? '当前暂无代码改动记录。')}</div>
      )}
    </>
  )
}
