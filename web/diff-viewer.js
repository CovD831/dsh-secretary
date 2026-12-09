/** Orca 级 Diff 审查器：240px 可折叠文件树、Unified/Split 词级高亮、批量行级批注与合并预检条。 */
import { buildSplitRows, diffWords, parseUnifiedDiff } from './diff-parser.js'
import { createConfirmButton, el, keyedPatch } from './dom.js'
import { loadPref, savePref } from './store.js'
import { highlightCode } from './vendor/hljs.js'

const viewerCache = new Map()
const ENT_MAP = { '&lt;': '<', '&gt;': '>', '&amp;': '&', '&quot;': '"' }

function getDrafts(taskId, state) {
  const fromState = state?.commentDraftsByTask?.[taskId]
  if (Array.isArray(fromState)) return fromState
  const saved = loadPref('commentDraftsByTask')?.[taskId]
  return Array.isArray(saved) ? saved : []
}
function saveDrafts(taskId, drafts, state) {
  if (state) { state.commentDraftsByTask = state.commentDraftsByTask && typeof state.commentDraftsByTask === 'object' ? state.commentDraftsByTask : {}; state.commentDraftsByTask[taskId] = drafts }
  savePref('commentDraftsByTask', { ...(loadPref('commentDraftsByTask') || {}), [taskId]: drafts })
}

