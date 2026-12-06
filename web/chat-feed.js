/** 主对话时间线视图：流式 chat.delta 气泡、内嵌任务运行胶囊、待裁审批/决策卡与持久化交付卡。 */
import { el, formatDuration, formatTime } from './api.js'
import { renderMarkdown, renderUnifiedDiff } from './markdown.js'

const MODE_LABELS = { readonly: '只读轻轨', coding: '编码重轨' }
const EDIT_LABELS = { readonly: '只读', worktree: 'Worktree 隔离', 'in-place': '原地修改' }
const STATUS_LABELS = {
  queued: '排队中', running: '执行中', waiting_approval: '等待审批',
  completed: '已完成', failed: '失败', cancelled: '已取消',
}
const rulingNotes = new Map()
const wtBanners = new Map()

function renderWorktreeActions(taskId, liveTask, actions) {
  if (!taskId || liveTask?.editMode !== 'worktree' || !liveTask?.branch) return null
  const note = wtBanners.get(taskId)
  if (liveTask.worktreeMergedAt) {
    return el('div', { className: 'tag-row' }, el('span', { className: 'badge badge-ok' }, '已合并回主分支'), note ? el('span', { className: 'muted' }, note.text) : null)
  }
  if (liveTask.worktreeCleanedAt) return el('span', { className: 'badge' }, 'Worktree 已清理')
  const run = async (fn, fmt) => {
    try { wtBanners.set(taskId, { kind: 'ok', text: fmt(await fn()) }) }
    catch (err) { wtBanners.set(taskId, { kind: 'error', text: err instanceof Error ? err.message : String(err) }) }
    actions.rerender?.()
  }
  return el('div', { className: 'card-actions', dataset: { worktreeActions: taskId } },
    el('button', { className: 'btn btn-sm btn-primary', type: 'button', dataset: { mergeTask: taskId }, onClick: () => { void run(() => actions.mergeWorktree(taskId), r => `已合并 ${r.branch} → ${r.baseBranch} (${r.mergedCommit})`) } }, '合并回主分支'),
    el('button', { className: 'btn btn-sm', type: 'button', dataset: { cleanupTask: taskId }, onClick: () => { void run(() => actions.cleanupWorktree(taskId, true), () => '已清理 Worktree 与临时分支') } }, '丢弃并清理'),
    note ? el('div', { className: `inline-banner banner-${note.kind}` }, note.text) : null,
  )
}

