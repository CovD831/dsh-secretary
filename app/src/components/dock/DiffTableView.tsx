/** 复用型 Git Diff 视图（Unified / Split 双模式 + 文件列表 + 单文件回滚 + 行内批量批注返工），供直连工位与后台任务共用。 */
import { Columns2, MessageSquarePlus, RotateCcw, Rows3 } from 'lucide-react'
import { Fragment, useMemo, useState, type ReactNode } from 'react'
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

  const activeFile = useMemo(
    () => props.diff?.files.find(f => f.path === props.selectedPath) ?? props.diff?.files[0],
    [props.diff, props.selectedPath],
  )
  const parsedLines = useMemo(() => parseUnifiedPatch(activeFile?.patch ?? ''), [activeFile])
  const splitRows = useMemo(() => (props.viewMode === 'split' ? buildSplitRows(parsedLines) : []), [props.viewMode, parsedLines])
  const path = activeFile?.path ?? ''
  const commentable = Boolean(props.canComment && props.onSubmitBatchComments)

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
        </div>
        <div className="topbar-group">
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
            {props.diff.files.map(f => {
              const pending = staged.filter(s => s.path === f.path).length
              return (
                <button key={f.path} type="button" className={`diff-file-btn mono${activeFile?.path === f.path ? ' is-active' : ''}`} onClick={() => props.onSelectPath(f.path)}>
                  <span className="nav-row-title-text">{f.status} {f.path}</span>
                  <span>{pending > 0 ? `批注 ${pending} · ` : ''}+{f.additions}/-{f.deletions}</span>
                </button>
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
              <table className="diff-table">
                <tbody>
                  {props.viewMode === 'unified'
                    ? parsedLines.map((ln, idx) => {
                        const a = lineAnchor(path, ln)
                        return (
                          <Fragment key={idx}>
                            <tr className={rowClass(ln.type)}>
                              <td className="diff-ln">{ln.oldLine ?? ''}</td>
                              <td className="diff-ln">{ln.newLine ?? ''}</td>
                              {codeCell(a, '', <>{ln.type === 'add' ? '+' : ln.type === 'del' ? '-' : ' '}{ln.text}</>)}
                            </tr>
                            {extras(a, 3)}
                          </Fragment>
                        )
                      })
                    : splitRows.map((row, idx) => {
                        if (row.type === 'hunk') return <tr key={idx} className="diff-row-hunk"><td colSpan={4}>{row.hunkHeader}</td></tr>
                        const rightA = lineAnchor(path, row.right)
                        const leftA = row.left?.type === 'del' ? lineAnchor(path, row.left) : null
                        return (
                          <Fragment key={idx}>
                            <tr>
                              <td className={`diff-ln${row.left?.type === 'del' ? ' diff-row-del' : ''}`}>{row.left?.oldLine ?? ''}</td>
                              {codeCell(leftA ?? (row.left?.type === 'context' ? rightA : null), row.left?.type === 'del' ? 'diff-row-del' : '', row.left?.text ?? '')}
                              <td className={`diff-ln${row.right?.type === 'add' ? ' diff-row-add' : ''}`}>{row.right?.newLine ?? ''}</td>
                              {codeCell(rightA, row.right?.type === 'add' ? 'diff-row-add' : '', row.right?.text ?? '')}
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
