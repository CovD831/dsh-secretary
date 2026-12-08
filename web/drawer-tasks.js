/** 抽屉 Tab 1：任务过滤与手动派发、Pi 无损轨迹查看器与一键脱敏采集为黄金回放用例。 */
import { api, bindTwoStepConfirm, createConfirmController, el, formatDuration, formatTime } from './api.js'
import { renderMarkdown, renderUnifiedDiff } from './markdown.js'

const STATUS_STYLE = {
  queued: ['排队中', 'status-accent'],
  running: ['运行中', 'status-accent'],
  waiting_approval: ['待审批', 'status-warn'],
  completed: ['已完成', 'status-ok'],
  failed: ['失败', 'status-err'],
  cancelled: ['已取消', 'status-muted'],
}

const ui = {
  filter: 'all',
  traces: new Map(),
  loadingTrace: null,
  captureBanners: new Map(),
  captureDrafts: new Map(),
  wtBanners: new Map(),
  workItemBanners: new Map(),
  closingWorkItems: new Set(),
  openDetails: new Set(),
  diffComment: null,
  submittingDiffComment: false,
  diffCommentBanner: new Map(),
  startBanner: null,
  dispatchOpen: false,
  newMode: 'coding',
  newHarness: '',
  newWs: '',
  newTitle: '',
  newPrompt: '',
  newVerify: '',
  newMaxTokens: '',
}

const discardConfirm = createConfirmController()

export function getDiffDetailsKey(taskId, section = 'diff') {
  return `${section}:${taskId}`
}

export function setDetailsOpenState(key, isOpen) {
  if (!key) return
  if (isOpen) ui.openDetails.add(key)
  else ui.openDetails.delete(key)
}

export function isDetailsOpenState(key) {
  return Boolean(key && ui.openDetails.has(key))
}

export function clearDetailsOpenState() {
  ui.openDetails.clear()
}

export function formatElapsed(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '0s'
  const totalSec = Math.floor(ms / 1000)
  if (totalSec < 60) return `${totalSec}s`
  const mins = Math.floor(totalSec / 60)
  const secs = totalSec % 60
  if (mins < 60) return `${mins}m ${String(secs).padStart(2, '0')}s`
  const hrs = Math.floor(mins / 60)
  return `${hrs}h ${String(mins % 60).padStart(2, '0')}m`
}

export function updateElapsedNodes(root, nowMs = Date.now()) {
  if (!root || typeof root.querySelectorAll !== 'function') return 0
  const nodes = root.querySelectorAll('[data-elapsed-since]')
  let count = 0
  for (const node of nodes) {
    const iso = node.dataset?.elapsedSince ?? node.getAttribute?.('data-elapsed-since')
    if (!iso) continue
    const startMs = Date.parse(iso)
    if (!Number.isFinite(startMs)) continue
    const nextText = formatElapsed(Math.max(0, nowMs - startMs))
    if (node.textContent !== nextText) node.textContent = nextText
    count += 1
  }
  return count
}

export function createElapsedTicker({
  doc = typeof document !== 'undefined' ? document : null,
  setIntervalFn = setInterval,
  clearIntervalFn = clearInterval,
  now = () => Date.now(),
  intervalMs = 1000,
} = {}) {
  let root = null
  let active = false
  let timerId = null
  let listening = false

  const isHidden = () => Boolean(doc?.hidden)

  const stopTimer = () => {
    if (timerId !== null) {
      clearIntervalFn(timerId)
      timerId = null
    }
  }

  const tick = () => {
    if (!active || isHidden()) { stopTimer(); return 0 }
    const updated = updateElapsedNodes(root, now())
    if (updated === 0) { active = false; stopTimer() }
    return updated
  }

  const startTimer = () => {
    if (timerId !== null || !active || isHidden()) return
    timerId = setIntervalFn(tick, intervalMs)
  }

  const onVisibilityChange = () => {
    if (isHidden()) { stopTimer(); return }
    if (active) { tick(); startTimer() }
  }

  const sync = (hasRunning, nextRoot = root) => {
    if (nextRoot !== undefined) root = nextRoot
    active = Boolean(hasRunning)
    if (!active) { stopTimer(); return }
    if (!listening && doc && typeof doc.addEventListener === 'function') {
      doc.addEventListener('visibilitychange', onVisibilityChange)
      listening = true
    }
    if (isHidden()) { stopTimer(); return }
    startTimer()
  }

  const stop = () => {
    active = false
    stopTimer()
  }

  const destroy = () => {
    stop()
    if (listening && doc && typeof doc.removeEventListener === 'function') {
      doc.removeEventListener('visibilitychange', onVisibilityChange)
      listening = false
    }
  }

  const isRunning = () => timerId !== null

  return { sync, tick, stop, destroy, isRunning }
}

const drawerElapsedTicker = createElapsedTicker()

export function stopTasksElapsedTicker() {
  drawerElapsedTicker.stop()
}

export function computeTaskReportSignatures(task) {
  const d = task?.delivery
  const briefSig = JSON.stringify([d?.briefStatus ?? '', d?.brief ?? '', d?.briefError ?? ''])
  const bodySig = JSON.stringify([
    task?.status ?? '',
    task?.error ?? '',
    task?.prompt ?? '',
    task?.workDir ?? '',
    task?.editMode ?? '',
    task?.branch ?? '',
    task?.worktreeMergedAt ?? '',
    task?.worktreeCleanedAt ?? '',
    d?.preToolGuardStatus ?? '',
    d?.summary ?? '',
    d?.changedFiles ?? [],
    (d?.patches ?? []).map(p => [p.path ?? '', String(p.patch ?? '').length]),
    (d?.verifyResults ?? []).map(v => [v.command ?? '', v.exitCode ?? null, String(v.outputTail ?? '').length]),
  ])
  return { briefSig, bodySig }
}