function renderDeliveryCard(entry, liveTask, actions) {
  const rec = (entry.meta && typeof entry.meta === 'object') ? entry.meta : {}
  const delivery = rec.delivery && typeof rec.delivery === 'object' ? rec.delivery : null
  const isFailed = rec.status === 'failed' || (!delivery && entry.text.startsWith('【失败】'))
  const card = el('article', { className: `card card-delivery${isFailed ? ' failed' : ''}`, dataset: { feedId: entry.id } })

  const statusBadge = el('span', { className: `badge ${isFailed ? 'badge-err' : 'badge-ok'}` }, isFailed ? '任务失败' : '任务交付')
  const titleText = rec.title || entry.taskId || '后台任务'
  const headLeft = el('div', { className: 'tag-row' },
    statusBadge,
    el('span', { className: 'card-title' }, titleText),
    rec.mode ? el('span', { className: 'badge' }, MODE_LABELS[rec.mode] ?? rec.mode) : null,
    rec.editMode ? el('span', { className: 'badge' }, EDIT_LABELS[rec.editMode] ?? rec.editMode) : null,
    rec.branch ? el('span', { className: 'badge mono' }, rec.branch) : null,
    delivery?.sandboxMode ? el('span', { className: 'badge' }, `沙箱: ${delivery.sandboxMode}`) : null,
  )
  const headRight = el('div', { className: 'card-actions' },
    el('span', { className: 'muted' }, formatTime(entry.at)),
    entry.taskId ? el('button', {
      className: 'btn btn-sm', type: 'button',
      onClick: () => actions.openTaskTrace(entry.taskId),
    }, '查看轨迹') : null,
  )
  card.append(el('div', { className: 'card-head' }, headLeft, headRight))

  if (isFailed) {
    card.append(el('div', { className: 'inline-banner banner-error' }, rec.error || entry.text))
    return card
  }

  card.append(renderMarkdown(delivery?.summary || entry.text))

  const metaBits = []
  if (delivery?.durationMs !== undefined) metaBits.push(`耗时 ${formatDuration(delivery.durationMs)}`)
  if (delivery?.tokens?.total) metaBits.push(`Tokens ${delivery.tokens.total}`)
  if (delivery?.costTotal > 0) metaBits.push(`费用 $${delivery.costTotal.toFixed(4)}`)
  if (metaBits.length) card.append(el('div', { className: 'muted mono' }, metaBits.join(' · ')))

  if (delivery?.changedFiles?.length) {
    card.append(el('div', { className: 'tag-row' },
      el('span', { className: 'muted' }, '改动文件：'),
      ...delivery.changedFiles.map(f => el('span', { className: 'badge mono' }, f)),
    ))
  }

  if (delivery?.patches?.length) {
    const det = el('details', { className: 'details-box' },
      el('summary', null, `展开统一 Diff（${delivery.patches.length} 处修改）`),
    )
    for (const p of delivery.patches) {
      det.append(el('div', { className: 'muted mono' }, p.path || 'patch'))
      det.append(renderUnifiedDiff(p.patch))
    }
    card.append(det)
  }

  if (delivery?.verifyResults?.length) {
    const vBox = el('div', { className: 'details-box' }, el('div', { className: 'muted' }, '结单验证结果'))
    for (const vr of delivery.verifyResults) {
      const ok = vr.exitCode === 0
      vBox.append(el('div', { className: 'verify-row' },
        el('span', { className: 'mono' }, `$ ${vr.command}`),
        el('span', { className: `badge ${ok ? 'badge-ok' : 'badge-err'}` }, `exit ${vr.exitCode}`),
      ))
      if (vr.outputTail?.trim()) {
        vBox.append(el('details', null,
          el('summary', null, '查看输出尾部'),
          el('pre', { className: 'diff-block' }, vr.outputTail),
        ))
      }
    }
    card.append(vBox)
  }
  const wtBar = renderWorktreeActions(entry.taskId, liveTask ?? rec, actions)
  if (wtBar) card.append(wtBar)
  return card
}

