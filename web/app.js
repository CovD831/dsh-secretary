/** Calm Atelier v3.1 前端协调根：主对话 + 右侧纯净工作室与子进程台 + 顶栏宽幅治理浮层 + 反强抢滚动条。 */
import { api, bindTwoStepConfirm, createConfirmController, el, EventStreamClient } from './api.js'
import { cancelStreamingBubbleUpdate, renderChatFeed, updateStreamingBubble } from './chat-feed.js'
import { StudioDioramaEngine } from './diorama-canvas.js'
import { projectLiveStudioState } from './diorama-plans.js'
import { renderMemoryDrawer } from './drawer-memory.js'
import { renderModulesDrawer } from './drawer-modules.js'
import { renderSettingsDrawer } from './drawer-settings.js'
import { renderTaskReportSheet, renderTasksDrawer, stopTasksElapsedTicker } from './drawer-tasks.js'
import { expandPendingRuling, renderRulingStrip } from './ruling-strip.js'

const APPROVAL_ORDER = ['smart-auto', 'always-ask', 'full-trust']
const APPROVAL_LABELS = { 'always-ask': '每次审批', 'smart-auto': '智能自动', 'full-trust': '完全信任' }
const CONN_LABELS = { connecting: '连接中', live: '已连接', reconnecting: '重连中', offline: '已断开' }
const HARNESS_LABELS = { claude: 'Claude', codex: 'Codex', dsh: 'DSH', opencode: 'OpenCode', agy: 'agy', gemini: 'Gemini' }
const THEME_KEY = 'dsh-secretary-theme'
const RAIL_KEY = 'dsh-secretary-rail'
const READ_TASKS_KEY = 'dsh-secretary-read-tasks'
const $ = (id) => document.getElementById(id)

function loadReadTaskIds() {
  try {
    const raw = JSON.parse(localStorage.getItem(READ_TASKS_KEY) || '[]')
    return new Set(Array.isArray(raw) ? raw.map(String) : [])
  } catch { return new Set() }
}

function saveReadTaskIds(set) {
  try { localStorage.setItem(READ_TASKS_KEY, JSON.stringify([...set].slice(-200))) } catch { /* ignore */ }
}

const dom = {
  connDot: $('conn-dot'), connLabel: $('conn-label'),
  badgeRulings: $('badge-rulings'), badgeTasks: $('badge-tasks'), badgeReports: $('badge-reports'),
  setupBanner: $('setup-banner'), btnOpenSetup: $('btn-open-setup'),
  feedScroll: $('feed-scroll'), feedList: $('feed-list'),
  newActivityPill: $('new-activity-pill'), workerDock: $('worker-dock'),
  chatError: $('chat-error'), rulingStrip: $('ruling-strip'),
  chatInput: $('chat-input'), chatSubmit: $('chat-submit'), chatAbort: $('chat-abort'),
  btnResetChat: $('btn-reset-chat'),
  metaModel: $('meta-model'), metaApproval: $('meta-approval'), metaWs: $('meta-ws'), metaRules: $('meta-rules'),
  routeModel: $('route-model'), routeApproval: $('route-approval'), routeWs: $('route-ws'), routeRules: $('route-rules'),
  studioRail: $('studio-rail'), cockpitSub: $('cockpit-sub'), drawerBody: $('drawer-body'),
  topSheetButtons: [...document.querySelectorAll('[data-sheet-tab]')],
  sheetBackdrop: $('sheet-backdrop'), sheetTabs: $('sheet-tabs'), sheetBody: $('sheet-body'), sheetClose: $('sheet-close'),
  sheetReportHead: $('sheet-report-head'), sheetReportTag: $('sheet-report-tag'),
  sheetReportTitle: $('sheet-report-title'), sheetReportMeta: $('sheet-report-meta'),
  sheetReportRead: $('sheet-report-read'),
  sheetPanelButtons: [...document.querySelectorAll('[data-sheet-panel]')],
  btnTheme: $('btn-theme'), themeLabel: $('theme-label'),
  btnToggleRail: $('btn-toggle-rail'), railBtnLabel: $('rail-btn-label'),
  collapsedStamp: $('collapsed-stamp'), collapsedPortrait: $('collapsed-portrait'), collapsedText: $('collapsed-text'),
  dioDot: $('dio-dot'), dioStat: $('dio-stat'), dioZ1: $('dio-z1'), dioZ2: $('dio-z2'), dioExpand: $('dio-expand'),
  dioCanvas: $('diorama-canvas'), dioTip: $('diorama-tip'), dioTipTitle: $('diorama-tip-title'), dioTipSub: $('diorama-tip-sub'),
  modalBackdrop: $('modal-backdrop'), modalCanvas: $('diorama-modal-canvas'),
  modalZ1: $('modal-z1'), modalZ2: $('modal-z2'), modalClose: $('modal-close'),
  modalTip: $('modal-tip'), modalTipTitle: $('modal-tip-title'), modalTipSub: $('modal-tip-sub'),
  btnCmdk: $('btn-cmdk'), cmdkBackdrop: $('cmdk-backdrop'), cmdkInput: $('cmdk-input'), cmdkList: $('cmdk-list'),
}

