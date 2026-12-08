/** Calm Atelier 单主焦前端协调根：全量快照、SSE 增量流、微缩像素沙盘只读投影与右侧治理面板。 */
import { api, EventStreamClient } from './api.js'
import { renderChatFeed } from './chat-feed.js'
import { StudioDioramaEngine } from './diorama-canvas.js'
import { projectLiveStudioState } from './diorama-plans.js'
import { renderMemoryDrawer } from './drawer-memory.js'
import { renderModulesDrawer } from './drawer-modules.js'
import { renderSettingsDrawer } from './drawer-settings.js'
import { renderTasksDrawer } from './drawer-tasks.js'
import { expandPendingRuling, renderRulingStrip } from './ruling-strip.js'

const APPROVAL_ORDER = ['smart-auto', 'always-ask', 'full-trust']
const APPROVAL_LABELS = { 'always-ask': '每次审批', 'smart-auto': '智能自动', 'full-trust': '完全信任' }
const CONN_LABELS = { connecting: '连接中', live: '已连接', reconnecting: '重连中', offline: '已断开' }
const THEME_KEY = 'dsh-secretary-theme'
const RAIL_KEY = 'dsh-secretary-rail'
const $ = (id) => document.getElementById(id)

const dom = {
  connDot: $('conn-dot'), connLabel: $('conn-label'),
  badgeRulings: $('badge-rulings'), badgeTasks: $('badge-tasks'),
  setupBanner: $('setup-banner'), btnOpenSetup: $('btn-open-setup'),
  feedList: $('feed-list'), chatError: $('chat-error'), rulingStrip: $('ruling-strip'),
  chatInput: $('chat-input'), chatSubmit: $('chat-submit'), chatAbort: $('chat-abort'),
  btnResetChat: $('btn-reset-chat'),
  metaModel: $('meta-model'), metaApproval: $('meta-approval'), metaWs: $('meta-ws'), metaRules: $('meta-rules'),
  routeModel: $('route-model'), routeApproval: $('route-approval'), routeWs: $('route-ws'), routeRules: $('route-rules'),
  studioRail: $('studio-rail'), drawerBody: $('drawer-body'),
  tabButtons: [...document.querySelectorAll('[data-drawer-tab]')],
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
  drawerTab: 'tasks',
  selectedTaskId: null,
  chatInFlight: false,
  streaming: null,
  feed: [],
  tasks: [],
  workItems: [],
  harnesses: [],
  taskTools: new Map(),
  rulings: [],
  settings: { approvalMode: 'smart-auto', models: {}, workspaces: [] },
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

const drawerRenderers = { tasks: renderTasksDrawer, modules: renderModulesDrawer, memory: renderMemoryDrawer, settings: renderSettingsDrawer }
const getActiveTasks = () => state.tasks.filter(t => t.status === 'running' || t.status === 'queued' || t.status === 'waiting_approval')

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

function syncRailVisibility() {
  dom.studioRail.hidden = !state.railOpen
  dom.collapsedStamp.hidden = state.railOpen
  dom.railBtnLabel.textContent = state.railOpen ? '收起工作室' : '展开工作室'
  dom.btnToggleRail.classList.toggle('active', state.railOpen)
  miniDiorama.setPaused(!state.railOpen)
  try { localStorage.setItem(RAIL_KEY, state.railOpen ? 'open' : 'closed') } catch { /* ignore */ }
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

  dom.setupBanner.hidden = state.providers.length > 0
  dom.chatSubmit.hidden = state.chatInFlight
  dom.chatAbort.hidden = !state.chatInFlight
  dom.btnResetChat.disabled = state.chatInFlight

  const secModel = state.settings.models?.secretary
  const fallback = state.providers[0]
  dom.metaModel.textContent = secModel ? secModel.model : (fallback?.models?.[0]?.id ?? '未配置')
  dom.metaApproval.textContent = APPROVAL_LABELS[state.settings.approvalMode] ?? state.settings.approvalMode
  dom.metaWs.textContent = String(state.settings.workspaces?.length ?? 0)
  dom.metaRules.textContent = String(state.modules.filter(m => m.stage === 'active' || m.stage === 'enforce').length)

  for (const btn of dom.tabButtons) {
    const active = state.drawerTab === btn.dataset.drawerTab
    btn.classList.toggle('active', active)
    btn.setAttribute('aria-selected', active ? 'true' : 'false')
  }
  syncStudioProjection()
}

function renderFeedOnly() {
  renderChrome()
  renderRulingStrip(dom.rulingStrip, state, feedActions)
  renderChatFeed(dom.feedList, { ...state, activeTasks: getActiveTasks() }, feedActions)
}

function renderDrawer() {
  renderChrome()
  if (!state.railOpen) return
  drawerRenderers[state.drawerTab]?.(dom.drawerBody, state, appActions)
}

function renderAll(opts = {}) {
  renderFeedOnly()
  if (!state.railOpen) return
  if (opts.onlyTab && state.drawerTab !== opts.onlyTab) return
  if (opts.preserveFocus && document.activeElement && dom.drawerBody.contains(document.activeElement)) return
  renderDrawer()
}

function upsertById(list, item) {
  const idx = list.findIndex(x => x.id === item.id)
  if (idx >= 0) list[idx] = { ...list[idx], ...item }
  else list.push(item)
}

function handleStreamEvent(ev) {
  const { type, data } = ev
  if (!data || typeof data !== 'object') return
  if (type === 'chat.started') {
    const src = data.source === 'briefing' ? 'briefing' : 'boss'
    if (src === 'boss') state.chatInFlight = true
    state.streaming = { attemptId: data.attemptId, text: '', source: src }
    renderFeedOnly()
  } else if (type === 'chat.delta') {
    const src = data.source === 'briefing' ? 'briefing' : 'boss'
    if (src === 'boss') state.chatInFlight = true
    if (!state.streaming || state.streaming.attemptId !== data.attemptId) state.streaming = { attemptId: data.attemptId, text: '', source: src }
    state.streaming.text += String(data.delta ?? '')
    renderFeedOnly()
  } else if (type === 'chat.aborted' || type === 'chat.error') {
    if (data.source !== 'briefing') state.chatInFlight = false
    if (!data.attemptId || state.streaming?.attemptId === data.attemptId) state.streaming = null
    if (type === 'chat.error' && data.error) showChatError(`对话出错：${data.error}`)
    renderFeedOnly()
  } else if (type === 'feed.appended') {
    if (!state.feed.some(f => f.id === data.id)) state.feed.push(data)
    if (data.kind === 'message' && (data.role === 'secretary' || data.role === 'system')) {
      if (!data.meta?.briefing && !data.meta?.rulingFollowup) state.chatInFlight = false
      if (!state.streaming || !data.meta?.attemptId || state.streaming.attemptId === data.meta.attemptId) state.streaming = null
      if (data.role === 'secretary') void syncModulesQuietly()
    }
    renderFeedOnly()
  } else if (type === 'task.started' || type === 'task.completed' || type === 'task.failed' || type === 'task.cancelled') {
    upsertById(state.tasks, data)
    if (type !== 'task.started') state.taskTools.delete(data.id)
    renderAll({ onlyTab: 'tasks', preserveFocus: true })
  } else if (type === 'task.updated') {
    upsertById(state.tasks, data)
    renderAll({ onlyTab: 'tasks', preserveFocus: true })
  } else if (type === 'task.tool') {
    state.taskTools.set(data.id, data)
    renderFeedOnly()
  } else if (type === 'workitem.updated') {
    upsertById(state.workItems, data)
    renderAll({ onlyTab: 'tasks', preserveFocus: true })
  } else if (type === 'ruling.queued' || type === 'ruling.decided' || type === 'ruling.cancelled') {
    upsertById(state.rulings, data)
    renderFeedOnly()
  } else if (type === 'settings.updated') {
    const prevHarnesses = state.settings?.harnesses
    state.settings = data
    renderAll({ onlyTab: 'settings', preserveFocus: true })
    if (JSON.stringify(prevHarnesses) !== JSON.stringify(data?.harnesses)) {
      void api.harnesses().then(r => {
        state.harnesses = r.items ?? []
        renderAll({ onlyTab: 'settings', preserveFocus: true })
      }).catch(() => undefined)
    }
  }
}

async function syncModulesQuietly() {
  try {
    const mods = await api.modules()
    state.modules = mods.items ?? state.modules
    state.moduleDirs = mods.moduleDirs ?? state.moduleDirs
    renderChrome()
    if (state.railOpen && state.drawerTab === 'modules') renderAll({ onlyTab: 'modules', preserveFocus: true })
  } catch { /* ignore background sync error */ }
}

async function refreshSnapshot() {
  const [health, feed, tasks, rulings, settings, providers, mods, presets, workItems, harnesses] = await Promise.all([
    api.health(), api.feed(120), api.tasks(), api.rulings(), api.settings(), api.providers(), api.modules(),
    api.providerPresets().catch(() => ({ items: [] })),
    api.workItems().catch(() => ({ items: [] })),
    api.harnesses().catch(() => ({ items: [] })),
  ])
  state.chatInFlight = Boolean(health.chatInFlight)
  state.feed = feed.items ?? []
  state.tasks = tasks.items ?? []
  state.workItems = workItems.items ?? []
  state.harnesses = harnesses.items ?? []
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
  state.chatInFlight = true
  state.streaming = { attemptId: 'pending', text: '' }
  renderFeedOnly()
  try {
    dom.chatInput.value = ''
    await api.chat(text)
  } catch (err) {
    dom.chatInput.value = text
    state.chatInFlight = false
    state.streaming = null
    showChatError(err instanceof Error ? err.message : String(err))
    renderFeedOnly()
  }
}

function focusRulingStrip() {
  expandPendingRuling()
  renderRulingStrip(dom.rulingStrip, state, feedActions)
  dom.rulingStrip.classList.add('pulse')
  setTimeout(() => dom.rulingStrip.classList.remove('pulse'), 800)
}

const feedActions = {
  fillPrompt: (text) => { dom.chatInput.value = text; dom.chatInput.focus() },
  openTaskTrace: (taskId) => {
    state.selectedTaskId = taskId
    state.railOpen = true
    state.drawerTab = 'tasks'
    syncRailVisibility()
    renderDrawer()
    requestAnimationFrame(() => {
      dom.drawerBody.querySelector(`[data-task-item="${CSS.escape(taskId)}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
    })
  },
  cancelTask: async (taskId) => { try { await api.cancelTask(taskId) } catch (err) { showChatError(err instanceof Error ? err.message : String(err)) } },
  resolveRuling: async (id, payload) => {
    const resolved = await api.resolveRuling(id, payload)
    upsertById(state.rulings, resolved)
    renderAll()
  },
  mergeWorktree: async (taskId) => {
    const res = await api.mergeTaskWorktree(taskId)
    if (res.task) upsertById(state.tasks, res.task)
    renderAll()
    return res
  },
  cleanupWorktree: async (taskId, discardUnmerged = false) => {
    const res = await api.cleanupTaskWorktree(taskId, discardUnmerged)
    if (res.task) upsertById(state.tasks, res.task)
    renderAll()
    return res
  },
  rerender: () => renderFeedOnly(),
}

const appActions = {
  openDrawer: (tab) => { state.railOpen = true; state.drawerTab = tab; syncRailVisibility(); renderDrawer() },
  closeDrawer: () => { state.railOpen = false; syncRailVisibility() },
  refreshAll: async () => { await refreshSnapshot(); renderAll() },
  setSelectedTask: (id) => { state.selectedTaskId = id; renderDrawer() },
  renderDrawer,
  renderAll,
}

const handleDioramaPick = (hit) => {
  dom.modalBackdrop.hidden = true
  modalDiorama.setPaused(true)
  if (hit.actionType === 'focus-ruling') focusRulingStrip()
  else if (hit.actionType === 'open-task' && hit.taskId) feedActions.openTaskTrace(hit.taskId)
  else if (hit.actionType === 'open-memory') appActions.openDrawer('memory')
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

dom.btnOpenSetup.addEventListener('click', () => appActions.openDrawer('settings'))
dom.badgeTasks.addEventListener('click', () => appActions.openDrawer('tasks'))
dom.badgeRulings.addEventListener('click', () => focusRulingStrip())
dom.routeModel.addEventListener('click', () => appActions.openDrawer('settings'))
dom.routeWs.addEventListener('click', () => appActions.openDrawer('settings'))
dom.routeRules.addEventListener('click', () => appActions.openDrawer('modules'))
dom.routeApproval.addEventListener('click', async () => {
  const cur = APPROVAL_ORDER.indexOf(state.settings.approvalMode)
  const next = APPROVAL_ORDER[(cur + 1) % APPROVAL_ORDER.length]
  try {
    state.settings = await api.patchSettings({ approvalMode: next })
    renderAll({ onlyTab: 'settings', preserveFocus: true })
  } catch (err) { showChatError(err instanceof Error ? err.message : String(err)) }
})

for (const btn of dom.tabButtons) btn.addEventListener('click', () => appActions.openDrawer(btn.dataset.drawerTab))
dom.btnTheme.addEventListener('click', () => applyTheme(state.theme === 'dark' ? 'light' : 'dark'))
dom.btnToggleRail.addEventListener('click', () => { state.railOpen = !state.railOpen; syncRailVisibility(); if (state.railOpen) renderDrawer() })
dom.collapsedStamp.addEventListener('click', () => { state.railOpen = true; syncRailVisibility(); renderDrawer() })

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
    else if (cmd === 'toggle-rail') { state.railOpen = !state.railOpen; syncRailVisibility(); if (state.railOpen) renderDrawer() }
    else if (cmd === 'theme') applyTheme(state.theme === 'dark' ? 'light' : 'dark')
    else if (cmd === 'reset') dom.btnResetChat.click()
  })
}

dom.chatSubmit.addEventListener('click', () => { void sendChat() })
dom.chatAbort.addEventListener('click', () => { void api.abortChat().catch(e => showChatError(e.message)) })
dom.btnResetChat.addEventListener('click', async () => {
  showChatError('')
  try { await api.resetChat(); await refreshSnapshot(); renderAll() }
  catch (err) { showChatError(err instanceof Error ? err.message : String(err)) }
})
dom.chatInput.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); void sendChat() } })
document.addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); toggleCmdk(dom.cmdkBackdrop.hidden) }
  if (e.key === 'Escape') {
    if (!dom.cmdkBackdrop.hidden) toggleCmdk(false)
    else if (!dom.modalBackdrop.hidden) { dom.modalBackdrop.hidden = true; modalDiorama.setPaused(true) }
  }
})

async function boot() {
  applyTheme(state.theme)
  syncRailVisibility()
  try {
    const latestSeq = await refreshSnapshot()
    renderAll()
    const stream = new EventStreamClient({
      sinceSeq: latestSeq,
      onEvent: handleStreamEvent,
      onStatus: (s) => { state.connStatus = s; renderChrome() },
      onReconnect: async () => { await refreshSnapshot(); renderAll({ preserveFocus: true }) },
    })
    stream.start()
  } catch (err) {
    state.connStatus = 'offline'
    renderChrome()
    showChatError(`初始化失败：${err instanceof Error ? err.message : String(err)}`)
  }
}

void boot()