const WORK_ITEM_STATUS = {
  working: ['推进中', 'status-accent'],
  needs_you: ['待拍板', 'status-warn'],
  ready_to_merge: ['待合并', 'status-ok'],
  done: ['已结单', 'status-ok'],
  cancelled: ['已取消', 'status-muted'],
}
const HARNESS_LABELS = { claude: 'Claude', codex: 'Codex', dsh: 'DSH', opencode: 'OpenCode', agy: 'agy', gemini: 'Gemini' }

function summarizeTraceEvent(ev) {
  const d = ev.data && typeof ev.data === 'object' ? ev.data : {}
  if (ev.type === 'tool/call') return `${d.name || 'tool'}(${JSON.stringify(d.arguments ?? {}).slice(0, 120)})`
  if (ev.type === 'trace/trace_tool_blocked') return `已拦截 ${d.toolName || ''} · ${d.reason || ''} · input=${JSON.stringify(d.input ?? {}).slice(0, 100)}`
  if (ev.type === 'tool/result') {
    const msg = d.message && typeof d.message === 'object' ? d.message : d
    return `${msg.toolName || 'result'} ${msg.isError ? '[ERROR]' : '[OK]'}`
  }
  const preview = JSON.stringify(d)
  return preview.length > 140 ? `${preview.slice(0, 140)}…` : preview
}

async function loadTrace(taskId, rerender) {
  ui.loadingTrace = taskId
  rerender()
  try { ui.traces.set(taskId, await api.taskTrace(taskId)) }
  catch (err) { ui.traces.set(taskId, { error: err.message, events: [] }) }
  finally { if (ui.loadingTrace === taskId) ui.loadingTrace = null }
  rerender()
}

function renderManualDispatch(state, actions, rerender) {
  const details = el('details', { className: 'details-box', open: ui.dispatchOpen, onToggle: e => { ui.dispatchOpen = Boolean(e.currentTarget.open) } },
    el('summary', null, '手动派发后台任务'),
  )
  const wsList = state.settings.workspaces ?? []
  if (!ui.newWs && wsList[0]) ui.newWs = wsList[0].id
  if (ui.newWs && !wsList.some(w => w.id === ui.newWs)) ui.newWs = wsList[0]?.id ?? ''
  const harnesses = state.harnesses ?? []
  const modeSel = el('select', { className: 'select', id: 'task-new-mode', onChange: e => { ui.newMode = e.target.value } },
    el('option', { value: 'coding', selected: ui.newMode === 'coding' }, 'coding（编码重轨）'),
    el('option', { value: 'readonly', selected: ui.newMode === 'readonly' }, 'readonly（只读轻轨）'),
  )
  const harnessSel = el('select', { className: 'select mono', id: 'task-new-harness', onChange: e => { ui.newHarness = e.target.value } },
    el('option', { value: '', selected: !ui.newHarness }, '自动（按角色默认路由）'),
    ...harnesses.map(h => el('option', {
      value: h.id,
      selected: ui.newHarness === h.id,
      disabled: !h.available,
    }, h.available ? `${h.label || h.id}` : `${h.label || h.id}（未检出${h.reason ? `：${h.reason}` : ''}）`)),
  )
  const wsSel = el('select', { className: 'select mono', id: 'task-new-ws', onChange: e => { ui.newWs = e.target.value } },
    ...(wsList.length
      ? wsList.map(w => el('option', { value: w.id, selected: ui.newWs === w.id }, `${w.id} (${w.editMode || 'worktree'})`))
      : [el('option', { value: '', selected: true }, '未配置工作区')]),
  )
  const titleIn = el('input', { className: 'input', id: 'task-new-title', placeholder: '简短任务标题', value: ui.newTitle, onInput: e => { ui.newTitle = e.target.value } })
  const promptIn = el('textarea', { className: 'textarea', id: 'task-new-prompt', placeholder: '任务目标说明', value: ui.newPrompt, onInput: e => { ui.newPrompt = e.target.value } })
  const verifyIn = el('input', { className: 'input mono', id: 'task-new-verify', placeholder: '如 node --test 或 pnpm test', value: ui.newVerify, onInput: e => { ui.newVerify = e.target.value } })
  const maxTokIn = el('input', { className: 'input mono', id: 'task-new-max-tokens', type: 'number', placeholder: '可选 Token 上限', value: ui.newMaxTokens, onInput: e => { ui.newMaxTokens = e.target.value } })

  const submitBtn = el('button', {
    className: 'btn btn-primary btn-sm', id: 'btn-start-task', type: 'button',
    onClick: async () => {
      const prompt = ui.newPrompt.trim()
      if (!prompt) { ui.startBanner = { kind: 'error', text: '请先填写任务目标说明' }; rerender(); return }
      try {
        const verifyCommands = ui.newVerify.trim() ? [ui.newVerify.trim()] : undefined
        const maxTokens = Number(ui.newMaxTokens) > 0 ? Math.floor(Number(ui.newMaxTokens)) : undefined
        const rec = await api.startTask({
          mode: ui.newMode, title: ui.newTitle.trim() || prompt.slice(0, 32) || '后台任务', prompt,
          ...(ui.newHarness ? { harness: ui.newHarness } : {}),
          ...(ui.newWs ? { workspaceId: ui.newWs } : {}),
          ...(verifyCommands ? { verifyCommands } : {}),
          ...(maxTokens ? { maxTokens } : {}),
        })
        Object.assign(ui, { newTitle: '', newPrompt: '', newVerify: '', newMaxTokens: '', startBanner: { kind: 'ok', text: `已启动任务 ${rec.id}` } })
        await actions.refreshAll()
      } catch (err) { ui.startBanner = { kind: 'error', text: `启动失败：${err.message}` } }
      rerender()
    },
  }, '启动任务')

  details.append(el('div', { className: 'drawer-section' },
    el('div', { className: 'field-row' }, el('label', { className: 'field' }, '模式', modeSel), el('label', { className: 'field' }, '执行器', harnessSel)),
    el('label', { className: 'field' }, '工作区', wsSel),
    el('label', { className: 'field' }, '标题', titleIn),
    el('label', { className: 'field' }, '任务说明', promptIn),
    el('div', { className: 'field-row' }, el('label', { className: 'field' }, '结单验证命令（可选）', verifyIn), el('label', { className: 'field' }, 'Token 预算（可选）', maxTokIn)),
    el('div', { className: 'card-actions' }, submitBtn),
    ui.startBanner ? el('div', { className: `inline-banner banner-${ui.startBanner.kind}` }, ui.startBanner.text) : null,
  ))
  return details
}