const state = {
  connStatus: 'connecting',
  theme: localStorage.getItem(THEME_KEY) === 'dark' ? 'dark' : 'light',
  railOpen: localStorage.getItem(RAIL_KEY) !== 'closed' && window.innerWidth > 960,
  sheetTab: null,
  reportTaskId: null,
  selectedTaskId: null,
  unreadDeliveryLabel: '',
  readTaskIds: loadReadTaskIds(),
  unreadTaskIds: new Set(),
  chatInFlight: false,
  streaming: null,
  feed: [],
  tasks: [],
  workItems: [],
  harnesses: [],
  taskTools: new Map(),
  rulings: [],
  settings: { approvalMode: 'smart-auto', briefingMode: 'receipt', models: {}, workspaces: [] },
  providers: [],
  providerPresets: [],
  modules: [],
  moduleDirs: [],
  ledger: null,
  proposals: null,
  evalCases: [],
  memoryData: null,
  studio: null,
}

const sheetRenderers = { modules: renderModulesDrawer, memory: renderMemoryDrawer, settings: renderSettingsDrawer }
const resetConfirm = createConfirmController()
const getActiveTasks = () => state.tasks.filter(t => t.status === 'running' || t.status === 'queued' || t.status === 'waiting_approval')

function isEditingInside(root) {
  const active = document.activeElement
  if (!active || !root.contains(active)) return false
  const tag = active.tagName
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || Boolean(active.isContentEditable)
}

function clearReportSheetMarkers() {
  delete dom.sheetBody.dataset.reportTaskId
  delete dom.sheetBody.dataset.reportBodySig
  delete dom.sheetBody.dataset.reportBriefSig
}

function showChatError(msg) {
  dom.chatError.textContent = msg || ''
  dom.chatError.hidden = !msg
}

function applyTheme(next) {
  state.theme = next
  document.documentElement.dataset.theme = next === 'dark' ? 'dark' : ''
  dom.themeLabel.textContent = next === 'dark' ? '暖宣纸' : '夜灯暗色'
  try { localStorage.setItem(THEME_KEY, next) } catch { /* ignore */ }
}

function renderWorkerDock() {
  const active = getActiveTasks()
  if (state.railOpen || active.length === 0) {
    dom.workerDock.hidden = true
    dom.workerDock.replaceChildren()
    return
  }
  const first = active[0]
  const liveTool = state.taskTools.get(first.id)
  const tag = (first.harness && HARNESS_LABELS[first.harness]) || (first.mode === 'readonly' ? '只读' : '编码')
  const toolNote = liveTool ? ` · ${liveTool.phase === 'start' ? '执行' : '完成'} ${liveTool.toolName}` : ''
  const extra = active.length > 1 ? ` 等 ${active.length} 个子进程` : ''
  dom.workerDock.hidden = false
  dom.workerDock.replaceChildren(
    el('div', { className: 'worker-dock-left' },
      el('span', { className: 'status-dot dot-ok' }),
      el('span', { className: 'harness-tag is-dsh' }, tag),
      el('span', { className: 'worker-dock-text' }, `${first.title || first.id}${extra}${toolNote}`),
    ),
    el('button', {
      className: 'btn btn-ghost btn-xs', type: 'button',
      onClick: () => { state.railOpen = true; syncRailVisibility(); renderRail() },
    }, '查看子进程台'),
  )
}

function renderActivityPill() {
  if (!state.unreadDeliveryLabel) {
    dom.newActivityPill.hidden = true
    return
  }
  dom.newActivityPill.hidden = false
  dom.newActivityPill.textContent = `${state.unreadDeliveryLabel} · 查看 ↓`
}

function syncRailVisibility() {
  dom.studioRail.hidden = !state.railOpen
  dom.collapsedStamp.hidden = state.railOpen
  dom.railBtnLabel.textContent = state.railOpen ? '收起工作室' : '展开工作室'
  dom.btnToggleRail.classList.toggle('active', state.railOpen)
  miniDiorama.setPaused(!state.railOpen)
  if (!state.railOpen) stopTasksElapsedTicker()
  renderWorkerDock()
  try { localStorage.setItem(RAIL_KEY, state.railOpen ? 'open' : 'closed') } catch { /* ignore */ }
}

