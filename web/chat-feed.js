/** 主对话时间线视图（Calm Atelier）：纯净人话流、1 行运行中事件条与精简交付回执。 */
import { el, formatDuration, formatTime } from './api.js'
import { renderMarkdown } from './markdown.js'

const MODE_TAG = { readonly: ['只读', 'is-dsh'], coding: ['编码', 'is-codex'] }
const STARTER_PROMPTS = [
  ['沉淀一条改代码规则', '帮我沉淀一套工作流：改代码时禁止修改 package.json 和 lock 文件，结单前必须跑通测试且禁用 || true，汇报末尾附一句影响面说明。'],
  ['查看已挂载的工作流模块', '帮我列出当前已挂载的工作流模块，说明哪些可以直接生效、哪些需要启用。'],
  ['只读摸底当前工作区架构', '先只读分析我配置的工作区目录结构、核心入口与潜在风险点。'],
]
const wtFeedback = new Map()

function renderDeliveryReceipt(entry, liveTask, actions) {
  const rec = (entry.meta && typeof entry.meta === 'object') ? entry.meta : {}
  const delivery = rec.delivery && typeof rec.delivery === 'object' ? rec.delivery : null
  const isFailed = rec.status === 'failed' || (!delivery && entry.text.startsWith('【失败】'))
  const taskId = entry.taskId || rec.taskId || ''
  const task = liveTask ?? rec
  const [tagText, tagCls] = MODE_TAG[rec.mode] ?? ['任务', '']
  const note = taskId ? wtFeedback.get(taskId) : null

  const summary = isFailed
    ? (rec.error || entry.text).split('\n')[0].slice(0, 120)
    : (delivery?.summary || entry.text).replace(/\s+/g, ' ').slice(0, 110)

  const actionNodes = []
  if (taskId) {
    actionNodes.push(el('button', {
      className: 'btn btn-ghost btn-xs',
      type: 'button',
      onClick: () => actions.openTaskTrace(taskId),
    }, delivery?.patches?.length ? '审 Diff' : '轨迹'))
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
      actionNodes.push(
        el('button', {
          className: 'btn btn-primary btn-xs',
          type: 'button',
          dataset: { mergeTask: taskId },
          onClick: () => { void run(() => actions.mergeWorktree(taskId), r => `已合并 ${r.branch} -> ${r.baseBranch}`) },
        }, '合并'),
        el('button', {
          className: 'btn btn-ghost btn-xs',
          type: 'button',
          dataset: { cleanupTask: taskId },
          onClick: () => { void run(() => actions.cleanupWorktree(taskId, true), () => 'Worktree 已清理') },
        }, '丢弃'),
      )
    }
  }

  return el('article', { className: `receipt-card${isFailed ? ' is-failed' : ''}`, dataset: { feedId: entry.id } },
    el('div', { className: 'receipt-top' },
      el('div', { className: 'receipt-left' },
        el('span', { className: `harness-tag ${isFailed ? 'is-err' : tagCls}` }, isFailed ? '失败' : tagText),
        el('span', { className: 'receipt-title' }, rec.title || taskId || '后台任务'),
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

function renderActiveTaskLine(task, liveTool, actions) {
  const waiting = task.status === 'waiting_approval'
  const [tagText, tagCls] = waiting ? ['待裁', 'is-claude'] : (MODE_TAG[task.mode] ?? ['运行', 'is-codex'])
  const detail = liveTool
    ? (liveTool.phase === 'start' ? `正在执行 ${liveTool.toolName}…` : `完成 ${liveTool.toolName}`)
    : (waiting ? '已挂起，请看下方拍板条' : '后台推进中…')

  return el('div', { className: 'event-line', dataset: { activeTaskId: task.id } },
    el('span', { className: `harness-tag ${tagCls}` }, tagText),
    el('span', { className: 'event-text', onClick: () => actions.openTaskTrace(task.id) }, `${task.title} · ${detail}`),
    el('button', { className: 'btn btn-ghost btn-xs', type: 'button', onClick: () => actions.openTaskTrace(task.id) }, '轨迹'),
    el('button', { className: 'btn btn-danger-ghost btn-xs', type: 'button', onClick: () => actions.cancelTask(task.id) }, '取消'),
  )
}

export function renderChatFeed(container, state, actions) {
  const scrollEl = container.parentElement
  const nearBottom = scrollEl ? (scrollEl.scrollHeight - scrollEl.scrollTop - scrollEl.clientHeight < 90) : true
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

  if (timeline.length === 0 && !state.streaming && state.activeTasks.length === 0) {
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
    return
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
        }, `${t.mode === 'readonly' ? '查看原始分析' : '查看详情'} · ${t.title || t.id}`)),
      ))
    }

    const meta = isBoss
      ? el('div', { className: 'msg-meta' }, el('span', null, '你'), el('span', null, formatTime(entry.at)))
      : isSystem
        ? el('div', { className: 'msg-meta' }, el('span', null, '系统'), el('span', null, formatTime(entry.at)))
        : el('div', { className: 'msg-meta' },
            el('img', { className: 'portrait-stamp', src: portraitSrc, alt: '' }),
            el('span', { className: 'msg-author' }, isBriefing ? '秘书 · 简报' : '秘书'),
            el('span', null, formatTime(entry.at)),
          )

    container.append(el('article', {
      className: `msg-row ${isBoss ? 'msg-boss' : (isSystem ? 'msg-system' : 'msg-secretary')}`,
      dataset: { feedId: entry.id, ...(isBriefing ? { briefing: 'true' } : {}) },
    }, meta, bubble))
  }

  if (state.activeTasks.length > 0) {
    container.append(el('div', { className: 'event-rail' },
      ...state.activeTasks.map(t => renderActiveTaskLine(t, state.taskTools.get(t.id), actions)),
    ))
  }

  if (state.streaming) {
    const bubble = el('div', { className: 'msg-bubble' })
    if (state.streaming.text) bubble.append(renderMarkdown(state.streaming.text))
    else bubble.append(el('span', { className: 'muted' }, state.streaming.source === 'briefing' ? '正在整理任务简报' : '正在思考'))
    bubble.append(el('span', { className: 'stream-cursor', 'aria-hidden': 'true' }))
    container.append(el('article', { className: 'msg-row msg-secretary', dataset: { streaming: 'true' } },
      el('div', { className: 'msg-meta' },
        el('img', { className: 'portrait-stamp', src: '/assets/f1-proof/portrait_working.png', alt: '' }),
        el('span', { className: 'msg-author' }, state.streaming.source === 'briefing' ? '秘书 · 整理简报中' : '秘书 · 回复中'),
      ),
      bubble,
    ))
  }

  if (scrollEl && nearBottom) scrollEl.scrollTop = scrollEl.scrollHeight
}
