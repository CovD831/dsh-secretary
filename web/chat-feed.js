/** 主对话时间线视图（Calm Atelier v3.2）：增量记忆化追加、hljs 高亮、Muse 插队标记与秘书工具胶囊。 */
import { bindTwoStepConfirm, createConfirmController, el, formatDuration, formatTime } from './api.js'
import { renderMarkdown } from './markdown.js'
import { highlightCode } from './vendor/hljs.js'

const MODE_TAG = { readonly: ['只读', 'is-dsh'], coding: ['编码', 'is-codex'] }
const HARNESS_TAG = { claude: 'Claude', codex: 'Codex', dsh: 'DSH', opencode: 'OpenCode', agy: 'agy', gemini: 'Gemini' }
const DELIVERY_TAG = { steer: ['插队补充', 'is-claude'], followUp: ['排队下轮', 'is-codex'] }
const TOOL_LABELS = {
  memory_recall: '检索记忆中…', recall_memory: '检索记忆中…', memory_search: '检索记忆中…',
  dispatch_task: '正在派发任务…', start_task: '正在派发任务…', run_coding: '正在派发编码任务…', run_readonly: '正在派发只读任务…',
  list_tasks: '查看任务状态…', get_task: '读取任务详情…',
  list_modules: '查看工作流规则…', create_guard: '沉淀规则中…', create_playbook: '沉淀习惯中…',
  ask_boss: '整理待拍板事项…', request_ruling: '发起拍板确认…',
}
const STARTER_PROMPTS = [
  ['沉淀一条改代码规则', '帮我沉淀一套工作流：改代码时禁止修改 package.json 和 lock 文件，结单前必须跑通测试且禁用 || true，汇报末尾附一句影响面说明。'],
  ['查看已挂载的工作流模块', '帮我列出当前已挂载的工作流模块，说明哪些可以直接生效、哪些需要启用。'],
  ['只读摸底当前工作区架构', '先只读分析我配置的工作区目录结构、核心入口与潜在风险点。'],
]
const MD_OPTS = { highlighter: highlightCode }
const wtFeedback = new Map()
const briefingPending = new Set()
const discardConfirm = createConfirmController()
const pendingStreamFrames = new WeakMap()

export function formatChatToolLabel(tool) {
  if (!tool?.toolName) return ''
  const mapped = TOOL_LABELS[tool.toolName]
  if (tool.phase === 'end') {
    const base = mapped ? mapped.replace(/中…$|…$/, '') : tool.toolName
    return tool.isError ? `${base}失败` : `${base}完成`
  }
  return mapped || `调用 ${tool.toolName}…`
}

function renderToolStrip(tools) {
  const list = Array.isArray(tools) ? tools.slice(-4) : []
  if (!list.length) return null
  return el('div', { className: 'chat-tool-strip', dataset: { chatTools: 'true' } },
    ...list.map(t => el('span', {
      className: `chat-tool-pill${t.phase === 'end' ? (t.isError ? ' is-err' : ' is-done') : ''}`,
      title: t.summary || t.toolName || '',
    }, formatChatToolLabel(t))))
}