function renderRulingCard(ruling, actions) {
  const pending = ruling.status === 'pending'
  const card = el('article', {
    className: `card card-ruling${pending ? '' : ' resolved'}`,
    dataset: { rulingId: ruling.id },
  })

  const badge = pending
    ? el('span', { className: 'badge badge-warn' }, ruling.kind === 'tool_approval' ? '待裁审批' : '秘书提问')
    : el('span', { className: `badge ${ruling.decision === 'approve' ? 'badge-ok' : 'badge-err'}` },
        ruling.status === 'cancelled' ? '已取消' : (ruling.decision === 'approve' ? '已允许' : '已拒绝'))

  const tags = [badge]
  if (ruling.toolName) tags.push(el('span', { className: 'badge mono' }, ruling.toolName))
  if (typeof ruling.rawScore === 'number') tags.push(el('span', { className: 'badge mono' }, `风险 ${ruling.rawScore.toFixed(2)}`))
  if (ruling.taskId) tags.push(el('span', { className: 'badge mono' }, ruling.taskId))

  card.append(el('div', { className: 'card-head' },
    el('div', { className: 'tag-row' }, ...tags),
    el('span', { className: 'muted' }, formatTime(ruling.createdAt)),
  ))
  card.append(el('div', { className: 'card-title' }, ruling.question))
  if (ruling.reason) card.append(el('div', { className: 'muted' }, `触发原因：${ruling.reason}`))

  if (!pending) {
    const summary = [
      ruling.selectedOptionId ? `选项: ${ruling.selectedOptionId}` : '',
      ruling.note ? `附言: ${ruling.note}` : '',
    ].filter(Boolean).join(' · ')
    if (summary) card.append(el('div', { className: 'muted' }, summary))
    return card
  }

  const noteInput = el('input', {
    className: 'input', type: 'text', placeholder: '可选附言（如拒绝理由或补充指示）…',
    value: rulingNotes.get(ruling.id) ?? '',
    dataset: { rulingNote: ruling.id },
    onInput: e => { rulingNotes.set(ruling.id, e.target.value) },
  })
  const errSlot = el('div', { className: 'inline-banner banner-error', hidden: true })

  const submit = async (decision, selectedOptionId, btns) => {
    for (const b of btns) b.disabled = true
    errSlot.hidden = true
    try {
      const note = (rulingNotes.get(ruling.id) ?? noteInput.value).trim()
      await actions.resolveRuling(ruling.id, {
        decision,
        ...(selectedOptionId ? { selectedOptionId } : {}),
        ...(note ? { note } : {}),
      })
      rulingNotes.delete(ruling.id)
    } catch (err) {
      errSlot.textContent = err instanceof Error ? err.message : String(err)
      errSlot.hidden = false
      for (const b of btns) b.disabled = false
    }
  }

  const actionRow = el('div', { className: 'card-actions' })
  const allBtns = []
  if (ruling.kind === 'secretary_ask' && ruling.options?.length) {
    for (const opt of ruling.options) {
      const btn = el('button', { className: `btn btn-sm ${opt.recommended ? 'btn-primary' : ''}`, type: 'button', title: opt.consequence || '', onClick: () => { void submit('approve', opt.id, allBtns) } }, opt.recommended ? `${opt.label}（推荐）` : opt.label)
      allBtns.push(btn); actionRow.append(btn)
    }
    const rejectBtn = el('button', { className: 'btn btn-sm btn-danger', type: 'button', onClick: () => { void submit('reject', undefined, allBtns) } }, '暂不采纳')
    allBtns.push(rejectBtn); actionRow.append(rejectBtn)
  } else {
    const approveBtn = el('button', { className: 'btn btn-sm btn-ok', type: 'button', dataset: { action: 'approve' }, onClick: () => { void submit('approve', 'approve', allBtns) } }, '允许本次')
    const rejectBtn = el('button', { className: 'btn btn-sm btn-danger', type: 'button', dataset: { action: 'reject' }, onClick: () => { void submit('reject', 'reject', allBtns) } }, '拒绝拦截')
    allBtns.push(approveBtn, rejectBtn); actionRow.append(approveBtn, rejectBtn)
  }

  card.append(noteInput, actionRow, errSlot)
  return card
}

function renderActiveTaskCapsule(task, liveTool, actions) {
  const waiting = task.status === 'waiting_approval'
  const toolText = liveTool
    ? (liveTool.phase === 'start' ? `正在执行 ${liveTool.toolName}…` : `最近完成 ${liveTool.toolName}${liveTool.durationMs ? ` (${formatDuration(liveTool.durationMs)})` : ''}`)
    : (waiting ? '已挂起，等待你在下方审批卡片拍板' : '正在推进中…')

  return el('article', { className: 'card card-task', dataset: { activeTaskId: task.id } },
    el('div', { className: 'card-head' },
      el('div', { className: 'tag-row' },
        el('span', { className: `badge ${waiting ? 'badge-warn' : 'badge-info'}` }, STATUS_LABELS[task.status] ?? task.status),
        el('span', { className: 'card-title' }, task.title),
        el('span', { className: 'badge' }, MODE_LABELS[task.mode] ?? task.mode),
        el('span', { className: 'badge' }, EDIT_LABELS[task.editMode] ?? task.editMode),
      ),
      el('div', { className: 'card-actions' },
        el('button', { className: 'btn btn-sm', type: 'button', onClick: () => actions.openTaskTrace(task.id) }, '轨迹'),
        el('button', { className: 'btn btn-sm btn-danger', type: 'button', onClick: () => actions.cancelTask(task.id) }, '取消'),
      ),
    ),
    el('div', { className: 'muted mono' }, toolText),
  )
}