function parseDiffLines(patchText, fallbackPath) {
  const lines = String(patchText ?? '').replace(/\r\n/g, '\n').split('\n')
  let oldLine = 0, newLine = 0
  let currentPath = fallbackPath || 'patch'
  return lines.map((text, rowIdx) => {
    const diffGit = /^diff --git a\/(.+?)\s+b\/(.+)$/.exec(text)
    if (diffGit) {
      currentPath = diffGit[2]
      return { text, cls: 'diff-line', lineNo: null, interactive: false, filePath: currentPath, rowIdx }
    }
    if (text.startsWith('--- a/')) {
      const p = text.slice(6).trim()
      if (p && p !== '/dev/null') currentPath = p
      return { text, cls: 'diff-line', lineNo: null, interactive: false, filePath: currentPath, rowIdx }
    }
    if (text.startsWith('+++ b/')) {
      const p = text.slice(6).trim()
      if (p && p !== '/dev/null') currentPath = p
      return { text, cls: 'diff-line', lineNo: null, interactive: false, filePath: currentPath, rowIdx }
    }
    const hunk = /^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/.exec(text)
    if (hunk) {
      oldLine = Number(hunk[1])
      newLine = Number(hunk[2])
      return { text, cls: 'diff-line diff-hunk', lineNo: null, interactive: false, filePath: currentPath, rowIdx }
    }
    if (text.startsWith('+') && !text.startsWith('+++')) {
      const lineNo = newLine
      newLine += 1
      return { text, cls: 'diff-line diff-add', lineNo, interactive: true, filePath: currentPath, rowIdx }
    }
    if (text.startsWith('-') && !text.startsWith('---')) {
      const lineNo = oldLine
      oldLine += 1
      return { text, cls: 'diff-line diff-del', lineNo, interactive: true, filePath: currentPath, rowIdx }
    }
    if (text.startsWith('+++') || text.startsWith('---') || text.startsWith('diff ') || text.startsWith('index ')) {
      return { text, cls: 'diff-line', lineNo: null, interactive: false, filePath: currentPath, rowIdx }
    }
    if (newLine > 0) { oldLine += 1; newLine += 1 }
    return { text, cls: 'diff-line', lineNo: null, interactive: false, filePath: currentPath, rowIdx }
  })
}

function renderInteractiveDiff(taskId, patchIdx, fallbackPath, patchText, actions, rerender) {
  const pre = el('pre', { className: 'diff-block diff-interactive' })
  for (const row of parseDiffLines(patchText, fallbackPath)) {
    if (!row.interactive || !row.lineNo) {
      pre.append(el('div', { className: row.cls }, row.text || ' '))
      continue
    }
    const isActive = ui.diffComment?.taskId === taskId && ui.diffComment?.patchIdx === patchIdx && ui.diffComment?.rowIdx === row.rowIdx
    pre.append(el('button', {
      className: `${row.cls} diff-line-btn${isActive ? ' active' : ''}`,
      type: 'button',
      onClick: () => {
        ui.diffComment = isActive ? null : { taskId, patchIdx, rowIdx: row.rowIdx, path: row.filePath, line: row.lineNo, text: '' }
        rerender()
      },
    }, el('span', { className: 'diff-lineno mono' }, `L${row.lineNo}`), el('span', null, row.text || ' ')))

    if (isActive) {
      const noteIn = el('textarea', {
        className: 'textarea',
        placeholder: `针对 ${row.filePath}:${row.lineNo} 填写修改意见...`,
        value: ui.diffComment.text,
        onInput: e => { if (ui.diffComment) ui.diffComment.text = e.target.value },
      })
      const sendBtn = el('button', {
        className: 'btn btn-primary btn-sm',
        type: 'button',
        disabled: ui.submittingDiffComment,
        onClick: async () => {
          if (ui.submittingDiffComment) return
          const comment = (ui.diffComment?.text ?? '').trim()
          if (!comment) {
            ui.diffCommentBanner.set(taskId, { kind: 'warn', text: '请先填写批注内容' })
            rerender()
            return
          }
          ui.submittingDiffComment = true
          sendBtn.disabled = true
          try {
            await api.commentTaskDiff(taskId, { path: row.filePath, line: row.lineNo, comment })
            ui.diffComment = null
            ui.diffCommentBanner.set(taskId, { kind: 'ok', text: `已发回修改：${row.filePath}:${row.lineNo}` })
            await actions.refreshAll()
          } catch (err) {
            ui.diffCommentBanner.set(taskId, { kind: 'error', text: `发回失败：${err.message}` })
          } finally {
            ui.submittingDiffComment = false
            rerender()
          }
        },
      }, '发回修改')
      const cancelBtn = el('button', {
        className: 'btn btn-sm', type: 'button',
        onClick: () => { ui.diffComment = null; rerender() },
      }, '取消')
      pre.append(el('div', { className: 'inline-note-box' }, noteIn, el('div', { className: 'card-actions' }, sendBtn, cancelBtn)))
    }
  }
  return pre
}

