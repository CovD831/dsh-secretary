/** Muse 式无阻塞插队输入台：Enter 实时 steer、⌘Enter 排队下轮、409 自动回退、草稿历史与底栏轻量 Popover。 */
import { el, setRootCssVar } from './dom.js'
import { loadPref, savePref } from './store.js'

export const EFFORT_LEVELS = [
  ['off', '关闭 (off)'], ['minimal', '极简 (minimal)'], ['low', '低 (low)'],
  ['medium', '中 (medium)'], ['high', '高 (high)'], ['xhigh', '极深 (xhigh)'],
]
const HARNESS_LABELS = { pi: 'Pi 内置', claude: 'Claude', codex: 'Codex', dsh: 'DSH', opencode: 'OpenCode', agy: 'agy', gemini: 'Gemini' }
const HARNESS_IDS = ['pi', 'claude', 'codex', 'dsh', 'opencode', 'agy', 'gemini']

const MIN_H = 42

export function clampComposerHeight(scrollHeight, hasText = true) {
  if (!hasText) return MIN_H
  const h = Number(scrollHeight)
  return (!Number.isFinite(h) || h <= 0) ? MIN_H : Math.max(MIN_H, Math.min(180, Math.round(h)))
}

export function resolveComposerAction(inFlight, keyEvent) {
  if (!keyEvent || keyEvent.isComposing || keyEvent.key !== 'Enter') return 'ignore'
  if (keyEvent.shiftKey) return 'newline'
  if (!inFlight) return 'chat'
  return (keyEvent.metaKey || keyEvent.ctrlKey) ? 'followUp' : 'steer'
}

function collectPopoverData(kind, state, { patchSettings, onWorkspaceChange, onOpenSheet, closePopover }) {
  const settings = state.settings || {}
  const providers = state.providers || []
  const items = []
  if (kind === 'workspace') {
    const activeId = state.activeWorkspaceId || ''
    items.push({ label: '自动 / 未锁定工作区', hint: '由秘书匹配', active: !activeId, onPick: () => { savePref('activeWorkspaceId', ''); onWorkspaceChange?.(''); closePopover() } })
    for (const ws of (settings.workspaces || [])) {
      items.push({ label: ws.id, hint: ws.editMode || 'worktree', active: activeId === ws.id, onPick: () => { savePref('activeWorkspaceId', ws.id); onWorkspaceChange?.(ws.id); closePopover() } })
    }
    items.push({ label: '管理工作区…', hint: '打开设置', active: false, onPick: () => { closePopover(); onOpenSheet?.('settings') } })
    return { title: '切换目标工作区', items }
  }
  if (kind === 'harness') {
    const curCoding = settings.harnesses?.defaults?.coding || 'pi'
    for (const id of HARNESS_IDS) {
      const probe = (state.harnesses || []).find(h => h.id === id)
      const avail = id === 'pi' || !probe || probe.available !== false
      items.push({
        label: HARNESS_LABELS[id] || id, hint: avail ? (probe?.version || id) : '未检出', active: curCoding === id, disabled: !avail,
        onPick: () => {
          const prev = settings.harnesses || {}
          const defaults = { ...(prev.defaults || {}) }
          if (id === 'pi') delete defaults.coding
          else defaults.coding = id
          void patchSettings({ harnesses: { ...prev, defaults } })
        },
      })
    }
    return { title: '默认编码执行器 (Harness)', items }
  }
  if (kind === 'model') {
    const cur = settings.models?.secretary
    for (const p of providers) {
      for (const m of (p.models || [])) {
        items.push({
          label: m.id, hint: p.name || p.id, active: cur?.provider === p.id && cur?.model === m.id,
          onPick: () => {
            const level = cur?.thinkingLevel
            void patchSettings({ models: { ...(settings.models || {}), secretary: { provider: p.id, model: m.id, ...(level ? { thinkingLevel: level } : {}) } } })
          },
        })
      }
    }
    if (!items.length) items.push({ label: '尚未配置可用模型，前往设置…', hint: 'BYOK', active: false, onPick: () => { closePopover(); onOpenSheet?.('settings') } })
    return { title: '切换秘书模型', items }
  }
  const cur = settings.models?.secretary
  const curLevel = cur?.thinkingLevel || 'low'
  const fallback = providers[0]
  const target = cur || (fallback?.models?.[0] ? { provider: fallback.id, model: fallback.models[0].id } : null)
  for (const [lv, label] of EFFORT_LEVELS) {
    items.push({
      label, hint: lv, active: curLevel === lv, disabled: !target,
      onPick: () => { if (target) void patchSettings({ models: { ...(settings.models || {}), secretary: { ...target, thinkingLevel: lv } } }) },
    })
  }
  return { title: '思考强度 (Effort)', items }
}

