/** 输入框上方单行「待拍板」行动条：无待办自动隐藏，有待办就地一键批/拒或展开写附言。 */
import { el } from './api.js'

const notes = new Map()
let expandedId = null

export function expandPendingRuling(rulingId) {
  expandedId = rulingId || '__first__'
}

export function renderRulingStrip(container, state, actions) {
  const pending = (state.rulings ?? []).filter(r => r.status === 'pending')
  if (pending.length === 0) {
    container.hidden = true
    container.replaceChildren()
    expandedId = null
    return
  }

  const ruling = pending[0]
  if (expandedId === '__first__') expandedId = ruling.id
  const isOpen = expandedId === ruling.id

  const activeEl = document.activeElement
  const hadFocus = activeEl && container.contains(activeEl) && activeEl.dataset?.stripNote === ruling.id
    ? { start: activeEl.selectionStart, end: activeEl.selectionEnd }
    : null

  container.hidden = false
  container.replaceChildren()

  const errSlot = el('div', { className: 'inline-banner banner-error', hidden: true })
  const allBtns = []
  const submit = async (decision, selectedOptionId) => {
    for (const b of allBtns) b.disabled = true
    errSlot.hidden = true
    try {
      const note = (notes.get(ruling.id) ?? '').trim()
      await actions.resolveRuling(ruling.id, {
        decision,
        ...(selectedOptionId ? { selectedOptionId } : {}),
        ...(note ? { note } : {}),
      })
      notes.delete(ruling.id)
      if (expandedId === ruling.id) expandedId = null
    } catch (err) {
      errSlot.textContent = err instanceof Error ? err.message : String(err)
      errSlot.hidden = false
      for (const b of allBtns) b.disabled = false
    }
  }

  const isAsk = ruling.kind === 'secretary_ask' && Array.isArray(ruling.options) && ruling.options.length > 0
  const primaryOpt = isAsk ? (ruling.options.find(o => o.recommended) ?? ruling.options[0]) : null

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
    onClick: () => {
      expandedId = isOpen ? null : ruling.id
      renderRulingStrip(container, state, actions)
    },
  }, isOpen ? '收起' : (isAsk && ruling.options.length > 1 ? '更多选项' : '附言'))

  const bar = el('div', { className: 'ruling-bar', dataset: { rulingId: ruling.id } },
    el('div', { className: 'ruling-bar-left' },
      el('span', { className: 'ruling-tag' }, pending.length > 1 ? `待拍板 (${pending.length})` : '待拍板'),
      el('span', { className: 'ruling-summary', title: ruling.question }, ruling.question),
    ),
    el('div', { className: 'ruling-bar-actions' }, primaryBtn, rejectBtn, moreBtn),
  )
  container.append(bar)

  if (isOpen) {
    const meta = [
      ruling.toolName || '',
      typeof ruling.rawScore === 'number' ? `风险 ${ruling.rawScore.toFixed(2)}` : '',
      ruling.reason || '',
    ].filter(Boolean).join(' · ')

    const noteInput = el('input', {
      className: 'ruling-note',
      type: 'text',
      placeholder: '可选附言（补充指示或拒绝理由）',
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

    const expand = el('div', { className: 'ruling-expand' },
      meta ? el('div', { className: 'ruling-why' }, meta) : null,
      el('div', { className: 'ruling-note-row' }, noteInput, ...extraOpts),
      errSlot,
    )
    container.append(expand)
    if (hadFocus) {
      noteInput.focus({ preventScroll: true })
      if (typeof hadFocus.start === 'number') noteInput.setSelectionRange(hadFocus.start, hadFocus.end ?? hadFocus.start)
    }
  } else {
    container.append(errSlot)
  }
}