function renderDeliveryReceipt(entry, liveTask, actions) {
  const rec = (entry.meta && typeof entry.meta === 'object') ? entry.meta : {}
  const task = liveTask ?? rec
  const delivery = (task.delivery && typeof task.delivery === 'object') ? task.delivery : (rec.delivery && typeof rec.delivery === 'object' ? rec.delivery : null)
  const isFailed = task.status === 'failed' || rec.status === 'failed' || (!delivery && entry.text.startsWith('【失败】'))
  const taskId = entry.taskId || rec.taskId || task.id || ''
  const [baseTag, baseCls] = MODE_TAG[task.mode ?? rec.mode] ?? ['任务', '']
  const harnessLabel = task.harness && HARNESS_TAG[task.harness] ? HARNESS_TAG[task.harness] : null
  const tagText = isFailed ? '失败' : (harnessLabel ? `${harnessLabel}·${baseTag}` : baseTag)
  const tagCls = isFailed ? 'is-err' : (harnessLabel ? 'is-claude' : baseCls)
  const note = taskId ? wtFeedback.get(taskId) : null
  const rawSummary = isFailed
    ? (task.error || rec.error || entry.text).split('\n')[0]
    : (delivery?.summary || entry.text).split('\n').find(l => l.trim() && !/^\s*\|[\s:-]+\|/.test(l)) || ''
  const summary = rawSummary.replace(/^[#>*\-\s]+/, '').replace(/\|/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 115)

  const actionNodes = []
  if (taskId) {
    const viewLabel = delivery?.patches?.length ? '审 Diff' : ((task.mode ?? rec.mode) === 'readonly' ? '查看报告' : '查看详情')
    actionNodes.push(el('button', { className: 'btn btn-ghost btn-xs', type: 'button', dataset: { viewTask: taskId }, onClick: () => actions.openTaskTrace(taskId) }, viewLabel))
    const busyBrief = briefingPending.has(taskId)
    actionNodes.push(el('button', {
      className: 'btn btn-ghost btn-xs', type: 'button', disabled: busyBrief, dataset: { briefTask: taskId },
      onClick: async () => {
        if (briefingPending.has(taskId)) return
        briefingPending.add(taskId); actions.rerender?.()
        try { await actions.briefTask(taskId); wtFeedback.delete(taskId) }
        catch (err) { wtFeedback.set(taskId, { kind: 'error', text: err instanceof Error ? err.message : String(err) }) }
        finally { briefingPending.delete(taskId); actions.rerender?.() }
      },
    }, busyBrief ? '解读中…' : '让秘书解读'))
  }
  if (!isFailed && taskId && task.editMode === 'worktree' && task.branch) {
    if (task.worktreeMergedAt) actionNodes.push(el('span', { className: 'status-text status-ok' }, '已合并'))
    else if (task.worktreeCleanedAt) actionNodes.push(el('span', { className: 'status-text status-muted' }, '已清理'))
    else {
      const run = async (fn, fmt) => {
        try { wtFeedback.set(taskId, { kind: 'ok', text: fmt(await fn()) }) }
        catch (err) { wtFeedback.set(taskId, { kind: 'error', text: err instanceof Error ? err.message : String(err) }) }
        actions.rerender?.()
      }
      const discardBtn = el('button', { className: 'btn btn-ghost btn-xs', type: 'button', dataset: { cleanupTask: taskId } }, '丢弃')
      bindTwoStepConfirm(discardBtn, discardConfirm, `chat-discard:${taskId}`, {
        idleLabel: '丢弃', armedLabel: '确认丢弃？', idleClass: 'btn btn-ghost btn-xs', armedClass: 'btn btn-danger btn-xs',
        onConfirm: () => { void run(() => actions.cleanupWorktree(taskId, true), () => 'Worktree 已清理') },
      })
      actionNodes.push(
        el('button', { className: 'btn btn-primary btn-xs', type: 'button', dataset: { mergeTask: taskId }, onClick: () => { void run(() => actions.mergeWorktree(taskId), r => `已合并 ${r.branch} -> ${r.baseBranch}`) } }, '合并'),
        discardBtn,
      )
    }
  }
  return el('article', { className: `receipt-card${isFailed ? ' is-failed' : ''}`, dataset: { entryId: entry.id, feedId: entry.id, deliveryTask: taskId } },
    el('div', { className: 'receipt-top' },
      el('div', { className: 'receipt-left' },
        el('span', { className: `harness-tag ${tagCls}` }, tagText),
        el('span', { className: 'receipt-title' }, task.title || rec.title || taskId || '后台任务'),
        delivery?.changedFiles?.length ? el('span', { className: 'receipt-meta' }, `${delivery.changedFiles.length} 个文件`) : null,
        delivery?.durationMs !== undefined ? el('span', { className: 'receipt-meta' }, formatDuration(delivery.durationMs)) : null,
      ),
      el('div', { className: 'receipt-actions' }, ...actionNodes),
    ),
    el('div', { className: 'receipt-summary' }, summary),
    note ? el('div', { className: `inline-banner banner-${note.kind}` }, note.text) : null)
}

function renderResolvedRulingLine(ruling) {
  const statusLabel = ruling.status === 'cancelled' ? '已取消' : (ruling.decision === 'approve' ? '已允许' : '已拒绝')
  const cls = ruling.decision === 'approve' ? 'is-dsh' : 'is-err'
  return el('div', { className: 'event-line is-static', dataset: { rulingId: ruling.id } },
    el('span', { className: `harness-tag ${cls}` }, statusLabel), el('span', { className: 'event-text' }, ruling.question), el('span', { className: 'event-time' }, formatTime(ruling.createdAt)))
}

function renderMessageArticle(entry, portraitSrc, actions) {
  const isBoss = entry.role === 'boss', isSystem = entry.role === 'system', isBriefing = Boolean(entry.meta?.briefing)
  const deliveryBadge = DELIVERY_TAG[entry.meta?.delivery]
  const sourceTasks = Array.isArray(entry.meta?.sourceTasks) ? entry.meta.sourceTasks : []
  const bubble = el('div', { className: 'msg-bubble' })
  if (isBoss || isSystem) bubble.textContent = entry.text
  else bubble.append(renderMarkdown(entry.text, MD_OPTS))
  if (sourceTasks.length > 0) {
    bubble.append(el('div', { className: 'briefing-links', dataset: { briefingLinks: entry.id } },
      ...sourceTasks.map(t => el('button', {
        className: 'btn btn-ghost btn-xs', type: 'button', dataset: { jumpTask: t.id }, onClick: () => actions.openTaskTrace(t.id),
      }, `${t.mode === 'readonly' ? '查看原始报告' : '查看详情'} · ${t.title || t.id}`))))
  }
  const meta = isBoss
    ? el('div', { className: 'msg-meta' }, deliveryBadge ? el('span', { className: `harness-tag msg-delivery-tag ${deliveryBadge[1]}` }, deliveryBadge[0]) : null, el('span', null, '你'), el('span', null, formatTime(entry.at)))
    : isSystem
      ? el('div', { className: 'msg-meta' }, el('span', null, '系统'), el('span', null, formatTime(entry.at)))
      : el('div', { className: 'msg-meta' }, el('img', { className: 'portrait-stamp', src: portraitSrc, alt: '' }), el('span', { className: 'msg-author' }, isBriefing ? '秘书 · 解读' : '秘书'), el('span', null, formatTime(entry.at)))
  return el('article', {
    className: `msg-row ${isBoss ? 'msg-boss' : (isSystem ? 'msg-system' : 'msg-secretary')}`,
    dataset: { entryId: entry.id, feedId: entry.id, ...(isBriefing ? { briefing: 'true' } : {}) },
  }, meta, bubble)
}

const streamingAuthorLabel = (o = {}) => o.authorLabel || (o.retryNotice ? '秘书 · 重试中' : (o.source === 'briefing' ? '秘书 · 解读中' : '秘书 · 回复中'))
const streamingPlaceholder = (o = {}) => o.placeholder || o.retryNotice || (o.source === 'briefing' ? '正在解读任务结果' : '正在思考')

export function flushStreamingBubble(container, text, opts = {}) {
  const row = container?.querySelector?.('[data-streaming="true"]')
  const bubble = row?.querySelector('[data-streaming-bubble="true"]') ?? row?.querySelector('.msg-bubble')
  if (!row || !bubble) return false
  const scrollEl = container.parentElement
  const nearBottom = scrollEl ? (scrollEl.scrollHeight - scrollEl.scrollTop - scrollEl.clientHeight < 64) : true
  const authorNode = row.querySelector('.msg-author')
  if (authorNode) authorNode.textContent = streamingAuthorLabel(opts)
  const existingTools = row.querySelector('[data-chat-tools="true"]')
  const nextTools = renderToolStrip(opts.tools)
  if (existingTools && typeof existingTools.remove === 'function') existingTools.remove()
  if (nextTools && typeof row.insertBefore === 'function') row.insertBefore(nextTools, bubble)
  bubble.replaceChildren(text ? renderMarkdown(text, MD_OPTS) : el('span', { className: 'muted' }, streamingPlaceholder(opts)), el('span', { className: 'stream-cursor', 'aria-hidden': 'true' }))
  if (scrollEl && nearBottom && opts.scrollPolicy !== 'preserve') scrollEl.scrollTop = scrollEl.scrollHeight
  return true
}

export function cancelStreamingBubbleUpdate(container) {
  const pending = container && pendingStreamFrames.get(container)
  if (!pending) return
  pending.cancelRaf?.(pending.rafId)
  pendingStreamFrames.delete(container)
}

export function updateStreamingBubble(container, text, opts = {}) {
  if (!container) return false
  const raf = opts.raf ?? (typeof globalThis.requestAnimationFrame === 'function' ? globalThis.requestAnimationFrame.bind(globalThis) : null)
  const cancelRaf = opts.cancelRaf ?? (typeof globalThis.cancelAnimationFrame === 'function' ? globalThis.cancelAnimationFrame.bind(globalThis) : null)
  if (!raf) { const ok = flushStreamingBubble(container, text, opts); if (!ok) opts.onFallback?.(); return ok }
  let pending = pendingStreamFrames.get(container)
  if (pending) { pending.text = text; pending.opts = opts; return true }
  pending = { text, opts, rafId: 0, cancelRaf }
  pendingStreamFrames.set(container, pending)
  pending.rafId = raf(() => {
    const cur = pendingStreamFrames.get(container)
    if (!cur) return
    pendingStreamFrames.delete(container)
    if (!flushStreamingBubble(container, cur.text, cur.opts)) cur.opts.onFallback?.()
  })
  return true
}

function rowSig(row, taskById) {
  if (row.kind === 'ruling') return `r:${row.item.status}:${row.item.decision || ''}`
  const e = row.item
  if (e.kind === 'delivery') {
    const t = e.taskId ? taskById.get(e.taskId) : null
    const fb = e.taskId ? wtFeedback.get(e.taskId) : null
    return `d:${e.text}:${t?.status || ''}:${t?.worktreeMergedAt || ''}:${t?.worktreeCleanedAt || ''}:${briefingPending.has(e.taskId)}:${fb?.text || ''}`
  }
  return `m:${e.text}:${e.meta?.delivery || ''}:${e.meta?.briefing || ''}`
}

function reconcileNodes(container, orderedNodes) {
  const cur = [...container.children]
  if (typeof container.insertBefore === 'function' && cur.every(c => typeof c.remove === 'function')) {
    const keep = new Set(orderedNodes)
    for (const c of cur) if (!keep.has(c)) c.remove()
    for (let i = 0; i < orderedNodes.length; i++) {
      if (container.children[i] !== orderedNodes[i]) container.insertBefore(orderedNodes[i], container.children[i] || null)
    }
    return
  }
  if (cur.length <= orderedNodes.length && cur.every((n, i) => n === orderedNodes[i])) {
    if (orderedNodes.length > cur.length) container.append(...orderedNodes.slice(cur.length))
    return
  }
  container.replaceChildren(...orderedNodes)
  for (const n of orderedNodes) n.isConnected = true
}

export function renderChatFeed(container, state, actions, opts = {}) {
  cancelStreamingBubbleUpdate(container)
  const scrollEl = container.parentElement
  const prevTop = scrollEl ? scrollEl.scrollTop : 0
  const nearBottom = scrollEl ? (scrollEl.scrollHeight - scrollEl.scrollTop - scrollEl.clientHeight < 64) : true
  const policy = opts.scrollPolicy ?? 'auto'
  const rulingById = new Map((state.rulings ?? []).map(r => [r.id, r]))
  const taskById = new Map((state.tasks ?? []).map(t => [t.id, t]))
  const portraitSrc = state.studio?.portrait || '/assets/f1-proof/portrait_neutral.png'
  const items = state.feed ?? []
  const extraResolved = (state.rulings ?? []).filter(r => r.status !== 'pending' && !items.some(f => f.rulingId === r.id))
  const timeline = [...items.map(f => ({ kind: 'feed', at: f.at || '', item: f })), ...extraResolved.map(r => ({ kind: 'ruling', at: r.createdAt || '', item: r }))]
    .sort((a, b) => a.at.localeCompare(b.at))

  if (timeline.length === 0 && !state.streaming) {
    container.replaceChildren(el('section', { className: 'empty-state' },
      el('div', { className: 'empty-head' }, el('img', { className: 'portrait-stamp portrait-lg', src: portraitSrc, alt: '秘书' }), el('div', null, el('h1', null, '私人工程秘书'), el('p', null, '直接用中文吩咐任务、隔离改码，或口述一条规则沉淀为可执行工作流。'))),
      el('div', { className: 'starter-list' }, ...STARTER_PROMPTS.map(([label, prompt]) => el('button', { className: 'starter-item', type: 'button', onClick: () => actions.fillPrompt?.(prompt) }, el('span', null, label), el('span', { className: 'starter-arrow', 'aria-hidden': 'true' }, '填入'))))))
    return { scrolledToBottom: true }
  }

  const existingByKey = new Map()
  let existingStreamNode = null
  for (const child of [...container.children]) {
    if (child.dataset?.streaming === 'true') existingStreamNode = child
    else if (child.dataset?.entryId) existingByKey.set(`feed:${child.dataset.entryId}`, child)
    else if (child.dataset?.rulingId) existingByKey.set(`ruling:${child.dataset.rulingId}`, child)
  }

  const renderedRulings = new Set()
  const orderedNodes = []
  for (const row of timeline) {
    if (row.kind === 'ruling') { if (renderedRulings.has(row.item.id)) continue; renderedRulings.add(row.item.id) }
    else if (row.item.kind === 'ruling' && row.item.rulingId) {
      const r = rulingById.get(row.item.rulingId)
      if (!r || r.status === 'pending' || renderedRulings.has(r.id)) continue
      renderedRulings.add(r.id); row.kind = 'ruling'; row.item = r
    }
    const key = row.kind === 'ruling' ? `ruling:${row.item.id}` : `feed:${row.item.id}`
    const sig = rowSig(row, taskById)
    const cached = existingByKey.get(key)
    if (cached && cached.dataset.memoSig === sig) { orderedNodes.push(cached); continue }
    const node = row.kind === 'ruling'
      ? renderResolvedRulingLine(row.item)
      : (row.item.kind === 'delivery' ? renderDeliveryReceipt(row.item, row.item.taskId ? taskById.get(row.item.taskId) : null, actions) : renderMessageArticle(row.item, portraitSrc, actions))
    if (node.dataset) node.dataset.memoSig = sig
    orderedNodes.push(node)
  }

  if (state.streaming) {
    if (existingStreamNode) orderedNodes.push(existingStreamNode)
    else {
      const bubble = el('div', { className: 'msg-bubble', dataset: { streamingBubble: 'true' } })
      bubble.append(state.streaming.text ? renderMarkdown(state.streaming.text, MD_OPTS) : el('span', { className: 'muted' }, streamingPlaceholder(state.streaming)), el('span', { className: 'stream-cursor', 'aria-hidden': 'true' }))
      orderedNodes.push(el('article', { className: 'msg-row msg-secretary', dataset: { streaming: 'true' } },
        el('div', { className: 'msg-meta' }, el('img', { className: 'portrait-stamp', src: '/assets/f1-proof/portrait_working.png', alt: '' }), el('span', { className: 'msg-author' }, streamingAuthorLabel(state.streaming))),
        renderToolStrip(state.streaming.tools), bubble))
    }
  }

  reconcileNodes(container, orderedNodes)
  if (state.streaming && existingStreamNode) flushStreamingBubble(container, state.streaming.text, { ...state.streaming, scrollPolicy: policy })

  let scrolledToBottom = nearBottom
  if (scrollEl) {
    if (policy === 'force') { scrollEl.scrollTop = scrollEl.scrollHeight; scrolledToBottom = true }
    else if (policy === 'auto' && nearBottom) { scrollEl.scrollTop = scrollEl.scrollHeight; scrolledToBottom = true }
    else if (policy === 'preserve') { scrollEl.scrollTop = prevTop; scrolledToBottom = (scrollEl.scrollHeight - scrollEl.scrollTop - scrollEl.clientHeight) < 64 }
  }
  return { scrolledToBottom }
}