function appendHighlighted(parent, html) {
  const stack = [parent]
  let cur = 0
  const dec = (s) => s.replace(/&(?:lt|gt|amp|quot|#39|#x27);/g, m => ENT_MAP[m] || '\'')
  for (const m of html.matchAll(/(<span\b[^>]*>|<\/span>)/gi)) {
    const idx = m.index ?? 0
    if (idx > cur) stack[stack.length - 1].append(document.createTextNode(dec(html.slice(cur, idx))))
    if (/^<\/span>$/i.test(m[0])) { if (stack.length > 1) stack.pop() }
    else {
      const sp = el('span', { className: /\bclass\s*=\s*"([^"]*)"/i.exec(m[0])?.[1] || '' })
      stack[stack.length - 1].append(sp); stack.push(sp)
    }
    cur = idx + m[0].length
  }
  if (cur < html.length) stack[stack.length - 1].append(document.createTextNode(dec(html.slice(cur))))
}

function renderCodeLine(text, filePath, wordParts, kind) {
  const code = el('span', { className: 'diff-code-text' })
  if (!wordParts) { appendHighlighted(code, highlightCode(text, filePath)); return code }
  for (const p of wordParts) {
    if (p.changed) code.append(el('span', { className: kind === 'del' ? 'diff-word-del' : 'diff-word-add' }, p.text))
    else appendHighlighted(code, highlightCode(p.text, filePath))
  }
  return code
}

function pairUnifiedWordDiff(lines) {
  const map = new Map()
  for (let i = 0; i < lines.length; ) {
    if (lines[i].type !== 'del') { i++; continue }
    const d0 = i; while (i < lines.length && lines[i].type === 'del') i++
    const a0 = i; while (i < lines.length && lines[i].type === 'add') i++
    for (let k = 0; k < Math.min(a0 - d0, i - a0); k++) {
      const d = diffWords(lines[d0 + k].text, lines[a0 + k].text)
      map.set(d0 + k, d.oldParts); map.set(a0 + k, d.newParts)
    }
  }
  return map
}

const getFallbackDiff = (task) => ({
  forkPoint: null, baseBranch: null, totalAdditions: 0, totalDeletions: 0,
  files: (task.delivery?.patches || []).map(p => ({ path: p.path || 'patch', status: 'M', additions: 0, deletions: 0, patch: p.patch || '', truncated: false })),
})

function getUi(task) {
  let ui = viewerCache.get(task.id)
  if (!ui) {
    ui = { loadedKey: '', loading: false, diff: null, mergeCheck: null, error: '', banner: null, activePath: '', treeCollapsed: false, viewMode: loadPref('diffViewMode') === 'split' ? 'split' : 'unified', activeRow: null, draftInput: '', selectedCp: task.checkpoints?.[0]?.ref || '', pushForPr: false, prUrl: '' }
    viewerCache.set(task.id, ui)
  }
  return ui
}

async function ensureDiffLoaded(task, api, rerender, isCurrent, force = false) {
  const ui = getUi(task), key = `${task.reworkCount ?? 0}:${task.worktreeMergedAt ?? ''}:${task.worktreeCleanedAt ?? ''}:${task.status}`
  if (!force && (ui.loading || ui.loadedKey === key)) { if (ui.loading && ui.loadingKey !== key) ui.pendingTask = task; return }
  ui.loading = true; ui.loadingKey = key; ui.pendingTask = null; ui.error = ''
  const activeWt = task.editMode === 'worktree' && Boolean(task.branch) && !task.worktreeMergedAt && !task.worktreeCleanedAt
  try {
    const [diffRes, mcRes] = await Promise.all([
      typeof api?.taskDiff === 'function' ? api.taskDiff(task.id) : Promise.resolve(getFallbackDiff(task)),
      activeWt && typeof api?.mergeCheckTask === 'function' ? api.mergeCheckTask(task.id).catch(e => ({ ok: false, canMerge: false, blockers: [e.message], conflicts: [] })) : Promise.resolve(null),
    ])
    ui.diff = diffRes || getFallbackDiff(task); ui.mergeCheck = mcRes; ui.loadedKey = key
    if (!ui.activePath || !ui.diff.files?.some(f => f.path === ui.activePath)) ui.activePath = ui.diff.files?.[0]?.path || ''
  } catch (err) { ui.error = err?.message || '读取 Diff 失败'; ui.diff = ui.diff || getFallbackDiff(task) }
  finally { ui.loading = false; const next = ui.pendingTask; ui.pendingTask = null; if (next) void ensureDiffLoaded(next, api, rerender, isCurrent); else if (isCurrent()) rerender() }
}

export function jumpDiffHunk(container, direction = 1) {
  const hunks = container?.querySelectorAll ? [...container.querySelectorAll('[data-diff-hunk]')] : []
  if (hunks.length === 0) return -1
  const cur = Number(container.dataset?.hunkCursor ?? -1)
  const next = cur < 0 ? (direction < 0 ? hunks.length - 1 : 0) : (cur + (direction < 0 ? -1 : 1) + hunks.length) % hunks.length
  hunks.forEach((n, idx) => n.classList?.toggle?.('is-active-hunk', idx === next))
  if (container.dataset) container.dataset.hunkCursor = String(next)
  hunks[next].scrollIntoView?.({ block: 'center', behavior: 'smooth' })
  return next
}

function buildPreflightBar(task, ui, api, onTaskUpdated, rerender) {
  if (task.editMode !== 'worktree' || !task.branch) return null
  const mc = ui.mergeCheck, isMerged = Boolean(task.worktreeMergedAt), isCleaned = Boolean(task.worktreeCleanedAt)
  const run = async (fn, okText, btn) => {
    if (ui.actionInFlight || btn?.disabled) return
    ui.actionInFlight = true; if (btn) btn.disabled = true; ui.banner = null
    let res, nextTask
    try {
      try { res = await fn(); nextTask = res?.task || (res?.id === task.id ? res : undefined); await onTaskUpdated?.(res?.task || res) }
      finally { ui.actionInFlight = false; if (btn) btn.disabled = false }
      if (res?.prUrl) ui.prUrl = res.prUrl
      ui.banner = { kind: 'ok', text: typeof okText === 'function' ? okText(res) : okText }
      await ensureDiffLoaded(nextTask || task, api, () => rerender(nextTask), () => true, true)
    } catch (err) { ui.banner = { kind: 'error', text: err?.message || String(err) }; rerender() }
  }
  const branchMeta = el('div', { className: 'meta-line mono' },
    el('span', { className: 'harness-tag' }, task.branch),
    mc?.baseBranch ? el('span', null, `→ ${mc.baseBranch}`) : null,
    mc ? el('span', null, `ahead ${mc.ahead ?? 0} · behind ${mc.behind ?? 0}`) : null,
    mc?.mainDirty ? el('span', { className: 'status-text status-warn' }, '主仓有未提交改动') : null,
    isMerged ? el('span', { className: 'status-text status-ok' }, '已合并') : (isCleaned ? el('span', { className: 'status-muted' }, 'Worktree 已清理') : null),
  )
  const actions = el('div', { className: 'card-actions' })
  if (!isMerged && !isCleaned) {
    const mergeFn = api?.mergeTask ?? api?.mergeTaskWorktree, cleanFn = api?.cleanupTask ?? api?.cleanupTaskWorktree, cps = task.checkpoints || []
    actions.append(el('button', { className: 'btn btn-primary btn-sm', type: 'button', dataset: { diffAction: 'merge' }, disabled: !mergeFn || (mc && mc.canMerge === false), onClick: e => void run(() => mergeFn(task.id), '已合并回主分支', e.currentTarget) }, '一键合并'))
    if ((mc?.conflicts?.length > 0 || (mc?.behind ?? 0) > 0) && typeof api?.rebaseResolveTask === 'function') {
      actions.append(el('button', { className: 'btn btn-brass btn-sm', type: 'button', dataset: { diffAction: 'rebase' }, onClick: e => void run(() => api.rebaseResolveTask(task.id), '已派原 Worker 变基解冲突', e.currentTarget) }, '派原 Worker 变基解冲突'))
    }
    const prUrl = String(task.prUrl || ui.prUrl || '').trim()
    if (prUrl) actions.append(/^https?:\/\//i.test(prUrl) ? el('a', { className: 'btn btn-sm', href: prUrl, target: '_blank', rel: 'noopener noreferrer' }, '查看 PR') : el('span', { className: 'mono muted', dataset: { prText: task.id } }, prUrl))
    else if (typeof api?.createTaskPr === 'function') {
      actions.append(
        el('label', { className: 'check-inline' }, el('input', { type: 'checkbox', checked: ui.pushForPr, onChange: e => { ui.pushForPr = Boolean(e.target.checked) } }), '先推送'),
        el('button', { className: 'btn btn-sm', type: 'button', dataset: { diffAction: 'create-pr' }, onClick: e => void run(() => api.createTaskPr(task.id, { push: ui.pushForPr }), r => `已创建 PR：${r?.prUrl || '完成'}`, e.currentTarget) }, '创建 PR'),
      )
    }
    if (cps.length > 0 && typeof api?.rollbackTaskCheckpoint === 'function') {
      if (!ui.selectedCp || !cps.some(c => c.ref === ui.selectedCp)) ui.selectedCp = cps[cps.length - 1].ref
      actions.append(
        el('select', { className: 'select select-sm mono', value: ui.selectedCp, onChange: e => { ui.selectedCp = e.target.value } }, ...cps.map(c => el('option', { value: c.ref, selected: c.ref === ui.selectedCp }, c.label || c.ref))),
        createConfirmButton({ label: '检查点回退', confirmLabel: '确认回退？', className: 'btn btn-sm', onConfirm: () => void run(() => api.rollbackTaskCheckpoint(task.id, ui.selectedCp), `已回退至 ${ui.selectedCp}`) }),
      )
    }
    if (cleanFn) actions.append(createConfirmButton({ label: '丢弃', confirmLabel: '确认丢弃？', className: 'btn btn-danger-ghost btn-sm', onConfirm: () => void run(() => (api.cleanupTask ? api.cleanupTask(task.id, { discardUnmerged: true }) : api.cleanupTaskWorktree(task.id, true)), '已丢弃并清理分支') }))
  }
  const warnText = mc?.conflicts?.length ? `冲突文件：${mc.conflicts.join(', ')}` : (mc?.blockers?.length && !isMerged && !isCleaned ? mc.blockers.join('；') : '')
  return el('section', { className: 'diff-preflight', dataset: { diffPreflight: task.id } },
    el('div', { className: 'row-between' }, branchMeta, actions),
    warnText ? el('div', { className: 'inline-banner banner-warn' }, warnText) : null,
    ui.banner ? el('div', { className: `inline-banner banner-${ui.banner.kind}` }, ui.banner.text) : null,
  )
}

function buildCommentNodes(task, filePath, lineNo, side, includeUnsided, drafts, state, api, onTaskUpdated, rerender) {
  const mkCard = (cls, dataset, headNode, btns, bodyText) => el('div', { className: cls, dataset },
    el('div', { className: 'row-between' }, headNode, btns.length ? el('div', { className: 'card-actions' }, ...btns) : null),
    el('div', { className: 'diff-comment-text' }, bodyText),
  )
  const matchSide = (cSide) => (cSide ? cSide === side : includeUnsided), out = []
  for (const c of task.comments || []) {
    if (c.path !== filePath || c.line !== lineNo || !matchSide(c.side)) continue
    const btns = []
    if (typeof api?.draftGuardFromComment === 'function') btns.push(el('button', {
      className: 'btn btn-ghost btn-xs', type: 'button', dataset: { depositComment: c.id },
      onClick: async (e) => {
        const b = e.currentTarget; if (b) b.disabled = true
        try {
          const res = await api.draftGuardFromComment(task.id, c.id), draft = res?.draft || res
          if (draft) window.dispatchEvent(new CustomEvent('prefill-guard', { detail: { draft, sourceLabel: `批注 ${c.path}:${c.line}` } }))
        } catch (err) { getUi(task).banner = { kind: 'error', text: err?.message || '起草规则失败' }; rerender() }
        finally { if (b) b.disabled = false }
      },
    }, '沉淀为规则'))
    if (typeof api?.resolveTaskComment === 'function') btns.push(el('button', { className: 'btn btn-ghost btn-xs', type: 'button', onClick: async () => { const u = await api.resolveTaskComment(task.id, c.id, !c.resolved); await onTaskUpdated?.(u); rerender(u) } }, c.resolved ? '标为未解决' : '标为已解决'))
    out.push(mkCard(`diff-comment-card${c.resolved ? ' is-resolved' : ''}`, { commentId: c.id }, el('span', { className: 'mono muted' }, `${c.path}:${c.line}${c.side ? ` (${c.side})` : ''}`), btns, c.comment))
  }
  drafts.forEach((d, idx) => {
    if (d.path === filePath && d.line === lineNo && matchSide(d.side)) {
      out.push(mkCard('diff-comment-card is-draft', { draftIndex: String(idx) }, el('span', { className: 'harness-tag is-claude' }, '草稿'), [el('button', { className: 'btn btn-ghost btn-xs', type: 'button', onClick: () => { saveDrafts(task.id, drafts.filter((_, i) => i !== idx), state); rerender() } }, '移除')], d.comment))
    }
  })
  return out
}

function buildInlineEditor(task, rowKey, lineInfo, ui, state, rerender) {
  if (ui.activeRow?.key !== rowKey) return null
  const submit = () => { if (!ui.draftInput.trim()) return; saveDrafts(task.id, [...getDrafts(task.id, state), { ...lineInfo, comment: ui.draftInput.trim() }], state); ui.activeRow = null; ui.draftInput = ''; rerender() }
  return el('div', { className: 'inline-note-box', dataset: { commentEditor: rowKey } },
    el('textarea', { className: 'textarea', placeholder: `对 ${lineInfo.path}:${lineInfo.line} (${lineInfo.side}) 添加修改建议…`, value: ui.draftInput, onInput: e => { ui.draftInput = e.target.value }, onKeydown: e => { if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') { e.preventDefault(); submit() } if (e.key === 'Escape') { e.stopPropagation(); ui.activeRow = null; rerender() } } }),
    el('div', { className: 'card-actions' }, el('button', { className: 'btn btn-primary btn-xs', type: 'button', dataset: { addDraftComment: '1' }, onClick: submit }, '加入批注草稿'), el('button', { className: 'btn btn-ghost btn-xs', type: 'button', onClick: () => { ui.activeRow = null; rerender() } }, '取消')),
  )
}

function renderDiffBody(file, task, ui, state, api, onTaskUpdated, rerender) {
  const hunks = parseUnifiedDiff(file.patch || '', file.path), drafts = getDrafts(task.id, state)
  const pane = el('div', { className: 'diff-code-body', dataset: { diffFile: file.path } })
  if (file.truncated) pane.append(el('div', { className: 'inline-banner banner-warn' }, '单文件 Diff 超过 64KB 已截断展示'))
  if (hunks.length === 0) { pane.append(el('pre', { className: 'diff-block' }, file.patch || '（无文本变更）')); return pane }
  const toggleLine = (key, line, side) => { if (!line) return; ui.activeRow = ui.activeRow?.key === key ? null : { key, path: file.path, line, side }; ui.draftInput = ''; rerender() }
  const attachMeta = (lineNo, side, key, includeUnsided = true) => {
    if (!lineNo) return
    pane.append(...buildCommentNodes(task, file.path, lineNo, side, includeUnsided, drafts, state, api, onTaskUpdated, rerender))
    const ed = buildInlineEditor(task, key, { path: file.path, line: lineNo, side }, ui, state, rerender)
    if (ed) pane.append(ed)
  }

  hunks.forEach((hunk, hIdx) => {
    pane.append(el('div', { className: 'diff-hunk-head mono', dataset: { diffHunk: String(hIdx) } }, hunk.header))
    if (ui.viewMode === 'split') {
      for (const { left: l, right: r } of buildSplitRows([hunk])) {
        const wp = l && r && l.type === 'del' && r.type === 'add' ? diffWords(l.text, r.text) : null
        const lNo = l?.oldLine ?? null, rNo = r?.newLine ?? null
        const lKey = `s:${file.path}:old:${lNo ?? ''}`, rKey = `s:${file.path}:new:${rNo ?? ''}`
        pane.append(el('div', { className: 'diff-split-row' },
          el('button', { type: 'button', className: `diff-split-cell ${l ? (l.type === 'del' ? 'diff-del' : 'diff-ctx') : 'diff-cell-empty'}`, dataset: { splitSide: 'old', ...(lNo ? { diffLine: String(lNo) } : {}) }, disabled: !lNo, onClick: () => toggleLine(lKey, lNo, 'old') }, el('span', { className: 'diff-lineno mono' }, lNo ?? ''), l ? renderCodeLine(l.text, file.path, wp?.oldParts, 'del') : ''),
          el('button', { type: 'button', className: `diff-split-cell ${r ? (r.type === 'add' ? 'diff-add' : 'diff-ctx') : 'diff-cell-empty'}`, dataset: { splitSide: 'new', ...(rNo ? { diffLine: String(rNo) } : {}) }, disabled: !rNo, onClick: () => toggleLine(rKey, rNo, 'new') }, el('span', { className: 'diff-lineno mono' }, rNo ?? ''), r ? renderCodeLine(r.text, file.path, wp?.newParts, 'add') : ''),
        ))
        attachMeta(lNo, 'old', lKey, !rNo); attachMeta(rNo, 'new', rKey, true)
      }
      return
    }
    const wordMap = pairUnifiedWordDiff(hunk.lines)
    hunk.lines.forEach((line, idx) => {
      const side = line.type === 'del' ? 'old' : 'new', targetLine = line.type === 'del' ? line.oldLine : line.newLine
      const rowKey = `u:${file.path}:${hIdx}:${idx}:${side}:${targetLine}`
      pane.append(el('button', { type: 'button', className: `diff-line-btn ${line.type === 'add' ? 'diff-add' : (line.type === 'del' ? 'diff-del' : 'diff-ctx')}`, dataset: { diffLine: String(targetLine ?? '') }, onClick: () => toggleLine(rowKey, targetLine, side) },
        el('span', { className: 'diff-lineno mono' }, line.oldLine ?? ''), el('span', { className: 'diff-lineno mono' }, line.newLine ?? ''),
        el('span', { className: 'diff-sign mono' }, line.type === 'add' ? '+' : (line.type === 'del' ? '-' : ' ')),
        renderCodeLine(line.text, file.path, wordMap.get(idx), line.type),
      ))
      attachMeta(targetLine, side, rowKey)
    })
  })
  return pane
}

function updateTreeItem(item, file, task, ui, drafts, isActiveWt, api, onTaskUpdated, rerender) {
  const unresolved = (task.comments || []).filter(c => c.path === file.path && !c.resolved).length + drafts.filter(d => d.path === file.path).length
  item.className = `diff-tree-item${ui.activePath === file.path ? ' is-active' : ''}`
  const revertBtn = isActiveWt && typeof api?.revertTaskFile === 'function' ? createConfirmButton({
    label: '回滚', confirmLabel: '确认？', className: 'btn btn-ghost btn-xs',
    onConfirm: async () => {
      try { await api.revertTaskFile(task.id, file.path); ui.banner = { kind: 'ok', text: `已回滚 ${file.path}` }; await onTaskUpdated?.(); await ensureDiffLoaded(task, api, rerender, () => true, true) }
      catch (err) { ui.banner = { kind: 'error', text: err?.message || '回滚失败' }; rerender() }
    },
  }) : null
  item.replaceChildren(...[
    el('button', { type: 'button', className: 'diff-tree-btn', title: file.path, onClick: () => { ui.activePath = file.path; ui.activeRow = null; rerender() } },
      el('span', { className: `diff-badge diff-badge-${String(file.status || 'M').toLowerCase()}` }, file.status || 'M'),
      el('span', { className: 'diff-tree-path mono' }, file.path), el('span', { className: 'diff-tree-stat mono' }, `+${file.additions}/-${file.deletions}`),
      unresolved > 0 ? el('span', { className: 'diff-cmt-badge mono' }, String(unresolved)) : null,
    ),
    revertBtn,
  ].filter(Boolean))
}

export function renderDiffViewer(container, { task, state, api, onTaskUpdated } = {}) {
  if (!container || !task) return
  const prevScroll = container.querySelector?.('.diff-pane')?.scrollTop ?? 0
  container.dataset.diffTaskId = task.id
  const ui = getUi(task)
  const resolveTask = (next) => (next && next.id === task.id ? next : state?.tasks?.find?.(t => t.id === task.id)) || task
  const rerender = (next) => renderDiffViewer(container, { task: resolveTask(next), state, api, onTaskUpdated })
  void ensureDiffLoaded(task, api, () => rerender(), () => container.dataset?.diffTaskId === task.id && container.isConnected !== false)

  const files = ui.diff?.files || [], drafts = getDrafts(task.id, state)
  const isActiveWt = task.editMode === 'worktree' && Boolean(task.branch) && !task.worktreeMergedAt && !task.worktreeCleanedAt
  const activeFile = files.find(f => f.path === ui.activePath) || files[0] || null
  if (activeFile) ui.activePath = activeFile.path

  const toolbar = el('div', { className: 'diff-toolbar row-between' },
    el('div', { className: 'meta-line' },
      el('button', { className: 'btn btn-ghost btn-xs', type: 'button', onClick: () => { ui.treeCollapsed = !ui.treeCollapsed; rerender() } }, ui.treeCollapsed ? '展开文件树' : '收起文件树'),
      el('span', { className: 'mono' }, `${files.length} 个文件 · +${ui.diff?.totalAdditions ?? 0} / -${ui.diff?.totalDeletions ?? 0}`),
      ui.loading ? el('span', { className: 'muted' }, '加载中…') : null),
    el('div', { className: 'card-actions' },
      el('button', { className: 'btn btn-ghost btn-xs', type: 'button', onClick: () => jumpDiffHunk(container, -1) }, '↑ Hunk'),
      el('button', { className: 'btn btn-ghost btn-xs', type: 'button', onClick: () => jumpDiffHunk(container, 1) }, '↓ Hunk'),
      el('div', { className: 'segmented' }, ...['unified', 'split'].map(m => el('button', { className: `seg-btn${ui.viewMode === m ? ' active' : ''}`, type: 'button', dataset: { diffMode: m }, onClick: () => { ui.viewMode = m; savePref('diffViewMode', m); rerender() } }, m === 'unified' ? 'Unified' : 'Split'))),
    ),
  )

  const draftBar = drafts.length > 0 ? el('div', { className: 'diff-draft-bar row-between', dataset: { batchDraftBar: task.id } },
    el('span', { className: 'status-text status-warn' }, `已暂存 ${drafts.length} 条行级批注`),
    el('div', { className: 'card-actions' },
      el('button', { className: 'btn btn-ghost btn-xs', type: 'button', onClick: () => { saveDrafts(task.id, [], state); rerender() } }, '清空草稿'),
      el('button', { className: 'btn btn-primary btn-sm', type: 'button', dataset: { sendBatchComments: task.id }, disabled: typeof api?.batchCommentTask !== 'function' || Boolean(ui.batchSending), onClick: async (e) => {
        const btn = e.currentTarget; if (ui.batchSending || btn?.disabled) return
        ui.batchSending = true; if (btn) btn.disabled = true
        try { const u = await api.batchCommentTask(task.id, drafts); saveDrafts(task.id, [], state); ui.banner = { kind: 'ok', text: `已发送 ${drafts.length} 条批注返工` }; ui.batchSending = false; await onTaskUpdated?.(u); rerender(u); return }
        catch (err) { ui.batchSending = false; ui.banner = { kind: 'error', text: err?.message || '发送批注失败' }; rerender() }
        finally { ui.batchSending = false; if (btn) btn.disabled = typeof api?.batchCommentTask !== 'function' }
      } }, `发送 ${drafts.length} 条批注返工`),
    ),
  ) : null

  const treeList = el('div', { className: 'diff-tree-list' })
  const syncTree = (item, f) => updateTreeItem(item, f, task, ui, drafts, isActiveWt, api, onTaskUpdated, rerender)
  keyedPatch(treeList, files, f => f.path, f => { const it = el('div', { className: 'diff-tree-item', dataset: { filePath: f.path } }); syncTree(it, f); return it }, syncTree)

  const mainPane = el('div', { className: 'diff-pane' },
    activeFile ? el('div', { className: 'diff-file-head row-between' },
      el('span', { className: 'mono' }, activeFile.previousPath ? `${activeFile.previousPath} → ${activeFile.path}` : activeFile.path),
      el('span', { className: 'mono muted' }, `+${activeFile.additions} / -${activeFile.deletions}`),
    ) : null,
    activeFile ? renderDiffBody(activeFile, task, ui, state, api, onTaskUpdated, rerender) : el('div', { className: 'muted' }, ui.error || '暂无文件变更'),
  )
  container.replaceChildren(...[buildPreflightBar(task, ui, api, onTaskUpdated, rerender), toolbar, draftBar, el('div', { className: `diff-workbench${ui.treeCollapsed ? ' is-tree-collapsed' : ''}` }, el('aside', { className: 'diff-tree', ariaLabel: '变更文件树' }, treeList), mainPane)].filter(Boolean))
  if (prevScroll > 0) mainPane.scrollTop = prevScroll
}