function syncSheetVisibility() {
  const reportTask = state.reportTaskId ? state.tasks.find(t => t.id === state.reportTaskId) : null
  if (state.reportTaskId && !reportTask) state.reportTaskId = null
  const isReport = Boolean(reportTask)
  const open = Boolean(state.sheetTab || isReport)
  dom.sheetBackdrop.hidden = !open
  dom.sheetTabs.hidden = isReport
  dom.sheetReportHead.hidden = !isReport
  if (reportTask) {
    const isFailed = reportTask.status === 'failed'
    const tagBase = (reportTask.harness && HARNESS_LABELS[reportTask.harness]) || (reportTask.mode === 'readonly' ? '只读' : '编码')
    dom.sheetReportTag.className = `harness-tag ${isFailed ? 'is-err' : (reportTask.mode === 'readonly' ? 'is-dsh' : 'is-codex')}`
    dom.sheetReportTag.textContent = isFailed ? '失败' : tagBase
    dom.sheetReportTitle.textContent = reportTask.title || reportTask.id
    dom.sheetReportMeta.textContent = reportTask.id
    dom.sheetReportRead.hidden = !state.unreadTaskIds.has(reportTask.id)
  } else {
    dom.sheetReportRead.hidden = true
  }
  for (const btn of dom.topSheetButtons) btn.classList.toggle('active', !isReport && state.sheetTab === btn.dataset.sheetTab)
  for (const btn of dom.sheetPanelButtons) {
    const active = !isReport && state.sheetTab === btn.dataset.sheetPanel
    btn.classList.toggle('active', active)
    btn.setAttribute('aria-selected', active ? 'true' : 'false')
  }
}

function syncStudioProjection() {
  const studio = projectLiveStudioState(state)
  state.studio = studio
  miniDiorama.setSnapshot(studio)
  modalDiorama.setSnapshot(studio)

  const summary = studio.pendingCount > 0
    ? `${studio.activeCount} 运行 · ${studio.pendingCount} 待拍板`
    : studio.activeCount > 0
      ? `${studio.activeCount} 工位推进中`
      : studio.unmergedCount > 0
        ? `${studio.unmergedCount} 项待合并`
        : '全员待命'

  dom.dioStat.textContent = summary
  dom.dioDot.className = `status-dot ${studio.pendingCount > 0 ? 'dot-warn' : 'dot-ok'}`
  dom.cockpitSub.textContent = summary
  dom.collapsedPortrait.src = studio.portrait
  dom.collapsedText.textContent = summary
}

function renderChrome() {
  dom.connDot.className = `status-dot ${state.connStatus === 'live' ? 'dot-ok' : state.connStatus === 'offline' ? 'dot-err' : 'dot-warn'}`
  dom.connLabel.textContent = CONN_LABELS[state.connStatus] ?? state.connStatus

  const pendingRulings = state.rulings.filter(r => r.status === 'pending').length
  dom.badgeRulings.hidden = pendingRulings === 0
  dom.badgeRulings.textContent = `待裁 ${pendingRulings}`

  const activeTasks = getActiveTasks().length
  dom.badgeTasks.hidden = activeTasks === 0
  dom.badgeTasks.textContent = `运行中 ${activeTasks}`

  const unreadReports = state.tasks.filter(t => state.unreadTaskIds.has(t.id) && (t.status === 'completed' || t.status === 'failed')).length
  dom.badgeReports.hidden = unreadReports === 0
  dom.badgeReports.textContent = `新汇报 ${unreadReports}`

  dom.setupBanner.hidden = state.providers.length > 0
  dom.chatSubmit.hidden = state.chatInFlight
  dom.chatAbort.hidden = !state.chatInFlight
  dom.btnResetChat.disabled = state.chatInFlight
  if (state.chatInFlight) resetConfirm.disarm('reset-chat')

  const secModel = state.settings.models?.secretary
  const fallback = state.providers[0]
  dom.metaModel.textContent = secModel ? secModel.model : (fallback?.models?.[0]?.id ?? '未配置')
  dom.metaApproval.textContent = APPROVAL_LABELS[state.settings.approvalMode] ?? state.settings.approvalMode
  dom.metaWs.textContent = String(state.settings.workspaces?.length ?? 0)
  dom.metaRules.textContent = String(state.modules.filter(m => m.stage === 'active' || m.stage === 'enforce').length)

  syncSheetVisibility()
  syncStudioProjection()
  renderWorkerDock()
  renderActivityPill()
}

