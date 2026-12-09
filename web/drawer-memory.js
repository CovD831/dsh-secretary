/** 抽屉 Tab 3：长期记忆治理（M1-M4 查看与撤销、M6 待确认项处理、一键做梦巩固与即时召回检索）。 */
import { api, el, formatTime } from './api.js'

const LAYER_LABELS = { m1: 'M1 事实', m2: 'M2 偏好', m3: 'M3 工作区', m4: 'M4 规律' }
const ui = {
  lastFetch: 0,
  layerFilter: 'all',
  includeInvalidated: false,
  dreamBusy: false,
  banner: null,
  confirmEntryId: null,
  confirmRevertHash: null,
  historyOpen: false,
  recallQuery: '',
  recallResult: null,
}

async function refreshRecallIfActive() {
  const q = ui.recallQuery.trim()
  if (!q || !ui.recallResult) return
  try { ui.recallResult = await api.memoryRecall(q) } catch (err) { ui.recallResult = { error: err.message } }
}

async function refreshMemory(state, rerender, withRecall = false) {
  ui.lastFetch = Date.now()
  try {
    const [mem, metrics, history] = await Promise.all([
      api.memoryList(ui.includeInvalidated),
      api.memoryMetrics?.().catch(() => null) ?? Promise.resolve(null),
      api.memoryHistory?.(15).catch(() => null) ?? Promise.resolve(null),
      withRecall ? refreshRecallIfActive() : Promise.resolve(),
    ])
    state.memoryData = mem
    if (metrics !== null) state.memoryMetrics = metrics
    if (history !== null) state.memoryHistory = history
  } catch (err) { ui.banner = { kind: 'error', text: `读取记忆失败：${err.message}` } }
  rerender()
}

function renderBelievabilityStrip(state) {
  const m = state.memoryMetrics
  const rateText = typeof m?.repeatQuestionRate === 'number'
    ? `${(m.repeatQuestionRate * 100).toFixed(1)}%`
    : '—'
  const rateSub = typeof m?.totalQuestions === 'number'
    ? `${m.repeatQuestions ?? 0}/${m.totalQuestions} (${m.windowDays ?? 7}d)`
    : '等待会话样本'
  const falseText = typeof m?.falseRecallCount === 'number' ? String(m.falseRecallCount) : '—'
  const corrText = typeof m?.weeklyCorrectedMemories === 'number' ? String(m.weeklyCorrectedMemories) : '—'
  const card = (label, value, sub, cls = '') => el('div', { className: 'metric-card' },
    el('div', { className: 'metric-label' }, label),
    el('div', { className: `metric-value mono ${cls}` }, value),
    sub ? el('div', { className: 'muted mono' }, sub) : null,
  )
  return el('section', { className: 'drawer-section', dataset: { section: 'memory-metrics' } },
    el('div', { className: 'section-head' }, el('h2', null, '记忆可信度仪表')),
    el('div', { className: 'metric-strip' },
      card('重复提问率', rateText, rateSub),
      card('假回忆数', falseText, '被纠正/否定召回', (m?.falseRecallCount ?? 0) > 0 ? 'status-warn' : ''),
      card('近 7 天纠正', corrText, '撤销/修正记录'),
    ),
  )
}

