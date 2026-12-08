/** 主对话时间线视图（Calm Atelier v3.1）：纯净人话流 + 单张精简交互交付回执 + 反强抢滚动条保护（零游走子进程）。 */
import { bindTwoStepConfirm, createConfirmController, el, formatDuration, formatTime } from './api.js'
import { renderMarkdown } from './markdown.js'

const MODE_TAG = { readonly: ['只读', 'is-dsh'], coding: ['编码', 'is-codex'] }
const HARNESS_TAG = { claude: 'Claude', codex: 'Codex', dsh: 'DSH', opencode: 'OpenCode', agy: 'agy', gemini: 'Gemini' }
const STARTER_PROMPTS = [
  ['沉淀一条改代码规则', '帮我沉淀一套工作流：改代码时禁止修改 package.json 和 lock 文件，结单前必须跑通测试且禁用 || true，汇报末尾附一句影响面说明。'],
  ['查看已挂载的工作流模块', '帮我列出当前已挂载的工作流模块，说明哪些可以直接生效、哪些需要启用。'],
  ['只读摸底当前工作区架构', '先只读分析我配置的工作区目录结构、核心入口与潜在风险点。'],
]
const wtFeedback = new Map()
const briefingPending = new Set()
const discardConfirm = createConfirmController()
const pendingStreamFrames = new WeakMap()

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
    actionNodes.push(el('button', {
      className: 'btn btn-ghost btn-xs',
      type: 'button',
      dataset: { viewTask: taskId },
      onClick: () => actions.openTaskTrace(taskId),
    }, viewLabel))
    const busyBrief = briefingPending.has(taskId)
    actionNodes.push(el('button', {
      className: 'btn btn-ghost btn-xs',
      type: 'button',
      disabled: busyBrief,
      dataset: { briefTask: taskId },
      onClick: async () => {
        if (briefingPending.has(taskId)) return
        briefingPending.add(taskId)
        actions.rerender?.()
        try {
          await actions.briefTask(taskId)
          wtFeedback.delete(taskId)
        } catch (err) {
          wtFeedback.set(taskId, { kind: 'error', text: err instanceof Error ? err.message : String(err) })
        } finally {
          briefingPending.delete(taskId)
          actions.rerender?.()
        }
      },
    }, busyBrief ? '解读中…' : '让秘书解读'))
  }

  if (!isFailed && taskId && task.editMode === 'worktree' && task.branch) {
    if (task.worktreeMergedAt) {
      actionNodes.push(el('span', { className: 'status-text status-ok' }, '已合并'))
    } else if (task.worktreeCleanedAt) {
      actionNodes.push(el('span', { className: 'status-text status-muted' }, '已清理'))
    } else {
      const run = async (fn, fmt) => {
        try { wtFeedback.set(taskId, { kind: 'ok', text: fmt(await fn()) }) }
        catch (err) { wtFeedback.set(taskId, { kind: 'error', text: err instanceof Error ? err.message : String(err) }) }
        actions.rerender?.()
      }
      const discardBtn = el('button', {
        className: 'btn btn-ghost btn-xs',
        type: 'button',
        dataset: { cleanupTask: taskId },
      }, '丢弃')
      bindTwoStepConfirm(discardBtn, discardConfirm, `chat-discard:${taskId}`, {
        idleLabel: '丢弃',
        armedLabel: '确认丢弃？',
        idleClass: 'btn btn-ghost btn-xs',
        armedClass: 'btn btn-danger btn-xs',
        onConfirm: () => { void run(() => actions.cleanupWorktree(taskId, true), () => 'Worktree 已清理') },
      })
      actionNodes.push(
        el('button', {
          className: 'btn btn-primary btn-xs',
          type: 'button',
          dataset: { mergeTask: taskId },
          onClick: () => { void run(() => actions.mergeWorktree(taskId), r => `已合并 ${r.branch} -> ${r.baseBranch}`) },
        }, '合并'),
        discardBtn,
      )
    }
  }

  return el('article', { className: `receipt-card${isFailed ? ' is-failed' : ''}`, dataset: { feedId: entry.id, deliveryTask: taskId } },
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
    note ? el('div', { className: `inline-banner banner-${note.kind}` }, note.text) : null,
  )
}

function renderResolvedRulingLine(ruling) {
  const statusLabel = ruling.status === 'cancelled' ? '已取消' : (ruling.decision === 'approve' ? '已允许' : '已拒绝')
  const cls = ruling.decision === 'approve' ? 'is-dsh' : 'is-err'
  return el('div', { className: 'event-line is-static', dataset: { rulingId: ruling.id } },
    el('span', { className: `harness-tag ${cls}` }, statusLabel),
    el('span', { className: 'event-text' }, ruling.question),
    el('span', { className: 'event-time' }, formatTime(ruling.createdAt)),
  )
}