function renderFeedOnly(opts = {}) {
  renderChrome()
  renderRulingStrip(dom.rulingStrip, state, feedActions)
  return renderChatFeed(dom.feedList, state, feedActions, opts)
}

function renderRail(opts = {}) {
  renderChrome()
  if (!state.railOpen) return
  if (opts.preserveFocus && document.activeElement && dom.drawerBody.contains(document.activeElement)) return
  renderTasksDrawer(dom.drawerBody, state, appActions)
}

function renderSheet(opts = {}) {
  syncSheetVisibility()
  if (state.reportTaskId) {
    if (opts.onlyTab && opts.onlyTab !== 'report') return
    if (opts.preserveFocus && isEditingInside(dom.sheetBody)) return
    const task = state.tasks.find(t => t.id === state.reportTaskId)
    if (task) renderTaskReportSheet(dom.sheetBody, task, state, appActions)
    return
  }
  if (!state.sheetTab) return
  if (opts.onlyTab && state.sheetTab !== opts.onlyTab) return
  if (opts.preserveFocus && document.activeElement && dom.sheetBody.contains(document.activeElement)) return
  clearReportSheetMarkers()
  sheetRenderers[state.sheetTab]?.(dom.sheetBody, state, appActions)
}

function renderAll(opts = {}) {
  renderFeedOnly({ scrollPolicy: opts.scrollPolicy ?? 'auto' })
  if (!opts.onlyTab || opts.onlyTab === 'tasks') renderRail({ preserveFocus: opts.preserveFocus })
  if (!opts.onlyTab || opts.onlyTab !== 'tasks') renderSheet({ onlyTab: opts.onlyTab, preserveFocus: opts.preserveFocus })
}

function upsertById(list, item) {
  const idx = list.findIndex(x => x.id === item.id)
  if (idx >= 0) list[idx] = { ...list[idx], ...item }
  else list.push(item)
}

function isUserTyping() {
  return document.activeElement === dom.chatInput && dom.chatInput.value.trim().length > 0
}