function renderHistorySection(state, rerender) {
  const items = state.memoryHistory?.items ?? []
  const det = el('details', {
    className: 'details-box', open: ui.historyOpen, dataset: { memoryHistory: '1' },
    onToggle: e => { ui.historyOpen = Boolean(e.currentTarget.open) },
  }, el('summary', null, `记忆 Git 历史与一键回滚（git revert · ${items.length}）`))

  if (!state.memoryHistory) {
    det.append(el('div', { className: 'muted' }, '正在读取记忆 Git 提交历史…'))
  } else if (items.length === 0) {
    det.append(el('div', { className: 'muted' }, '暂无记忆 Git 提交记录。'))
  } else {
    const list = el('div', { className: 'row-list' })
    for (const c of items) {
      const confirming = ui.confirmRevertHash === c.hash
      const ctrl = !c.revertable
        ? [el('span', { className: 'status-text status-muted', dataset: { nonRevertable: c.shortHash || c.hash } }, '含 M0 不可回滚')]
        : (confirming ? [
            el('button', {
              className: 'btn btn-danger btn-sm', type: 'button', dataset: { confirmRevertCommit: c.hash },
              onClick: async () => {
                ui.confirmRevertHash = null
                try {
                  await api.revertMemoryCommit(c.hash, '老板在记忆治理面板回滚')
                  ui.banner = { kind: 'ok', text: `已通过 git revert 撤销 ${c.shortHash || c.hash}` }
                  await refreshMemory(state, rerender, true)
                } catch (err) {
                  ui.banner = { kind: 'error', text: `git revert 失败：${err.message}` }
                  rerender()
                }
              },
            }, '确认 git revert'),
            el('button', { className: 'btn btn-sm', type: 'button', onClick: () => { ui.confirmRevertHash = null; rerender() } }, '取消'),
          ] : [
            el('button', {
              className: 'btn btn-sm btn-ghost', type: 'button', dataset: { revertCommit: c.hash },
              onClick: () => { ui.confirmRevertHash = c.hash; rerender() },
            }, '撤销此提交'),
          ])
      list.append(el('article', { className: 'list-row', dataset: { commitHash: c.hash } },
        el('div', { className: 'row-between' },
          el('span', { className: 'meta-line' },
            el('strong', { className: 'mono' }, c.shortHash || c.hash?.slice(0, 7)),
            el('span', null, c.subject || '(无提交说明)'),
            c.at ? el('span', null, formatTime(c.at)) : null,
          ),
          el('div', { className: 'card-actions' }, ...ctrl),
        ),
        c.files?.length ? el('div', { className: 'muted mono' }, c.files.join(', ')) : null,
      ))
    }
    det.append(list)
  }
  return el('section', { className: 'drawer-section' }, det)
}

function renderDreamSection(state, rerender) {
  const dreamer = state.memoryData?.dreamer
  const last = dreamer?.lastReport
  const statusLine = !dreamer
    ? '正在读取记忆与做梦状态…'
    : (dreamer.running
      ? '自动做梦巩固进行中…'
      : (last ? `上次巩固（${last.status}）：提炼 ${last.extracted} 条，准入 ${last.accepted} 条` : '当前空闲，将在会话闲置时或点击右侧按钮巩固长期记忆。'))

  const dreamBtn = el('button', {
    className: 'btn btn-primary btn-sm', id: 'btn-memory-dream', type: 'button', disabled: ui.dreamBusy,
    onClick: async () => {
      ui.dreamBusy = true; ui.banner = { kind: 'info', text: '正在从历史会话提炼并校验长期记忆…' }; rerender()
      try {
        const res = await api.memoryDream({ force: true })
        if (state.memoryData?.dreamer) {
          state.memoryData.dreamer.running = false
          if (res.report) state.memoryData.dreamer.lastReport = res.report
        }
        ui.banner = res.skipped
          ? { kind: 'info', text: res.reason || '当前没有新增会话需要巩固' }
          : { kind: 'ok', text: `做梦完成（${res.report?.status}）：提炼 ${res.report?.extracted ?? 0} 条，准入 ${res.report?.accepted ?? 0} 条` }
        await refreshMemory(state, rerender)
      } catch (err) { ui.banner = { kind: 'error', text: `做梦失败：${err.message}` } }
      ui.dreamBusy = false; rerender()
    },
  }, ui.dreamBusy ? '巩固中…' : '立即做梦巩固')

  const showInv = el('label', { className: 'check-inline' },
    el('input', {
      type: 'checkbox', checked: ui.includeInvalidated,
      onChange: e => { ui.includeInvalidated = Boolean(e.target.checked); void refreshMemory(state, rerender) },
    }),
    '显示已撤销条目',
  )

  return el('section', { className: 'drawer-section' },
    el('div', { className: 'section-head' }, el('h2', null, '自动做梦与巩固'), dreamBtn),
    el('div', { className: 'muted' }, statusLine),
    el('div', { className: 'row-between' }, showInv, el('button', { className: 'btn btn-sm', type: 'button', onClick: () => { void refreshMemory(state, rerender) } }, '刷新')),
    ui.banner ? el('div', { className: `inline-banner banner-${ui.banner.kind}` }, ui.banner.text) : null,
  )
}