function streamingAuthorLabel(opts = {}) {
  if (opts.authorLabel) return opts.authorLabel
  if (opts.retryNotice) return '秘书 · 重试中'
  return opts.source === 'briefing' ? '秘书 · 解读中' : '秘书 · 回复中'
}

function streamingPlaceholder(opts = {}) {
  if (opts.placeholder) return opts.placeholder
  if (opts.retryNotice) return opts.retryNotice
  return opts.source === 'briefing' ? '正在解读任务结果' : '正在思考'
}

export function flushStreamingBubble(container, text, opts = {}) {
  if (!container || typeof container.querySelector !== 'function') return false
  const row = container.querySelector('[data-streaming="true"]')
  if (!row) return false
  const bubble = row.querySelector('[data-streaming-bubble="true"]') ?? row.querySelector('.msg-bubble')
  if (!bubble) return false

  const scrollEl = container.parentElement
  const nearBottom = scrollEl ? (scrollEl.scrollHeight - scrollEl.scrollTop - scrollEl.clientHeight < 64) : true
  const authorNode = row.querySelector('.msg-author')
  if (authorNode) authorNode.textContent = streamingAuthorLabel(opts)

  const content = text
    ? renderMarkdown(text)
    : el('span', { className: 'muted' }, streamingPlaceholder(opts))
  bubble.replaceChildren(content, el('span', { className: 'stream-cursor', 'aria-hidden': 'true' }))

  if (scrollEl && nearBottom && opts.scrollPolicy !== 'preserve') {
    scrollEl.scrollTop = scrollEl.scrollHeight
  }
  return true
}

export function cancelStreamingBubbleUpdate(container) {
  if (!container) return
  const pending = pendingStreamFrames.get(container)
  if (!pending) return
  pending.cancelRaf?.(pending.rafId)
  pendingStreamFrames.delete(container)
}

export function updateStreamingBubble(container, text, opts = {}) {
  if (!container) return false
  const raf = opts.raf ?? (typeof globalThis.requestAnimationFrame === 'function' ? globalThis.requestAnimationFrame.bind(globalThis) : null)
  const cancelRaf = opts.cancelRaf ?? (typeof globalThis.cancelAnimationFrame === 'function' ? globalThis.cancelAnimationFrame.bind(globalThis) : null)

  if (!raf) {
    const ok = flushStreamingBubble(container, text, opts)
    if (!ok) opts.onFallback?.()
    return ok
  }

  let pending = pendingStreamFrames.get(container)
  if (pending) {
    pending.text = text
    pending.opts = opts
    return true
  }

  pending = { text, opts, rafId: 0, cancelRaf }
  pendingStreamFrames.set(container, pending)
  pending.rafId = raf(() => {
    const cur = pendingStreamFrames.get(container)
    if (!cur) return
    pendingStreamFrames.delete(container)
    const ok = flushStreamingBubble(container, cur.text, cur.opts)
    if (!ok) cur.opts.onFallback?.()
  })
  return true
}