function renderTaskDeliveryExtras(task, actions, rerender) {
  const delivery = task.delivery
  const blocks = []
  if (delivery?.preToolGuardStatus === 'unmeasured') {
    blocks.push(el('div', { className: 'muted' }, '外部 CLI（Seatbelt + 事后复核）'))
  }
  const isTerminal = task.status === 'completed' || task.status === 'failed' || task.status === 'cancelled'
  const canComment = isTerminal && task.editMode === 'worktree' && Boolean(task.branch) && !task.worktreeMergedAt && !task.worktreeCleanedAt
  if (delivery?.changedFiles?.length) {
    blocks.push(el('div', { className: 'meta-line' }, '改动文件：', el('span', { className: 'mono' }, delivery.changedFiles.join(', '))))
  }
  if (delivery?.patches?.length) {
    const diffKey = getDiffDetailsKey(task.id, 'diff')
    const diffOpen = isDetailsOpenState(diffKey) || (canComment && ui.diffComment?.taskId === task.id)
    const det = el('details', {
      className: 'details-box',
      open: diffOpen,
      dataset: { diffDetails: task.id, detailsKey: diffKey },
      onToggle: e => { setDetailsOpenState(diffKey, Boolean(e.currentTarget.open)) },
    },
      el('summary', null, `展开统一 Diff（${delivery.patches.length} 处修改${canComment ? ' · 点击改动行可批注返工' : ''}）`),
    )
    const commentNote = ui.diffCommentBanner.get(task.id)
    if (commentNote) det.append(el('div', { className: `inline-banner banner-${commentNote.kind}` }, commentNote.text))
    for (let patchIdx = 0; patchIdx < delivery.patches.length; patchIdx += 1) {
      const p = delivery.patches[patchIdx]
      const fallbackPath = p.path || 'patch'
      det.append(el('div', { className: 'muted mono' }, fallbackPath))
      det.append(canComment
        ? renderInteractiveDiff(task.id, patchIdx, fallbackPath, p.patch, actions, rerender)
        : renderUnifiedDiff(p.patch))
    }
    blocks.push(det)
  }
  if (delivery?.verifyResults?.length) {
    const vBox = el('div', { className: 'details-box' }, el('div', { className: 'muted' }, '结单验证结果'))
    for (let vrIdx = 0; vrIdx < delivery.verifyResults.length; vrIdx += 1) {
      const vr = delivery.verifyResults[vrIdx]
      const ok = vr.exitCode === 0
      vBox.append(el('div', { className: 'verify-row' },
        el('span', { className: 'mono' }, `$ ${vr.command}`),
        el('span', { className: `status-text ${ok ? 'status-ok' : 'status-err'}` }, `exit ${vr.exitCode}`),
      ))
      if (vr.outputTail?.trim()) {
        const vrKey = getDiffDetailsKey(task.id, `verify-${vrIdx}`)
        vBox.append(el('details', {
          open: isDetailsOpenState(vrKey),
          dataset: { detailsKey: vrKey },
          onToggle: e => { setDetailsOpenState(vrKey, Boolean(e.currentTarget.open)) },
        }, el('summary', null, '查看输出尾部'), el('pre', { className: 'diff-block' }, vr.outputTail)))
      }
    }
    blocks.push(vBox)
  }
  if (task.editMode === 'worktree' && task.branch) {
    const note = ui.wtBanners.get(task.id)
    if (task.worktreeMergedAt) {
      blocks.push(el('div', { className: 'meta-line' }, el('span', { className: 'status-text status-ok' }, '已合并回主分支'), note ? el('span', null, note.text) : null))
    } else if (task.worktreeCleanedAt) {
      blocks.push(el('div', { className: 'muted' }, 'Worktree 已清理'))
    } else {
      const runWt = async (fn, fmt) => {
        try { ui.wtBanners.set(task.id, { kind: 'ok', text: fmt(await fn()) }); await actions.refreshAll() }
        catch (err) { ui.wtBanners.set(task.id, { kind: 'error', text: err instanceof Error ? err.message : String(err) }) }
        rerender()
      }
      const discardBtn = el('button', { className: 'btn btn-sm', type: 'button', dataset: { cleanupTask: task.id } }, '丢弃并清理')
      bindTwoStepConfirm(discardBtn, discardConfirm, `report-discard:${task.id}`, {
        idleLabel: '丢弃并清理',
        armedLabel: '确认丢弃？',
        idleClass: 'btn btn-sm',
        armedClass: 'btn btn-sm btn-danger',
        onConfirm: () => { void runWt(() => api.cleanupTaskWorktree(task.id, true), () => '已清理 Worktree 与临时分支') },
      })
      blocks.push(el('div', { className: 'card-actions', dataset: { worktreeActions: task.id } },
        el('button', { className: 'btn btn-sm btn-primary', type: 'button', dataset: { mergeTask: task.id }, onClick: () => { void runWt(() => api.mergeTaskWorktree(task.id), r => `已合并 ${r.branch} -> ${r.baseBranch} (${r.mergedCommit})`) } }, '合并回主分支'),
        discardBtn,
        note ? el('div', { className: `inline-banner banner-${note.kind}` }, note.text) : null,
      ))
    }
  }
  return blocks
}