function renderRecallSection(rerender) {
  const qIn = el('input', {
    className: 'input', id: 'memory-recall-input', placeholder: '输入关键词测试秘书召回效果',
    value: ui.recallQuery, onInput: e => { ui.recallQuery = e.target.value },
    onKeydown: e => { if (e.key === 'Enter') void runRecall() },
  })
  const runRecall = async () => {
    const q = ui.recallQuery.trim()
    if (!q) { ui.recallResult = null; rerender(); return }
    try { ui.recallResult = await api.memoryRecall(q) }
    catch (err) { ui.recallResult = { error: err.message } }
    rerender()
  }
  const sec = el('section', { className: 'drawer-section' },
    el('div', { className: 'section-head' }, el('h2', null, '即时召回测试')),
    el('div', { className: 'composer-box' }, qIn, el('button', { className: 'btn btn-sm', id: 'btn-memory-recall', type: 'button', onClick: () => { void runRecall() } }, '检索')),
  )
  if (ui.recallResult?.error) {
    sec.append(el('div', { className: 'inline-banner banner-error' }, ui.recallResult.error))
  } else if (ui.recallResult) {
    const entries = ui.recallResult.entries ?? []
    const hits = ui.recallResult.transcriptHits ?? []
    const assembled = (ui.recallResult.text ?? '').trim()
    const { triggeredEntries, residentEntries, retrievedEntries } = ui.recallResult
    const hasBreakdown = Boolean(triggeredEntries || residentEntries || retrievedEntries)
    const breakdown = hasBreakdown
      ? `（常驻 ${residentEntries?.length ?? 0} / 触发 ${triggeredEntries?.length ?? 0} / 检索 ${retrievedEntries?.length ?? 0}）`
      : ''
    sec.append(el('div', { className: 'muted' }, `匹配 ${entries.length} 条${breakdown} · 对话片段 ${hits.length} 条${assembled && entries.length === 0 && !hasBreakdown ? '（常驻记忆已直接注入）' : ''}`))
    if (entries.length) {
      sec.append(el('div', { className: 'row-list' }, ...entries.slice(0, 8).map(e => el('div', { className: 'list-row' },
        el('div', null, e.statement),
        el('div', { className: 'meta-line' }, `${e.scope || 'global'} · ${e.id || ''}`),
      ))))
    }
    if (assembled) {
      sec.append(el('details', { className: 'details-box', open: entries.length === 0 },
        el('summary', null, '查看实际注入给秘书的记忆片段'),
        el('pre', { className: 'diff-block' }, assembled),
      ))
    }
  }
  return sec
}

function renderAttentionSection(state, rerender) {
  const items = (state.memoryData?.attention ?? []).filter(a => a.status === 'open' || a.status === 'pending')
  if (items.length === 0) return null
  const list = el('div', { className: 'row-list' })
  for (const item of items) {
    list.append(el('article', { className: 'list-row' },
      el('div', null, item.summary || item.statement || item.id),
      el('div', { className: 'card-actions' },
        el('button', {
          className: 'btn btn-ok btn-sm', type: 'button',
          onClick: async () => { await api.memoryAttention(item.id, 'approve'); await refreshMemory(state, rerender) },
        }, '确认'),
        el('button', {
          className: 'btn btn-sm', type: 'button',
          onClick: async () => { await api.memoryAttention(item.id, 'dismiss'); await refreshMemory(state, rerender) },
        }, '忽略'),
      ),
    ))
  }
  return el('section', { className: 'drawer-section' }, el('div', { className: 'section-head' }, el('h2', null, `待确认事项 M6（${items.length}）`)), list)
}