function handleStreamEvent(ev) {
  const { type, data } = ev
  if (!data || typeof data !== 'object') return
  if (type === 'chat.started') {
    const src = data.source === 'briefing' ? 'briefing' : 'boss'
    if (src === 'boss') state.chatInFlight = true
    state.streaming = { attemptId: data.attemptId, text: '', source: src }
    renderFeedOnly({ scrollPolicy: src === 'boss' ? 'force' : 'auto' })
  } else if (type === 'chat.delta') {
    const src = data.source === 'briefing' ? 'briefing' : 'boss'
    if (src === 'boss') state.chatInFlight = true
    const hadBubble = Boolean(state.streaming && dom.feedList.querySelector('[data-streaming="true"]'))
    if (!state.streaming || state.streaming.attemptId !== data.attemptId) {
      state.streaming = { attemptId: data.attemptId, text: '', source: src }
    }
    state.streaming.retryNotice = ''
    state.streaming.text += String(data.delta ?? '')
    if (!hadBubble) {
      renderFeedOnly({ scrollPolicy: 'auto' })
    } else {
      updateStreamingBubble(dom.feedList, state.streaming.text, {
        source: state.streaming.source,
        onFallback: () => renderFeedOnly({ scrollPolicy: 'auto' }),
      })
    }
  } else if (type === 'chat.retry') {
    const src = data.source === 'briefing' ? 'briefing' : 'boss'
    if (src === 'boss') state.chatInFlight = true
    const hadBubble = Boolean(state.streaming && dom.feedList.querySelector('[data-streaming="true"]'))
    if (!state.streaming || (data.attemptId && state.streaming.attemptId !== data.attemptId)) {
      state.streaming = { attemptId: data.attemptId, text: '', source: src }
    }
    const reasonText = data.reason === 'hallucinated_dispatch'
      ? '正在核实工具执行并补充回复…'
      : '上游流波动，正在自动重试…'
    state.streaming.retryNotice = reasonText
    if (!hadBubble) {
      renderFeedOnly({ scrollPolicy: 'auto' })
    } else {
      updateStreamingBubble(dom.feedList, state.streaming.text, {
        source: state.streaming.source,
        placeholder: reasonText,
        authorLabel: '秘书 · 重试中',
        onFallback: () => renderFeedOnly({ scrollPolicy: 'auto' }),
      })
    }
  } else if (type === 'chat.aborted' || type === 'chat.error') {
    cancelStreamingBubbleUpdate(dom.feedList)
    if (data.source !== 'briefing') state.chatInFlight = false
    if (!data.attemptId || state.streaming?.attemptId === data.attemptId) state.streaming = null
    if (type === 'chat.error' && data.error) showChatError(`对话出错：${data.error}`)
    renderFeedOnly({ scrollPolicy: 'preserve' })
  } else if (type === 'feed.appended') {
    const isNew = !state.feed.some(f => f.id === data.id)
    if (isNew) state.feed.push(data)
    const isAsyncDelivery = data.kind === 'delivery'
    if (data.kind === 'message' && (data.role === 'secretary' || data.role === 'system')) {
      cancelStreamingBubbleUpdate(dom.feedList)
      if (!data.meta?.briefing && !data.meta?.rulingFollowup) state.chatInFlight = false
      if (!state.streaming || !data.meta?.attemptId || state.streaming.attemptId === data.meta.attemptId) state.streaming = null
      if (data.role === 'secretary') void syncModulesQuietly()
    }
    const policy = isAsyncDelivery
      ? 'preserve'
      : (data.role === 'boss' ? 'force' : 'auto')
    const res = renderFeedOnly({ scrollPolicy: policy })
    if (isNew && isAsyncDelivery && !res.scrolledToBottom) {
      const title = (data.meta && typeof data.meta === 'object' && data.meta.title) ? String(data.meta.title) : '后台任务'
      state.unreadDeliveryLabel = `新交付：${title}`
      renderActivityPill()
    }
  } else if (type === 'task.started' || type === 'task.completed' || type === 'task.failed' || type === 'task.cancelled') {
    upsertById(state.tasks, data)
    if (type !== 'task.started') state.taskTools.delete(data.id)
    if (type === 'task.completed' || type === 'task.failed') {
      state.readTaskIds.delete(data.id)
      state.unreadTaskIds.add(data.id)
      saveReadTaskIds(state.readTaskIds)
    }
    renderRail({ preserveFocus: true })
    if (state.reportTaskId === data.id) renderSheet({ onlyTab: 'report', preserveFocus: true })
  } else if (type === 'task.updated') {
    upsertById(state.tasks, data)
    renderRail({ preserveFocus: true })
    if (state.reportTaskId === data.id) renderSheet({ onlyTab: 'report', preserveFocus: true })
  } else if (type === 'task.tool') {
    state.taskTools.set(data.id, data)
    renderRail({ preserveFocus: true })
  } else if (type === 'task.phase') {
    const idx = state.tasks.findIndex(t => t.id === data.id)
    if (idx >= 0) {
      state.tasks[idx] = { ...state.tasks[idx], phase: data.phase }
      renderRail({ preserveFocus: true })
      if (state.reportTaskId === data.id) renderSheet({ onlyTab: 'report', preserveFocus: true })
    }
  } else if (type === 'task.usage') {
    const idx = state.tasks.findIndex(t => t.id === data.id)
    if (idx >= 0) {
      state.tasks[idx] = {
        ...state.tasks[idx],
        ...(data.tokens ? { tokens: data.tokens } : {}),
        ...(data.costTotal !== undefined ? { costTotal: data.costTotal } : {}),
      }
      renderRail({ preserveFocus: true })
      if (state.reportTaskId === data.id) renderSheet({ onlyTab: 'report', preserveFocus: true })
    }
  } else if (type === 'workitem.updated') {
    upsertById(state.workItems, data)
    renderRail({ preserveFocus: true })
  } else if (type === 'ruling.queued' || type === 'ruling.decided' || type === 'ruling.cancelled') {
    upsertById(state.rulings, data)
    renderFeedOnly({ scrollPolicy: 'preserve' })
  } else if (type === 'settings.updated') {
    const prevHarnesses = state.settings?.harnesses
    state.settings = data
    renderChrome()
    renderSheet({ onlyTab: 'settings', preserveFocus: true })
    if (JSON.stringify(prevHarnesses) !== JSON.stringify(data?.harnesses)) {
      syncHarnessesInBackground(false)
    }
  }
}

async function syncModulesQuietly() {
  try {
    const mods = await api.modules()
    state.modules = mods.items ?? state.modules
    state.moduleDirs = mods.moduleDirs ?? state.moduleDirs
    renderChrome()
    if (state.sheetTab === 'modules') renderSheet({ onlyTab: 'modules', preserveFocus: true })
  } catch { /* ignore background sync error */ }
}

function syncHarnessesInBackground(refresh = false) {
  void api.harnesses(refresh).then(r => {
    state.harnesses = r.items ?? []
    if (state.sheetTab === 'settings') renderSheet({ onlyTab: 'settings', preserveFocus: true })
    if (state.railOpen) renderRail({ preserveFocus: true })
  }).catch(() => undefined)
}