function renderTracePanel(task, state, actions, rerender, opts = {}) {
  const cached = ui.traces.get(task.id)
  if (!cached && ui.loadingTrace !== task.id) { void loadTrace(task.id, rerender); return el('div', { className: 'muted' }, '正在读取无损轨迹…') }
  if (ui.loadingTrace === task.id) return el('div', { className: 'muted' }, '正在读取无损轨迹…')
  if (cached?.error) return el('div', { className: 'inline-banner banner-error' }, `读取轨迹失败：${cached.error}`)

  const events = cached?.events ?? []
  const capDraft = ui.captureDrafts.get(task.id) ?? { caseId: `case-${task.id}`, expected: 'clean' }
  ui.captureDrafts.set(task.id, capDraft)
  const expectedSel = el('select', { className: 'select', dataset: { captureExpected: task.id }, onChange: e => { capDraft.expected = e.target.value } },
    el('option', { value: 'clean', selected: capDraft.expected === 'clean' }, 'clean（正常放行样本）'),
    el('option', { value: 'defect', selected: capDraft.expected === 'defect' }, 'defect（应拦截缺陷样本）'),
  )
  const caseIdIn = el('input', { className: 'input mono', value: capDraft.caseId, dataset: { captureCaseId: task.id }, onInput: e => { capDraft.caseId = e.target.value } })
  const capBtn = el('button', {
    className: 'btn btn-primary btn-sm', type: 'button', dataset: { captureBtn: task.id },
    onClick: async () => {
      try {
        const rec = await api.evalCapture({ taskId: task.id, caseId: caseIdIn.value.trim() || `case-${task.id}`, expected: expectedSel.value, family: task.mode || 'general' })
        ui.captureBanners.set(task.id, { kind: 'ok', text: `已采集用例 ${rec.id}（${rec.expected}，${rec.toolCalls?.length ?? 0} 步工具调用，已脱敏）` })
        state.evalDirty = true
        window.dispatchEvent(new CustomEvent('eval-dirty'))
      } catch (err) { ui.captureBanners.set(task.id, { kind: 'error', text: `采集失败：${err.message}` }) }
      rerender()
    },
  }, '采集为回放用例')

  const capBanner = ui.captureBanners.get(task.id)
  const list = el('div', { className: 'trace-list' })
  if (events.length === 0) {
    list.append(el('div', { className: 'muted' }, '暂无落盘轨迹事件。'))
  } else {
    for (const ev of events) {
      const isBlocked = ev.type === 'trace/trace_tool_blocked'
      list.append(el('div', { className: 'trace-item' },
        el('div', { className: 'row-between' },
          el('span', { className: `mono ${isBlocked ? 'status-text status-err' : ''}` }, `#${ev.seq} ${ev.type}`),
          el('span', { className: 'muted' }, ev.time ? formatTime(new Date(ev.time).toISOString()) : ''),
        ),
        el('div', { className: 'mono muted' }, summarizeTraceEvent(ev)),
      ))
    }
  }

  const includeRaw = opts.includeRaw !== false
  const rawOutput = includeRaw && task.delivery?.summary
    ? el('details', { className: 'details-box', open: true, dataset: { rawOutput: task.id } },
        el('summary', null, '完整分析输出'), renderMarkdown(task.delivery.summary),
      )
    : (includeRaw && task.error ? el('div', { className: 'inline-banner banner-error' }, `任务错误：${task.error}`) : null)

  return el('div', { className: 'drawer-section', dataset: { tracePanel: task.id } }, ...[
    rawOutput,
    ...(includeRaw ? renderTaskDeliveryExtras(task, actions, rerender) : []),
    el('div', { className: 'row-between' },
      el('strong', null, `无损轨迹（${events.length} 条）`),
      el('button', { className: 'btn btn-sm', type: 'button', onClick: () => { void loadTrace(task.id, rerender) } }, '刷新轨迹'),
    ),
    el('div', { className: 'muted' }, '工作目录：', el('span', { className: 'mono' }, task.workDir)),
    el('div', { className: 'field-row' }, el('label', { className: 'field' }, '用例 ID', caseIdIn), el('label', { className: 'field' }, '样本标签', expectedSel)),
    el('div', { className: 'card-actions' }, capBtn),
    capBanner ? el('div', { className: `inline-banner banner-${capBanner.kind}` }, capBanner.text) : null,
    list,
  ].filter(Boolean))
}

function renderWorkItemsSection(state, actions, rerender) {
  const items = state.workItems ?? []
  if (!items.length) return null
  const list = el('div', { className: 'row-list' })
  for (const item of items) {
    const [stLabel, stCls] = WORK_ITEM_STATUS[item.status] ?? [item.status || 'open', 'status-muted']
    const isClosed = item.status === 'done' || item.status === 'cancelled'
    const bannerInfo = ui.workItemBanners.get(item.id)
    const numLabel = item.number !== undefined ? `#${item.number}` : `#${item.id}`
    const isClosing = ui.closingWorkItems.has(item.id)
    const closeBtn = isClosed ? null : el('button', {
      className: 'btn btn-sm', type: 'button', dataset: { closeWorkItem: item.id },
      disabled: isClosing,
      onClick: async () => {
        if (ui.closingWorkItems.has(item.id)) return
        ui.closingWorkItems.add(item.id)
        closeBtn.disabled = true
        try {
          await api.closeWorkItem(item.id, {})
          ui.workItemBanners.set(item.id, { kind: 'ok', text: `事项 ${numLabel} 已结单` })
          await actions.refreshAll()
        } catch (err) {
          const blockers = Array.isArray(err.body?.blockers) ? err.body.blockers.join('；') : ''
          const detail = blockers || err.message
          ui.workItemBanners.set(item.id, { kind: err.status === 409 ? 'warn' : 'error', text: detail })
        } finally {
          ui.closingWorkItems.delete(item.id)
          rerender()
        }
      },
    }, '结单')
    list.append(el('article', { className: 'workitem-card list-row', dataset: { workItem: item.id } },
      el('div', { className: 'row-between' },
        el('div', { className: 'meta-line' },
          el('span', { className: 'mono muted' }, numLabel),
          el('span', { className: `status-text ${stCls}` }, stLabel),
          el('strong', null, item.title || item.id),
        ),
        closeBtn ? el('div', { className: 'card-actions' }, closeBtn) : null,
      ),
      item.doneMeans ? el('div', { className: 'contract-copy muted' }, `验收标准：${item.doneMeans}`) : null,
      bannerInfo ? el('div', { className: `inline-banner banner-${bannerInfo.kind}` }, bannerInfo.text) : null,
    ))
  }
  const active = items.filter(i => i.status !== 'done' && i.status !== 'cancelled').length
  return el('div', { className: 'drawer-section' },
    el('div', { className: 'section-head' }, el('h3', null, `事项看板（进行中 ${active} / 共 ${items.length}）`)),
    list,
  )
}