export function renderChatFeed(container, state, actions) {
  const scrollEl = container.parentElement
  const nearBottom = scrollEl ? (scrollEl.scrollHeight - scrollEl.scrollTop - scrollEl.clientHeight < 90) : true
  const activeEl = document.activeElement
  const focusedRuling = activeEl && container.contains(activeEl) && activeEl.dataset?.rulingNote
    ? { id: activeEl.dataset.rulingNote, start: activeEl.selectionStart, end: activeEl.selectionEnd }
    : null
  container.replaceChildren()

  const rulingById = new Map(state.rulings.map(r => [r.id, r]))
  const taskById = new Map((state.tasks ?? []).map(t => [t.id, t]))
  const renderedRulings = new Set()

  const items = state.feed
  const extraRulings = state.rulings.filter(r => !items.some(f => f.rulingId === r.id))
  const timeline = [
    ...items.map(f => ({ kind: 'feed', at: f.at || '', item: f })),
    ...extraRulings.map(r => ({ kind: 'ruling', at: r.createdAt || '', item: r })),
  ].sort((a, b) => a.at.localeCompare(b.at))

  if (timeline.length === 0 && !state.streaming && state.activeTasks.length === 0) {
    container.append(el('div', { className: 'empty-state' },
      el('h2', null, '开始与私人秘书对话'),
      el('p', null, '直接提问、查代码或下达编码任务；所有越界审批与交付 Diff 都会留在当前时间线里。'),
    ))
  }

  for (const row of timeline) {
    if (row.kind === 'ruling') {
      if (renderedRulings.has(row.item.id)) continue
      renderedRulings.add(row.item.id)
      container.append(renderRulingCard(row.item, actions))
      continue
    }
    const entry = row.item
    if (entry.kind === 'delivery') {
      container.append(renderDeliveryCard(entry, entry.taskId ? taskById.get(entry.taskId) : null, actions))
      continue
    }
    if (entry.kind === 'ruling' && entry.rulingId) {
      const r = rulingById.get(entry.rulingId)
      if (r) {
        renderedRulings.add(r.id)
        container.append(renderRulingCard(r, actions))
        continue
      }
    }
    const isBoss = entry.role === 'boss'
    const isBriefing = Boolean(entry.meta?.briefing)
    const sourceTasks = Array.isArray(entry.meta?.sourceTasks) ? entry.meta.sourceTasks : []
    const bubble = el('div', { className: 'msg-bubble' })
    if (isBoss) bubble.textContent = entry.text
    else bubble.append(renderMarkdown(entry.text))
    if (sourceTasks.length > 0) {
      bubble.append(el('div', { className: 'card-actions', dataset: { briefingLinks: entry.id } },
        ...sourceTasks.map(t => el('button', {
          className: 'btn btn-sm', type: 'button', dataset: { jumpTask: t.id },
          onClick: () => actions.openTaskTrace(t.id),
        }, `${t.mode === 'readonly' ? '查看原始分析' : '查看任务详情'} · ${t.title || t.id}`)),
      ))
    }
    container.append(el('article', {
      className: `msg-row ${isBoss ? 'msg-boss' : 'msg-secretary'}`,
      dataset: { feedId: entry.id, ...(isBriefing ? { briefing: 'true' } : {}) },
    },
      el('div', { className: 'msg-meta' },
        el('span', null, isBoss ? '老板' : (entry.role === 'system' ? '系统' : (isBriefing ? '秘书 · 任务简报' : '秘书'))),
        el('span', null, formatTime(entry.at)),
      ),
      bubble,
    ))
  }

  for (const task of state.activeTasks) {
    container.append(renderActiveTaskCapsule(task, state.taskTools.get(task.id), actions))
  }

  if (state.streaming) {
    const bubble = el('div', { className: 'msg-bubble' })
    if (state.streaming.text) bubble.append(renderMarkdown(state.streaming.text))
    else bubble.append(el('span', { className: 'muted' }, state.streaming.source === 'briefing' ? '秘书正在整理任务简报' : '秘书正在思考'))
    bubble.append(el('span', { className: 'stream-cursor', 'aria-hidden': 'true' }))
    container.append(el('article', { className: 'msg-row msg-secretary msg-streaming', dataset: { streaming: 'true' } },
      el('div', { className: 'msg-meta' }, el('span', null, state.streaming.source === 'briefing' ? '秘书 · 整理简报中' : '秘书 · 实时回复中')),
      bubble,
    ))
  }

  if (focusedRuling) {
    const restored = container.querySelector(`[data-ruling-note="${CSS.escape(focusedRuling.id)}"]`)
    if (restored) {
      restored.focus({ preventScroll: true })
      if (typeof focusedRuling.start === 'number') restored.setSelectionRange(focusedRuling.start, focusedRuling.end ?? focusedRuling.start)
    }
  }
  if (scrollEl && nearBottom) scrollEl.scrollTop = scrollEl.scrollHeight
}