async function refreshSnapshot() {
  const [health, feed, tasks, rulings, settings, providers, mods, presets, workItems] = await Promise.all([
    api.health(), api.feed(120), api.tasks(), api.rulings(), api.settings(), api.providers(), api.modules(),
    api.providerPresets().catch(() => ({ items: [] })),
    api.workItems().catch(() => ({ items: [] })),
  ])
  state.chatInFlight = Boolean(health.chatInFlight)
  state.feed = feed.items ?? []
  state.tasks = tasks.items ?? []
  // 首次加载或刷新时，若最新一条已完工/失败任务尚未标「已阅」，自动放入右侧待阅汇报区，确保开屏即见最新结果
  const latestDone = [...state.tasks].reverse().find(t => t.status === 'completed' || t.status === 'failed')
  if (latestDone && !state.readTaskIds.has(latestDone.id)) {
    const endedMs = Date.parse(latestDone.endedAt || latestDone.createdAt || '')
    if (!Number.isFinite(endedMs) || Date.now() - endedMs < 24 * 60 * 60 * 1000) {
      state.unreadTaskIds.add(latestDone.id)
    }
  }
  state.workItems = workItems.items ?? []
  state.rulings = rulings.items ?? []
  state.settings = settings
  state.providers = providers.items ?? []
  state.providerPresets = presets.items ?? []
  state.modules = mods.items ?? []
  state.moduleDirs = mods.moduleDirs ?? []
  return Number(feed.latestSeq ?? health.latestSeq ?? 0)
}

async function sendChat() {
  const text = dom.chatInput.value.trim()
  if (!text || state.chatInFlight) return
  showChatError('')
  state.unreadDeliveryLabel = ''
  state.chatInFlight = true
  state.streaming = { attemptId: 'pending', text: '', source: 'boss' }
  renderFeedOnly({ scrollPolicy: 'force' })
  try {
    dom.chatInput.value = ''
    await api.chat(text)
  } catch (err) {
    dom.chatInput.value = text
    state.chatInFlight = false
    state.streaming = null
    showChatError(err instanceof Error ? err.message : String(err))
    renderFeedOnly({ scrollPolicy: 'preserve' })
  }
}

function focusRulingStrip() {
  expandPendingRuling()
  renderRulingStrip(dom.rulingStrip, state, feedActions)
  dom.rulingStrip.classList.add('pulse')
  setTimeout(() => dom.rulingStrip.classList.remove('pulse'), 800)
}

function openSheet(tab) {
  state.reportTaskId = null
  state.sheetTab = tab
  clearReportSheetMarkers()
  syncSheetVisibility()
  renderSheet()
}

function openTaskReport(taskId) {
  state.sheetTab = null
  state.reportTaskId = taskId
  syncSheetVisibility()
  renderSheet()
}

function closeSheet() {
  state.sheetTab = null
  state.reportTaskId = null
  clearReportSheetMarkers()
  syncSheetVisibility()
}

const feedActions = {
  fillPrompt: (text) => { dom.chatInput.value = text; dom.chatInput.focus() },
  openTaskTrace: (taskId) => openTaskReport(taskId),
  briefTask: async (taskId) => {
    showChatError('')
    try {
      await api.briefTask(taskId)
    } catch (err) {
      showChatError(err instanceof Error ? err.message : String(err))
      throw err
    }
  },
  cancelTask: async (taskId) => { try { await api.cancelTask(taskId) } catch (err) { showChatError(err instanceof Error ? err.message : String(err)) } },
  resolveRuling: async (id, payload) => {
    const resolved = await api.resolveRuling(id, payload)
    upsertById(state.rulings, resolved)
    renderAll({ scrollPolicy: 'preserve' })
  },
  mergeWorktree: async (taskId) => {
    const res = await api.mergeTaskWorktree(taskId)
    if (res.task) upsertById(state.tasks, res.task)
    renderAll({ scrollPolicy: 'preserve' })
    return res
  },
  cleanupWorktree: async (taskId, discardUnmerged = false) => {
    const res = await api.cleanupTaskWorktree(taskId, discardUnmerged)
    if (res.task) upsertById(state.tasks, res.task)
    renderAll({ scrollPolicy: 'preserve' })
    return res
  },
  rerender: () => renderFeedOnly({ scrollPolicy: 'preserve' }),
}