function renderEntriesSection(state, rerender) {
  const all = state.memoryData?.entries ?? []
  const filtered = ui.layerFilter === 'all' ? all : all.filter(e => e.layer === ui.layerFilter)
  const tabs = el('div', { className: 'segmented', role: 'tablist' }, ...[
    ['all', `全部 ${all.length}`], ['m2', 'M2 偏好'], ['m1', 'M1 事实'], ['m3', 'M3 工作区'], ['m4', 'M4 规律'],
  ].map(([k, label]) => el('button', {
    className: `seg-btn${ui.layerFilter === k ? ' active' : ''}`, type: 'button', role: 'tab',
    onClick: () => { ui.layerFilter = k; rerender() },
  }, label)))

  const sec = el('section', { className: 'drawer-section' },
    el('div', { className: 'section-head' }, el('h2', null, `持久化记忆条目（${filtered.length}）`)),
    tabs,
  )
  if (filtered.length === 0) {
    sec.append(el('div', { className: 'muted' }, '当前层级尚无记忆条目。对话中告知你的长期偏好，或点击上方「立即做梦巩固」会自动沉淀。'))
    return sec
  }

  const list = el('div', { className: 'row-list' })
  for (const e of filtered) {
    const invalidated = Boolean(e.invalidatedBy)
    const confirming = ui.confirmEntryId === e.id
    const actions = invalidated
      ? [el('span', { className: 'status-text status-muted' }, '已撤销')]
      : (confirming ? [
          el('button', {
            className: 'btn btn-danger btn-sm', type: 'button', dataset: { confirmTombstone: e.id },
            onClick: async () => {
              ui.confirmEntryId = null
              try {
                await api.memoryTombstone({ entryId: e.id, reason: '老板在记忆治理面板撤销' })
                ui.banner = { kind: 'ok', text: `已撤销记忆条目 ${e.id}` }
                await refreshMemory(state, rerender, true)
              } catch (err) { ui.banner = { kind: 'error', text: `撤销失败：${err.message}` }; rerender() }
            },
          }, '确认撤销'),
          el('button', { className: 'btn btn-sm', type: 'button', onClick: () => { ui.confirmEntryId = null; rerender() } }, '取消'),
        ] : [
          el('button', { className: 'btn btn-sm btn-ghost', type: 'button', dataset: { tombstone: e.id }, onClick: () => { ui.confirmEntryId = e.id; rerender() } }, '撤销'),
        ])

    list.append(el('article', { className: 'list-row', dataset: { memoryEntry: e.id } },
      el('div', { className: 'row-between' },
        el('span', { className: 'meta-line' },
          el('strong', null, LAYER_LABELS[e.layer] ?? e.layer),
          e.resident ? el('span', { className: 'status-text status-accent' }, '常驻注入') : null,
          el('span', null, e.scope || 'global'),
          e.observedAt ? el('span', null, formatTime(e.observedAt)) : null,
        ),
        el('div', { className: 'card-actions' }, ...actions),
      ),
      el('div', null, e.statement),
      e.verbatimQuote ? el('div', { className: 'muted' }, `原话引证：「${e.verbatimQuote}」`) : null,
      invalidated && e.invalidationReason ? el('div', { className: 'muted' }, `撤销原因：${e.invalidationReason}`) : null,
    ))
  }
  sec.append(list)
  return sec
}

export function renderMemoryDrawer(container, state, _actions) {
  const rerender = () => renderMemoryDrawer(container, state, _actions)
  if (!state.memoryData || Date.now() - ui.lastFetch > 3000) void refreshMemory(state, rerender)
  const att = renderAttentionSection(state, rerender)
  container.replaceChildren(...[
    renderBelievabilityStrip(state),
    renderDreamSection(state, rerender),
    att,
    renderEntriesSection(state, rerender),
    renderHistorySection(state, rerender),
    renderRecallSection(rerender),
  ].filter(Boolean))
}