export function renderChatFeed(container, state, actions, opts = {}) {
  cancelStreamingBubbleUpdate(container)
  const scrollEl = container.parentElement
  const prevTop = scrollEl ? scrollEl.scrollTop : 0
  const nearBottom = scrollEl ? (scrollEl.scrollHeight - scrollEl.scrollTop - scrollEl.clientHeight < 64) : true
  const policy = opts.scrollPolicy ?? 'auto'
  container.replaceChildren()

  const rulingById = new Map((state.rulings ?? []).map(r => [r.id, r]))
  const taskById = new Map((state.tasks ?? []).map(t => [t.id, t]))
  const renderedRulings = new Set()
  const portraitSrc = state.studio?.portrait || '/assets/f1-proof/portrait_neutral.png'

  const items = state.feed ?? []
  const extraResolved = (state.rulings ?? []).filter(r => r.status !== 'pending' && !items.some(f => f.rulingId === r.id))
  const timeline = [
    ...items.map(f => ({ kind: 'feed', at: f.at || '', item: f })),
    ...extraResolved.map(r => ({ kind: 'ruling', at: r.createdAt || '', item: r })),
  ].sort((a, b) => a.at.localeCompare(b.at))

  if (timeline.length === 0 && !state.streaming) {
    container.append(el('section', { className: 'empty-state' },
      el('div', { className: 'empty-head' },
        el('img', { className: 'portrait-stamp portrait-lg', src: portraitSrc, alt: '秘书' }),
        el('div', null,
          el('h1', null, '私人工程秘书'),
          el('p', null, '直接用中文吩咐任务、隔离改码，或口述一条规则沉淀为可执行工作流。'),
        ),
      ),
      el('div', { className: 'starter-list' }, ...STARTER_PROMPTS.map(([label, prompt]) => el('button', {
        className: 'starter-item', type: 'button', onClick: () => actions.fillPrompt?.(prompt),
      }, el('span', null, label), el('span', { className: 'starter-arrow', 'aria-hidden': 'true' }, '填入')))),
    ))
    return { scrolledToBottom: true }
  }

  for (const row of timeline) {
    if (row.kind === 'ruling') {
      if (renderedRulings.has(row.item.id)) continue
      renderedRulings.add(row.item.id)
      container.append(renderResolvedRulingLine(row.item))
      continue
    }
    const entry = row.item
    if (entry.kind === 'delivery') {
      container.append(renderDeliveryReceipt(entry, entry.taskId ? taskById.get(entry.taskId) : null, actions))
      continue
    }
    if (entry.kind === 'ruling' && entry.rulingId) {
      const r = rulingById.get(entry.rulingId)
      if (!r || r.status === 'pending' || renderedRulings.has(r.id)) continue
      renderedRulings.add(r.id)
      container.append(renderResolvedRulingLine(r))
      continue
    }

    const isBoss = entry.role === 'boss'
    const isSystem = entry.role === 'system'
    const isBriefing = Boolean(entry.meta?.briefing)
    const sourceTasks = Array.isArray(entry.meta?.sourceTasks) ? entry.meta.sourceTasks : []
    const bubble = el('div', { className: 'msg-bubble' })
    if (isBoss || isSystem) bubble.textContent = entry.text
    else bubble.append(renderMarkdown(entry.text))

    if (sourceTasks.length > 0) {
      bubble.append(el('div', { className: 'briefing-links', dataset: { briefingLinks: entry.id } },
        ...sourceTasks.map(t => el('button', {
          className: 'btn btn-ghost btn-xs', type: 'button', dataset: { jumpTask: t.id },
          onClick: () => actions.openTaskTrace(t.id),
        }, `${t.mode === 'readonly' ? '查看原始报告' : '查看详情'} · ${t.title || t.id}`)),
      ))
    }

    const meta = isBoss
      ? el('div', { className: 'msg-meta' }, el('span', null, '你'), el('span', null, formatTime(entry.at)))
      : isSystem
        ? el('div', { className: 'msg-meta' }, el('span', null, '系统'), el('span', null, formatTime(entry.at)))
        : el('div', { className: 'msg-meta' },
            el('img', { className: 'portrait-stamp', src: portraitSrc, alt: '' }),
            el('span', { className: 'msg-author' }, isBriefing ? '秘书 · 解读' : '秘书'),
            el('span', null, formatTime(entry.at)),
          )

    container.append(el('article', {
      className: `msg-row ${isBoss ? 'msg-boss' : (isSystem ? 'msg-system' : 'msg-secretary')}`,
      dataset: { feedId: entry.id, ...(isBriefing ? { briefing: 'true' } : {}) },
    }, meta, bubble))
  }

  if (state.streaming) {
    const bubble = el('div', { className: 'msg-bubble', dataset: { streamingBubble: 'true' } })
    if (state.streaming.text) bubble.append(renderMarkdown(state.streaming.text))
    else bubble.append(el('span', { className: 'muted' }, streamingPlaceholder(state.streaming)))
    bubble.append(el('span', { className: 'stream-cursor', 'aria-hidden': 'true' }))
    container.append(el('article', { className: 'msg-row msg-secretary', dataset: { streaming: 'true' } },
      el('div', { className: 'msg-meta' },
        el('img', { className: 'portrait-stamp', src: '/assets/f1-proof/portrait_working.png', alt: '' }),
        el('span', { className: 'msg-author' }, streamingAuthorLabel(state.streaming)),
      ),
      bubble,
    ))
  }

  let scrolledToBottom = nearBottom
  if (scrollEl) {
    if (policy === 'force') {
      scrollEl.scrollTop = scrollEl.scrollHeight
      scrolledToBottom = true
    } else if (policy === 'auto' && nearBottom) {
      scrollEl.scrollTop = scrollEl.scrollHeight
      scrolledToBottom = true
    } else if (policy === 'preserve') {
      scrollEl.scrollTop = prevTop
      scrolledToBottom = (scrollEl.scrollHeight - scrollEl.scrollTop - scrollEl.clientHeight) < 64
    }
  }
  return { scrolledToBottom }
}