const appActions = {
  openDrawer: (tab) => {
    if (tab === 'tasks') {
      closeSheet()
      state.railOpen = true
      syncRailVisibility()
      renderRail()
      return
    }
    if (tab === 'modules' || tab === 'memory' || tab === 'settings') openSheet(tab)
  },
  closeDrawer: () => { state.railOpen = false; syncRailVisibility() },
  openTaskReport,
  markTaskRead: (taskId) => {
    state.unreadTaskIds.delete(taskId)
    state.readTaskIds.add(taskId)
    saveReadTaskIds(state.readTaskIds)
    renderRail()
    if (state.reportTaskId === taskId) syncSheetVisibility()
  },
  refreshAll: async () => { await refreshSnapshot(); renderAll({ scrollPolicy: 'preserve' }) },
  setSelectedTask: (id) => { state.selectedTaskId = id; renderRail() },
  renderDrawer: () => { renderRail(); renderSheet() },
  renderAll,
}

const handleDioramaPick = (hit) => {
  dom.modalBackdrop.hidden = true
  modalDiorama.setPaused(true)
  if (hit.actionType === 'focus-ruling') focusRulingStrip()
  else if (hit.actionType === 'open-task' && hit.taskId) feedActions.openTaskTrace(hit.taskId)
  else if (hit.actionType === 'open-memory') openSheet('memory')
  else dom.chatInput.focus()
}

const miniDiorama = new StudioDioramaEngine(dom.dioCanvas, {
  mode: 'compact', zoom: 1, onPick: handleDioramaPick,
  onHoverChange: (hit) => {
    dom.dioTip.hidden = !hit
    if (hit) { dom.dioTipTitle.textContent = hit.title; dom.dioTipSub.textContent = hit.subtitle }
  },
})

const modalDiorama = new StudioDioramaEngine(dom.modalCanvas, {
  mode: 'expanded', zoom: 2, onPick: handleDioramaPick,
  onHoverChange: (hit) => {
    dom.modalTip.hidden = !hit
    if (hit) { dom.modalTipTitle.textContent = hit.title; dom.modalTipSub.textContent = hit.subtitle }
  },
})
modalDiorama.setPaused(true)

const toggleCmdk = (show) => {
  dom.cmdkBackdrop.hidden = !show
  if (show) { dom.cmdkInput.value = ''; filterCmdk(''); dom.cmdkInput.focus() }
}
const filterCmdk = (q) => {
  const s = q.trim().toLowerCase()
  for (const item of dom.cmdkList.querySelectorAll('.cmdk-item')) {
    item.hidden = Boolean(s) && !item.textContent.toLowerCase().includes(s)
  }
}

dom.feedScroll.addEventListener('scroll', () => {
  if (!state.unreadDeliveryLabel) return
  const atBottom = dom.feedScroll.scrollHeight - dom.feedScroll.scrollTop - dom.feedScroll.clientHeight < 64
  if (atBottom) { state.unreadDeliveryLabel = ''; renderActivityPill() }
})
dom.newActivityPill.addEventListener('click', () => {
  state.unreadDeliveryLabel = ''
  renderActivityPill()
  dom.feedScroll.scrollTo({ top: dom.feedScroll.scrollHeight, behavior: 'smooth' })
})

dom.btnOpenSetup.addEventListener('click', () => openSheet('settings'))
dom.badgeTasks.addEventListener('click', () => appActions.openDrawer('tasks'))
dom.badgeReports.addEventListener('click', () => {
  appActions.openDrawer('tasks')
  dom.drawerBody.scrollTo({ top: 0, behavior: 'smooth' })
})
dom.badgeRulings.addEventListener('click', () => focusRulingStrip())
dom.routeModel.addEventListener('click', () => openSheet('settings'))
dom.routeWs.addEventListener('click', () => openSheet('settings'))
dom.routeRules.addEventListener('click', () => openSheet('modules'))
dom.routeApproval.addEventListener('click', async () => {
  const cur = APPROVAL_ORDER.indexOf(state.settings.approvalMode)
  const next = APPROVAL_ORDER[(cur + 1) % APPROVAL_ORDER.length]
  try {
    state.settings = await api.patchSettings({ approvalMode: next })
    renderChrome()
    renderSheet({ onlyTab: 'settings', preserveFocus: true })
  } catch (err) { showChatError(err instanceof Error ? err.message : String(err)) }
})

for (const btn of dom.topSheetButtons) {
  btn.addEventListener('click', () => {
    const target = btn.dataset.sheetTab
    if (state.sheetTab === target) closeSheet()
    else openSheet(target)
  })
}
for (const btn of dom.sheetPanelButtons) {
  btn.addEventListener('click', () => openSheet(btn.dataset.sheetPanel))
}
dom.sheetReportRead.addEventListener('click', () => {
  if (state.reportTaskId) appActions.markTaskRead(state.reportTaskId)
})
dom.sheetClose.addEventListener('click', () => closeSheet())
dom.sheetBackdrop.addEventListener('click', (e) => { if (e.target === dom.sheetBackdrop) closeSheet() })