function renderLiveWorkersSection(state, actions, rerender) {
  const active = (state.tasks ?? []).filter(t => t.status === 'running' || t.status === 'queued' || t.status === 'waiting_approval')
  if (!active.length) return null
  const list = el('div', { className: 'row-list' })
  for (const t of active) {
    const waiting = t.status === 'waiting_approval'
    const liveTool = state.taskTools?.get(t.id)
    const tag = (t.harness && HARNESS_LABELS[t.harness]) || (t.mode === 'readonly' ? '只读' : '编码')
    const detail = waiting
      ? '等待拍板（看主栏下方拍板条）'
      : liveTool
        ? `${liveTool.phase === 'start' ? '执行' : '完成'} ${liveTool.toolName}${liveTool.summary ? ` · ${liveTool.summary}` : ''}`
        : (t.mode === 'readonly' ? '只读分析中…' : '隔离 worktree 施工中…')
    const parsedSince = t.createdAt ? Date.parse(t.createdAt) : Number.NaN
    const hasValidSince = Number.isFinite(parsedSince)
    const elapsedMs = hasValidSince ? Math.max(0, Date.now() - parsedSince) : 0
    const elapsedBadge = hasValidSince && t.status === 'running'
      ? el('span', { className: 'muted', dataset: { elapsedSince: t.createdAt } }, formatElapsed(elapsedMs))
      : (hasValidSince && elapsedMs > 0 ? el('span', { className: 'muted' }, formatElapsed(elapsedMs)) : null)
    list.append(el('article', { className: 'live-worker-card list-row', dataset: { liveWorker: t.id } },
      el('div', { className: 'row-between' },
        el('div', { className: 'meta-line' },
          el('span', { className: `status-dot ${waiting ? 'dot-warn' : 'dot-ok'}` }),
          el('span', { className: `harness-tag ${waiting ? 'is-claude' : (t.mode === 'readonly' ? 'is-dsh' : 'is-codex')}` }, tag),
          el('strong', null, t.title || t.id),
        ),
        el('div', { className: 'card-actions' },
          el('button', {
            className: 'btn btn-ghost btn-xs', type: 'button',
            onClick: () => { actions.openTaskReport?.(t.id) },
          }, '轨迹'),
          el('button', {
            className: 'btn btn-danger-ghost btn-xs', type: 'button',
            onClick: async () => { await api.cancelTask(t.id); await actions.refreshAll() },
          }, '取消'),
        ),
      ),
      el('div', { className: 'meta-line mono' },
        el('span', null, detail),
        elapsedBadge,
      ),
    ))
  }
  return el('div', { className: 'drawer-section live-workers-zone' },
    el('div', { className: 'section-head' }, el('h3', null, `运行中子进程（${active.length}）`)),
    list,
  )
}

const LEGACY_TABLE_SEP_RE = /^\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*$/

