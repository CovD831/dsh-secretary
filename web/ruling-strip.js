/** 输入框上方单行「待拍板」行动条：支持多队列 `< 1/N >` 翻页、默认参数预览、⌘Enter 批准与附言。 */
import { el } from './api.js'

const notes = new Map()
const falseBlocks = new Map()
const submitters = new WeakMap()
const boundContainers = new WeakSet()
let expandedId = null
let currentRulingId = null
let lastIndex = 0

export function expandPendingRuling(rulingId) {
  if (rulingId) currentRulingId = rulingId
  expandedId = rulingId || '__first__'
}

function ensureKeydownBound(container) {
  if (boundContainers.has(container)) return
  boundContainers.add(container)
  container.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      const fn = submitters.get(container)
      if (typeof fn === 'function') {
        e.preventDefault?.()
        fn()
      }
    }
  })
}

export function renderRulingStrip(container, state, actions, opts = {}) {
  const pending = (state.rulings ?? []).filter(r => r.status === 'pending')
  if (pending.length === 0) {
    container.hidden = true
    container.replaceChildren()
    expandedId = null
    currentRulingId = null
    lastIndex = 0
    submitters.set(container, null)
    return
  }

  let idx = currentRulingId ? pending.findIndex(r => r.id === currentRulingId) : -1
  if (idx === -1) idx = Math.min(Math.max(0, lastIndex), pending.length - 1)
  lastIndex = idx
  const ruling = pending[idx]
  currentRulingId = ruling.id

  if (expandedId === '__first__') expandedId = ruling.id
  const isOpen = expandedId === ruling.id

  const activeEl = document.activeElement
  const hadFocus = activeEl && container.contains(activeEl) && activeEl.dataset?.stripNote === ruling.id
    ? { start: activeEl.selectionStart, end: activeEl.selectionEnd }
    : null

  container.hidden = false
  container.replaceChildren()
  ensureKeydownBound(container)

  const errSlot = el('div', { className: 'inline-banner banner-error', hidden: true })
  const allBtns = []
  let submitting = false
  const submit = async (decision, selectedOptionId) => {
    if (submitting) return
    submitting = true
    for (const b of allBtns) b.disabled = true
    errSlot.hidden = true
    try {
      const note = (notes.get(ruling.id) ?? '').trim()
      const falseBlock = decision === 'approve' && ruling.kind === 'tool_approval' && Boolean(falseBlocks.get(ruling.id))
      await actions.resolveRuling(ruling.id, {
        decision,
        ...(selectedOptionId ? { selectedOptionId } : {}),
        ...(note ? { note } : {}),
        ...(falseBlock ? { falseBlock: true } : {}),
      })
      notes.delete(ruling.id)
      falseBlocks.delete(ruling.id)
      if (expandedId === ruling.id) expandedId = null
      if (currentRulingId === ruling.id) currentRulingId = null
    } catch (err) {
      submitting = false
      errSlot.textContent = err instanceof Error ? err.message : String(err)
      errSlot.hidden = false
      for (const b of allBtns) b.disabled = false
    }
  }

  const isAsk = ruling.kind === 'secretary_ask' && Array.isArray(ruling.options) && ruling.options.length > 0
  const primaryOpt = isAsk ? (ruling.options.find(o => o.recommended) ?? ruling.options[0]) : null
  submitters.set(container, () => { void submit('approve', primaryOpt ? primaryOpt.id : 'approve') })

  const primaryBtn = el('button', {
    className: 'btn btn-brass btn-xs',
    type: 'button',
    dataset: { action: 'approve', rulingId: ruling.id },
    onClick: () => { void submit('approve', primaryOpt ? primaryOpt.id : 'approve') },
  }, primaryOpt ? primaryOpt.label : '允许本次')
  allBtns.push(primaryBtn)

  const rejectBtn = el('button', {
    className: 'btn btn-danger-ghost btn-xs',
    type: 'button',
    dataset: { action: 'reject', rulingId: ruling.id },
    onClick: () => { void submit('reject', isAsk ? undefined : 'reject') },
  }, isAsk ? '暂不采纳' : '拒绝')
  allBtns.push(rejectBtn)

  const moreBtn = el('button', {
    className: 'btn btn-ghost btn-xs',
    type: 'button',
    dataset: { action: 'toggle-note', rulingId: ruling.id },
    onClick: () => {
      expandedId = isOpen ? null : ruling.id
      renderRulingStrip(container, state, actions, opts)
    },
  }, isOpen ? '收起' : (isAsk && ruling.options.length > 1 ? '更多选项' : '附言'))

  const pager = pending.length > 1
    ? el('div', { className: 'ruling-pager' },
        el('button', {
          className: 'btn btn-ghost btn-xs',
          type: 'button',
          disabled: idx === 0,
          dataset: { action: 'prev-ruling' },
          onClick: () => {
            if (idx > 0) {
              lastIndex = idx - 1
              currentRulingId = pending[lastIndex].id
              renderRulingStrip(container, state, actions, opts)
            }
          },
        }, '<'),
        el('span', { className: 'ruling-pager-count mono' }, `${idx + 1}/${pending.length}`),
        el('button', {
          className: 'btn btn-ghost btn-xs',
          type: 'button',
          disabled: idx === pending.length - 1,
          dataset: { action: 'next-ruling' },
          onClick: () => {
            if (idx < pending.length - 1) {
              lastIndex = idx + 1
              currentRulingId = pending[lastIndex].id
              renderRulingStrip(container, state, actions, opts)
            }
          },
        }, '>'),
      )
    : null

  const openTaskFn = opts?.onOpenTask ?? actions?.onOpenTask ?? actions?.openTaskTrace
  const taskBtn = ruling.taskId && typeof openTaskFn === 'function'
    ? el('button', {
        className: 'btn btn-ghost btn-xs',
        type: 'button',
        dataset: { action: 'open-task', taskId: ruling.taskId },
        onClick: () => openTaskFn(ruling.taskId),
      }, '查看任务')
    : null

  const bar = el('div', { className: 'ruling-bar', dataset: { rulingId: ruling.id } },
    el('div', { className: 'ruling-bar-left' },
      el('span', { className: 'ruling-tag' }, pending.length > 1 ? `待拍板 (${pending.length})` : '待拍板'),
      el('span', { className: 'ruling-summary', title: ruling.question }, ruling.question),
    ),
    el('div', { className: 'ruling-bar-actions' }, pager, taskBtn, primaryBtn, rejectBtn, moreBtn),
  )
  container.append(bar)

  const isToolApproval = ruling.kind === 'tool_approval'
  const falseBlockToggle = isToolApproval ? el('label', { className: 'check-inline ruling-false-block' },
    el('input', {
      id: 'ruling-false-block', type: 'checkbox', checked: Boolean(falseBlocks.get(ruling.id)),
      onChange: e => { falseBlocks.set(ruling.id, Boolean(e.target.checked)) },
    }), '允许并标记为误拦') : null
  const metaParts = [
    ruling.workspaceId ? el('span', { className: 'ruling-meta-ws mono' }, ruling.workspaceId) : null,
    ruling.toolName ? el('span', { className: 'ruling-meta-tool mono' }, ruling.toolName) : null,
    typeof ruling.rawScore === 'number' ? el('span', { className: 'ruling-meta-score mono' }, `风险 ${ruling.rawScore.toFixed(2)}`) : null,
    falseBlockToggle,
  ].filter(Boolean)

  if (metaParts.length > 0 || ruling.inputSummary || ruling.reason) {
    container.append(el('div', { className: 'ruling-context' },
      metaParts.length > 0 ? el('div', { className: 'ruling-meta-row' }, ...metaParts) : null,
      ruling.inputSummary ? el('code', { className: 'ruling-input mono' }, ruling.inputSummary) : null,
      ruling.reason ? el('div', { className: 'ruling-why' }, ruling.reason) : null,
    ))
  }

  if (isOpen) {
    const noteInput = el('input', {
      className: 'ruling-note',
      type: 'text',
      placeholder: '可选附言（补充指示或拒绝理由，⌘Enter 批准）',
      value: notes.get(ruling.id) ?? '',
      dataset: { stripNote: ruling.id },
      onInput: e => { notes.set(ruling.id, e.target.value) },
    })

    const extraOpts = isAsk
      ? ruling.options.filter(o => o.id !== primaryOpt?.id).map((opt) => {
          const b = el('button', {
            className: 'btn btn-sm',
            type: 'button',
            title: opt.consequence || '',
            onClick: () => { void submit('approve', opt.id) },
          }, opt.label)
          allBtns.push(b)
          return b
        })
      : []

    container.append(el('div', { className: 'ruling-expand' },
      el('div', { className: 'ruling-note-row' }, noteInput, ...extraOpts),
      errSlot,
    ))
    if (hadFocus) {
      noteInput.focus({ preventScroll: true })
      if (typeof hadFocus.start === 'number') noteInput.setSelectionRange(hadFocus.start, hadFocus.end ?? hadFocus.start)
    }
  } else {
    container.append(errSlot)
  }
}