dom.btnTheme.addEventListener('click', () => applyTheme(state.theme === 'dark' ? 'light' : 'dark'))
dom.btnToggleRail.addEventListener('click', () => { state.railOpen = !state.railOpen; syncRailVisibility(); if (state.railOpen) renderRail() })
dom.collapsedStamp.addEventListener('click', () => { state.railOpen = true; syncRailVisibility(); renderRail() })

dom.dioZ1.addEventListener('click', () => { miniDiorama.setZoom(1); dom.dioZ1.classList.add('active'); dom.dioZ2.classList.remove('active') })
dom.dioZ2.addEventListener('click', () => { miniDiorama.setZoom(2); dom.dioZ2.classList.add('active'); dom.dioZ1.classList.remove('active') })
dom.dioExpand.addEventListener('click', () => { dom.modalBackdrop.hidden = false; modalDiorama.setPaused(false) })
dom.modalClose.addEventListener('click', () => { dom.modalBackdrop.hidden = true; modalDiorama.setPaused(true) })
dom.modalBackdrop.addEventListener('click', (e) => { if (e.target === dom.modalBackdrop) { dom.modalBackdrop.hidden = true; modalDiorama.setPaused(true) } })
dom.modalZ1.addEventListener('click', () => { modalDiorama.setZoom(1); dom.modalZ1.classList.add('active'); dom.modalZ2.classList.remove('active') })
dom.modalZ2.addEventListener('click', () => { modalDiorama.setZoom(2); dom.modalZ2.classList.add('active'); dom.modalZ1.classList.remove('active') })

dom.btnCmdk.addEventListener('click', () => toggleCmdk(true))
dom.cmdkBackdrop.addEventListener('click', (e) => { if (e.target === dom.cmdkBackdrop) toggleCmdk(false) })
dom.cmdkInput.addEventListener('input', (e) => filterCmdk(e.target.value))
for (const item of dom.cmdkList.querySelectorAll('.cmdk-item')) {
  item.addEventListener('click', () => {
    toggleCmdk(false)
    const cmd = item.dataset.cmd
    if (cmd === 'tasks' || cmd === 'modules' || cmd === 'memory' || cmd === 'settings') appActions.openDrawer(cmd)
    else if (cmd === 'expand-dio') { dom.modalBackdrop.hidden = false; modalDiorama.setPaused(false) }
    else if (cmd === 'toggle-rail') { state.railOpen = !state.railOpen; syncRailVisibility(); if (state.railOpen) renderRail() }
    else if (cmd === 'theme') applyTheme(state.theme === 'dark' ? 'light' : 'dark')
    else if (cmd === 'reset') dom.btnResetChat.click()
  })
}

dom.chatSubmit.addEventListener('click', () => { void sendChat() })
dom.chatAbort.addEventListener('click', () => { void api.abortChat().catch(e => showChatError(e.message)) })
bindTwoStepConfirm(dom.btnResetChat, resetConfirm, 'reset-chat', {
  idleLabel: '归档开新篇',
  armedLabel: '确认归档？',
  idleClass: 'route-btn',
  armedClass: 'route-btn btn-danger',
  onConfirm: async () => {
    showChatError('')
    try { await api.resetChat(); await refreshSnapshot(); renderAll({ scrollPolicy: 'force' }) }
    catch (err) { showChatError(err instanceof Error ? err.message : String(err)) }
  },
})
dom.chatInput.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); void sendChat() } })
document.addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); toggleCmdk(dom.cmdkBackdrop.hidden) }
  if (e.key === 'Escape') {
    if (!dom.cmdkBackdrop.hidden) toggleCmdk(false)
    else if (state.sheetTab || state.reportTaskId) closeSheet()
    else if (!dom.modalBackdrop.hidden) { dom.modalBackdrop.hidden = true; modalDiorama.setPaused(true) }
  }
})

async function boot() {
  applyTheme(state.theme)
  syncRailVisibility()
  syncSheetVisibility()
  try {
    const latestSeq = await refreshSnapshot()
    renderAll({ scrollPolicy: 'force' })
    syncHarnessesInBackground(false)
    const stream = new EventStreamClient({
      sinceSeq: latestSeq,
      onEvent: handleStreamEvent,
      onStatus: (s) => { state.connStatus = s; renderChrome() },
      onReconnect: async () => { await refreshSnapshot(); renderAll({ preserveFocus: true, scrollPolicy: 'preserve' }) },
    })
    stream.start()
  } catch (err) {
    state.connStatus = 'offline'
    renderChrome()
    showChatError(`初始化失败：${err instanceof Error ? err.message : String(err)}`)
  }
}

void boot()