export function mountComposer(opts) {
  const d = opts.dom || {}
  const input = opts.input ?? d.chatInput
  const submitBtn = opts.submitBtn ?? d.chatSubmit
  const followUpBtn = opts.followUpBtn ?? d.chatFollowup
  const abortBtn = opts.abortBtn ?? d.chatAbort
  const popoverEl = opts.popoverEl ?? d.composerPopover
  const routeWsBtn = opts.routeWsBtn ?? d.routeWs
  const routeHarnessBtn = opts.routeHarnessBtn ?? d.routeHarness
  const routeModelBtn = opts.routeModelBtn ?? d.routeModel
  const routeEffortBtn = opts.routeEffortBtn ?? d.routeEffort
  const metaWs = opts.metaWs ?? d.metaWs
  const metaHarness = opts.metaHarness ?? d.metaHarness
  const metaModel = opts.metaModel ?? d.metaModel
  const metaEffort = opts.metaEffort ?? d.metaEffort
  const { getState, api, onError, onOpenSheet, onAfterPatch, onChatStart, onChatRollback, onBossEntry, onWorkspaceChange } = opts

  let history = loadPref('composerHistory')
  if (!Array.isArray(history)) history = []
  let historyCursor = -1
  let stashedDraft = ''
  let openKind = null

  const syncHeight = () => {
    try { setRootCssVar('--composer-h', '42px') } catch { /* ignore headless */ }
    const h = clampComposerHeight(input?.scrollHeight, Boolean(input?.value))
    try { setRootCssVar('--composer-h', `${h}px`) } catch { /* ignore headless */ }
  }

  const savedDraft = loadPref('composerDraft')
  if (input && typeof savedDraft === 'string' && savedDraft && !input.value) input.value = savedDraft
  syncHeight()

  const closePopover = () => {
    if (!openKind) return false
    openKind = null
    if (popoverEl) { popoverEl.hidden = true; popoverEl.replaceChildren() }
    for (const btn of [routeWsBtn, routeHarnessBtn, routeModelBtn, routeEffortBtn]) btn?.classList?.remove('active')
    return true
  }

  const patchSettings = async (patch) => {
    onError?.('')
    try { onAfterPatch?.(await api.patchSettings(patch)); closePopover() }
    catch (err) { onError?.(err instanceof Error ? err.message : String(err)) }
  }

  const renderPopover = () => {
    if (!popoverEl || !openKind) return
    const { title, items } = collectPopoverData(openKind, getState(), { patchSettings, onWorkspaceChange, onOpenSheet, closePopover })
    popoverEl.hidden = false
    popoverEl.replaceChildren(
      el('div', { className: 'popover-head' }, el('span', null, title), el('button', { className: 'btn btn-ghost btn-xs', type: 'button', onClick: closePopover }, '关闭')),
      el('div', { className: 'popover-list' }, ...items.map(it => el('button', {
        className: `popover-item${it.active ? ' active' : ''}`, type: 'button', disabled: Boolean(it.disabled), onClick: it.onPick,
      }, el('span', null, it.label), el('span', { className: 'popover-hint mono' }, it.hint || '')))),
    )
  }

  const togglePopover = (kind, btn) => {
    if (openKind === kind) { closePopover(); return }
    closePopover()
    openKind = kind
    btn?.classList?.add('active')
    renderPopover()
  }

  const restoreDraftIfEmpty = (text) => {
    if (!input.value) { input.value = text; savePref('composerDraft', text); syncHeight() }
  }

  const startNormalChat = async (text, fromFallback = false) => {
    onChatStart?.({ preserveStreaming: fromFallback })
    try { await api.chat(text) }
    catch (err) {
      restoreDraftIfEmpty(text)
      if ((err?.status ?? err?.body?.statusCode) === 409) return
      onChatRollback?.(); onError?.(err instanceof Error ? err.message : String(err))
    }
  }

  const send = async (mode = 'steer') => {
    const text = input.value.trim()
    if (!text) return
    onError?.('')
    if (history[history.length - 1] !== text) { history = [...history, text].slice(-50); savePref('composerHistory', history) }
    historyCursor = -1
    stashedDraft = ''
    input.value = ''
    savePref('composerDraft', '')
    syncHeight()
    if (!getState().chatInFlight) { await startNormalChat(text); return }
    try {
      const res = await api.steerChat(text, mode)
      if (res?.bossEntry) onBossEntry?.(res.bossEntry)
    } catch (err) {
      if ((err?.status ?? err?.body?.statusCode) === 409) { await startNormalChat(text, true); return }
      restoreDraftIfEmpty(text)
      onError?.(err instanceof Error ? err.message : String(err))
    }
  }

  input?.addEventListener('input', () => { historyCursor = -1; savePref('composerDraft', input.value); syncHeight() })
  input?.addEventListener('keydown', (e) => {
    const action = resolveComposerAction(Boolean(getState().chatInFlight), e)
    if (action === 'chat' || action === 'steer' || action === 'followUp') {
      e.preventDefault?.(); void send(action === 'followUp' ? 'followUp' : 'steer'); return
    }
    if (e.key === 'ArrowUp' && (!input.value || historyCursor >= 0) && history.length > 0) {
      e.preventDefault?.()
      if (historyCursor === -1) { stashedDraft = input.value; historyCursor = history.length - 1 }
      else if (historyCursor > 0) historyCursor -= 1
      input.value = history[historyCursor] ?? ''
      savePref('composerDraft', input.value); syncHeight()
    } else if (e.key === 'ArrowDown' && historyCursor >= 0) {
      e.preventDefault?.()
      if (historyCursor < history.length - 1) { historyCursor += 1; input.value = history[historyCursor] ?? '' }
      else { historyCursor = -1; input.value = stashedDraft }
      savePref('composerDraft', input.value); syncHeight()
    }
  })

  submitBtn?.addEventListener('click', () => { void send('steer') })
  followUpBtn?.addEventListener('click', () => { void send('followUp') })
  abortBtn?.addEventListener('click', () => { void api.abortChat().catch(e => onError?.(e.message)) })
  for (const [btn, kind] of [[routeWsBtn, 'workspace'], [routeHarnessBtn, 'harness'], [routeModelBtn, 'model'], [routeEffortBtn, 'effort']]) {
    btn?.addEventListener('click', (e) => { e.stopPropagation?.(); togglePopover(kind, btn) })
  }

  const sync = (state) => {
    const inFlight = Boolean(state.chatInFlight)
    if (input) input.disabled = false
    if (submitBtn) { submitBtn.hidden = false; submitBtn.textContent = inFlight ? '插队' : '发送'; submitBtn.dataset.mode = inFlight ? 'steer' : 'chat' }
    if (followUpBtn) followUpBtn.hidden = !inFlight
    if (abortBtn) abortBtn.hidden = !inFlight
    const settings = state.settings || {}
    const wsList = settings.workspaces || []
    if (metaWs) metaWs.textContent = state.activeWorkspaceId || (wsList.length ? `${wsList.length} 个` : '未设')
    const codingHarness = settings.harnesses?.defaults?.coding || 'pi'
    if (metaHarness) metaHarness.textContent = HARNESS_LABELS[codingHarness] || codingHarness
    const sec = settings.models?.secretary
    if (metaModel) metaModel.textContent = sec ? sec.model : (state.providers?.[0]?.models?.[0]?.id ?? '未配置')
    if (metaEffort) metaEffort.textContent = sec?.thinkingLevel || 'low'
  }

  const fillPrompt = (text) => {
    if (!input) return
    input.value = text; historyCursor = -1; savePref('composerDraft', text); syncHeight(); input.focus?.()
  }

  return { sync, send, fillPrompt, closePopover, isPopoverOpen: () => Boolean(openKind) }
}