function buildLegacyBriefPreview(task) {
  const raw = String(task.delivery?.summary ?? '').trim()
  if (!raw) return '任务已完成（暂无文字摘要）。'
  const rawLines = raw.split(/\r?\n/)
  const out = []
  let inFence = false
  for (let i = 0; i < rawLines.length && out.length < 5; i += 1) {
    const s = rawLines[i].trim()
    if (s.startsWith('```')) { inFence = !inFence; continue }
    if (inFence || !s || LEGACY_TABLE_SEP_RE.test(s)) continue
    if (s.includes('|') && i + 1 < rawLines.length && LEGACY_TABLE_SEP_RE.test(rawLines[i + 1])) { i += 1; continue }
    if (s.startsWith('|') && s.endsWith('|')) {
      const cells = s.slice(1, -1).split('|').map(c => c.trim()).filter(Boolean)
      if (cells.length >= 2) out.push(`- ${cells.slice(0, 2).join('：')}`)
      continue
    }
    out.push(s.replace(/^#{1,4}\s+/, ''))
  }
  const text = out.join('\n').trim() || raw
  return text.length > 260 ? `${text.slice(0, 260)}…` : text
}

function renderReportWorktreeActions(task, actions, rerender) {
  if (task.editMode !== 'worktree' || !task.branch) return null
  const note = ui.wtBanners.get(task.id)
  if (task.worktreeMergedAt) {
    return el('div', { className: 'meta-line' }, el('span', { className: 'status-text status-ok' }, '已合并回主分支'), note ? el('span', null, note.text) : null)
  }
  if (task.worktreeCleanedAt) return el('div', { className: 'muted' }, 'Worktree 已清理')
  const runWt = async (fn, fmt) => {
    try { ui.wtBanners.set(task.id, { kind: 'ok', text: fmt(await fn()) }); await actions.refreshAll() }
    catch (err) { ui.wtBanners.set(task.id, { kind: 'error', text: err instanceof Error ? err.message : String(err) }) }
    rerender()
  }
  const discardBtn = el('button', { className: 'btn btn-xs', type: 'button', dataset: { cleanupTask: task.id } }, '丢弃清理')
  bindTwoStepConfirm(discardBtn, discardConfirm, `card-discard:${task.id}`, {
    idleLabel: '丢弃清理',
    armedLabel: '确认丢弃？',
    idleClass: 'btn btn-xs',
    armedClass: 'btn btn-xs btn-danger',
    onConfirm: () => { void runWt(() => api.cleanupTaskWorktree(task.id, true), () => '已清理 Worktree 与临时分支') },
  })
  return el('div', { className: 'card-actions', dataset: { worktreeActions: task.id } },
    el('button', { className: 'btn btn-xs btn-primary', type: 'button', dataset: { mergeTask: task.id }, onClick: () => { void runWt(() => api.mergeTaskWorktree(task.id), r => `已合并 ${r.branch} -> ${r.baseBranch} (${r.mergedCommit})`) } }, '合并回主分支'),
    discardBtn,
    note ? el('div', { className: `inline-banner banner-${note.kind}` }, note.text) : null,
  )
}

function renderUnreadReportsSection(state, actions, rerender) {
  const unreadIds = state.unreadTaskIds
  if (!unreadIds || unreadIds.size === 0) return null
  const reports = [...state.tasks]
    .reverse()
    .filter(t => unreadIds.has(t.id) && (t.status === 'completed' || t.status === 'failed'))
  if (!reports.length) return null

  const cards = reports.map(task => {
    const isFailed = task.status === 'failed'
    const tagBase = (task.harness && HARNESS_LABELS[task.harness]) || (task.mode === 'readonly' ? '只读' : '编码')
    const tagCls = isFailed ? 'is-err' : (task.mode === 'readonly' ? 'is-dsh' : 'is-codex')
    const delivery = task.delivery
    const briefStatus = delivery?.briefStatus
    const hasBrief = Boolean(delivery?.brief?.trim())

    let bodyNode
    let footnote = null
    if (isFailed) {
      const errText = (task.error || delivery?.summary || '任务执行失败').trim()
      const clippedErr = errText.length > 300 ? `${errText.slice(0, 300)}…` : errText
      bodyNode = el('div', { className: 'inline-banner banner-error' }, clippedErr)
    } else if (briefStatus === 'pending') {
      bodyNode = el('div', { className: 'report-pending' },
        el('span', { className: 'status-dot dot-warn' }),
        el('span', null, '正在结合任务目标提炼核心结论…'),
      )
    } else if (hasBrief) {
      bodyNode = el('div', { className: 'report-body' }, renderMarkdown(delivery.brief))
      if (briefStatus === 'fallback') {
        footnote = el('div', { className: 'muted' }, `自动提炼已降级${delivery.briefError ? `（${delivery.briefError}）` : ''}，完整内容见「完整报告」`)
      }
    } else {
      bodyNode = el('div', { className: 'report-body' }, renderMarkdown(buildLegacyBriefPreview(task)))
      footnote = el('div', { className: 'muted' }, '历史任务未生成提炼简报，完整表格与原文请点「完整报告」')
    }

    const facts = []
    if (delivery?.changedFiles?.length) facts.push(`改动 ${delivery.changedFiles.length} 个文件`)
    if (delivery?.verifyResults?.length) {
      const passed = delivery.verifyResults.filter(v => v.exitCode === 0).length
      facts.push(`验证 ${passed}/${delivery.verifyResults.length} 通过`)
    }
    const wtActions = renderReportWorktreeActions(task, actions, rerender)

    return el('article', { className: `report-card${isFailed ? ' is-failed' : ''}`, dataset: { unreadReport: task.id } },
      el('div', { className: 'row-between' },
        el('div', { className: 'meta-line' },
          el('span', { className: `harness-tag ${tagCls}` }, isFailed ? '失败' : tagBase),
          el('strong', null, task.title || task.id),
          delivery?.durationMs !== undefined ? el('span', { className: 'muted mono' }, formatDuration(delivery.durationMs)) : null,
        ),
        el('button', {
          className: 'btn btn-ghost btn-xs', type: 'button', dataset: { markRead: task.id },
          onClick: () => actions.markTaskRead?.(task.id),
        }, '已阅'),
      ),
      bodyNode,
      facts.length ? el('div', { className: 'meta-line mono' }, facts.join(' · ')) : null,
      footnote,
      wtActions,
      el('div', { className: 'card-actions' },
        el('button', {
          className: 'btn btn-sm', type: 'button', dataset: { openReport: task.id },
          onClick: () => actions.openTaskReport?.(task.id),
        }, delivery?.patches?.length ? '完整报告与 Diff' : '完整报告'),
      ),
    )
  })

  return el('div', { className: 'drawer-section unread-reports-zone' },
    el('div', { className: 'section-head' },
      el('h3', null, `最新汇报（${reports.length} 条待阅）`),
      reports.length > 1 ? el('button', {
        className: 'btn btn-ghost btn-xs', type: 'button',
        onClick: () => { for (const r of reports) actions.markTaskRead?.(r.id) },
      }, '全部已阅') : null,
    ),
    ...cards,
  )
}

function renderReportBriefNode(task) {
  const delivery = task.delivery
  if (delivery?.brief?.trim() && delivery.briefStatus === 'ready') {
    return el('section', { className: 'report-callout', dataset: { reportBrief: task.id } },
      el('div', { className: 'meta-line' }, el('strong', null, '提炼简报')),
      renderMarkdown(delivery.brief),
    )
  }
  if (delivery?.briefStatus === 'pending') {
    return el('div', { className: 'inline-banner banner-info' }, '正在后台提炼简报，下方可先阅读完整原始输出…')
  }
  return null
}

/** 920px 宽幅完整报告弹窗渲染器：展示提炼简报、完整原始 Markdown 表格/正文、交互式 Diff 与无损轨迹。 */
export function renderTaskReportSheet(container, task, state, actions, opts = {}) {
  const rerender = () => {
    const latest = state.tasks.find(t => t.id === task.id) ?? task
    renderTaskReportSheet(container, latest, state, actions, { force: true })
  }
  const sameTask = container.dataset?.reportTaskId === task.id
  const { briefSig, bodySig } = computeTaskReportSignatures(task)

  if (sameTask && typeof container.querySelectorAll === 'function') {
    for (const node of container.querySelectorAll('details[data-details-key]')) {
      const key = node.dataset?.detailsKey
      if (key) setDetailsOpenState(key, Boolean(node.open))
    }
  }

  const existingSlot = sameTask && typeof container.querySelector === 'function'
    ? container.querySelector('[data-report-brief-slot]')
    : null

  if (!opts.force && sameTask && existingSlot && container.dataset?.reportBodySig === bodySig) {
    if (container.dataset?.reportBriefSig === briefSig) return { mode: 'noop' }
    const prevScrollTop = container.scrollTop || 0
    const prevSlotHeight = existingSlot.offsetHeight || 0
    const briefNode = renderReportBriefNode(task)
    existingSlot.hidden = !briefNode
    existingSlot.replaceChildren(...(briefNode ? [briefNode] : []))
    container.dataset.reportBriefSig = briefSig
    const nextSlotHeight = existingSlot.offsetHeight || 0
    if (prevScrollTop > 0) {
      container.scrollTop = Math.max(0, prevScrollTop + (nextSlotHeight - prevSlotHeight))
    }
    return { mode: 'brief-patch' }
  }

  const prevScrollTop = sameTask ? (container.scrollTop || 0) : 0
  const prevTraceTop = sameTask ? (container.querySelector?.('.trace-list')?.scrollTop || 0) : 0
  const delivery = task.delivery
  const sections = []

  const briefNode = renderReportBriefNode(task)
  sections.push(el('div', { dataset: { reportBriefSlot: task.id }, hidden: !briefNode }, briefNode))

  if (task.prompt?.trim()) {
    const promptKey = getDiffDetailsKey(task.id, 'prompt')
    sections.push(el('details', {
      className: 'details-box',
      open: isDetailsOpenState(promptKey),
      dataset: { detailsKey: promptKey },
      onToggle: e => { setDetailsOpenState(promptKey, Boolean(e.currentTarget.open)) },
    },
      el('summary', null, '查看原始任务目标'),
      el('pre', { className: 'diff-block' }, task.prompt.trim()),
    ))
  }

  if (task.error) {
    sections.push(el('div', { className: 'inline-banner banner-error' }, `任务失败：${task.error}`))
  }

  if (delivery?.summary?.trim()) {
    sections.push(el('section', { className: 'drawer-section', dataset: { rawOutput: task.id } },
      el('div', { className: 'section-head' }, el('h3', null, '完整原始报告')),
      renderMarkdown(delivery.summary),
    ))
  }

  const extras = renderTaskDeliveryExtras(task, actions, rerender)
  if (extras.length) {
    sections.push(el('section', { className: 'drawer-section' }, ...extras))
  }

  sections.push(renderTracePanel(task, state, actions, rerender, { includeRaw: false }))
  container.replaceChildren(...sections)
  if (container.dataset) {
    container.dataset.reportTaskId = task.id
    container.dataset.reportBodySig = bodySig
    container.dataset.reportBriefSig = briefSig
  }
  if (sameTask) {
    container.scrollTop = prevScrollTop
    const nextTrace = container.querySelector?.('.trace-list')
    if (nextTrace) nextTrace.scrollTop = prevTraceTop
  } else {
    container.scrollTop = 0
  }
  return { mode: 'full' }
}

export function renderTasksDrawer(container, state, actions) {
  const rerender = () => renderTasksDrawer(container, state, actions)
  const filterTabs = el('div', { className: 'segmented', role: 'tablist' }, ...[
    ['all', '全部'], ['active', '运行中'], ['completed', '已完成'], ['failed', '失败'],
  ].map(([key, label]) => el('button', {
    className: `seg-btn${ui.filter === key ? ' active' : ''}`, type: 'button', role: 'tab',
    onClick: () => { ui.filter = key; rerender() },
  }, label)))

  const filtered = [...state.tasks].reverse().filter(t => {
    if (ui.filter === 'active') return t.status === 'running' || t.status === 'queued' || t.status === 'waiting_approval'
    if (ui.filter === 'completed') return t.status === 'completed'
    if (ui.filter === 'failed') return t.status === 'failed' || t.status === 'cancelled'
    return true
  })

  const sec = el('section', { className: 'drawer-section' },
    renderLiveWorkersSection(state, actions, rerender),
    renderUnreadReportsSection(state, actions, rerender),
    renderWorkItemsSection(state, actions, rerender),
    el('div', { className: 'section-head' },
      el('h2', null, `交付与任务记录（${filtered.length}）`),
      el('button', { className: 'btn btn-sm', type: 'button', onClick: async () => { await actions.refreshAll(); rerender() } }, '刷新'),
    ),
    filterTabs,
    renderManualDispatch(state, actions, rerender),
  )

  if (filtered.length === 0) {
    sec.append(el('div', { className: 'muted' }, '当前过滤条件下暂无任务记录。'))
  } else {
    const list = el('div', { className: 'row-list' })
    for (const task of filtered) {
      const [stLabel, stCls] = STATUS_STYLE[task.status] ?? [task.status, 'status-muted']
      const isActive = task.status === 'running' || task.status === 'queued' || task.status === 'waiting_approval'
      const row = el('article', { className: 'list-row', dataset: { taskItem: task.id } },
        el('div', { className: 'row-between' },
          el('div', { className: 'meta-line' }, el('span', { className: `status-text ${stCls}` }, stLabel), el('strong', null, task.title)),
          el('div', { className: 'card-actions' },
            isActive ? el('button', { className: 'btn btn-sm btn-danger', type: 'button', onClick: async () => { await api.cancelTask(task.id); await actions.refreshAll() } }, '取消') : null,
            el('button', {
              className: 'btn btn-sm', type: 'button', dataset: { openReport: task.id },
              onClick: () => { actions.openTaskReport?.(task.id) },
            }, task.delivery?.patches?.length ? '审 Diff' : '完整报告'),
          ),
        ),
        el('div', { className: 'meta-line mono' },
          task.harness && task.harness !== 'pi' ? el('span', { className: 'mono muted' }, `[${task.harness}]`) : null,
          task.reworkCount > 0 ? el('span', { className: 'status-text status-warn' }, `返工 ×${task.reworkCount}`) : null,
          task.status === 'running' && task.createdAt && Number.isFinite(Date.parse(task.createdAt)) && task.delivery?.durationMs === undefined
            ? el('span', { className: 'muted', dataset: { elapsedSince: task.createdAt } }, formatElapsed(Math.max(0, Date.now() - Date.parse(task.createdAt))))
            : null,
          [task.id, task.mode, task.editMode, task.delivery?.durationMs !== undefined ? formatDuration(task.delivery.durationMs) : '', formatTime(task.createdAt)].filter(Boolean).join(' · '),
        ),
      )
      list.append(row)
    }
    sec.append(list)
  }

  container.replaceChildren(sec)
  const hasRunning = (state.tasks ?? []).some(t => t.status === 'running')
  drawerElapsedTicker.sync(hasRunning, container)
}
