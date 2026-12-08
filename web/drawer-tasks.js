/** 抽屉 Tab 1：任务过滤与手动派发、Pi 无损轨迹查看器与一键脱敏采集为黄金回放用例。 */
import { api, el, formatDuration, formatTime } from './api.js'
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
  expandedReports: new Set(),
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
    const det = el('details', { className: 'details-box', open: canComment && ui.diffComment?.taskId === task.id },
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
    for (const vr of delivery.verifyResults) {
      const ok = vr.exitCode === 0
      vBox.append(el('div', { className: 'verify-row' },
        el('span', { className: 'mono' }, `$ ${vr.command}`),
        el('span', { className: `status-text ${ok ? 'status-ok' : 'status-err'}` }, `exit ${vr.exitCode}`),
      ))
      if (vr.outputTail?.trim()) vBox.append(el('details', null, el('summary', null, '查看输出尾部'), el('pre', { className: 'diff-block' }, vr.outputTail)))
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
      blocks.push(el('div', { className: 'card-actions', dataset: { worktreeActions: task.id } },
        el('button', { className: 'btn btn-sm btn-primary', type: 'button', dataset: { mergeTask: task.id }, onClick: () => { void runWt(() => api.mergeTaskWorktree(task.id), r => `已合并 ${r.branch} -> ${r.baseBranch} (${r.mergedCommit})`) } }, '合并回主分支'),
        el('button', { className: 'btn btn-sm', type: 'button', dataset: { cleanupTask: task.id }, onClick: () => { void runWt(() => api.cleanupTaskWorktree(task.id, true), () => '已清理 Worktree 与临时分支') } }, '丢弃并清理'),
        note ? el('div', { className: `inline-banner banner-${note.kind}` }, note.text) : null,
      ))
    }
  }
  return blocks
}

function renderTracePanel(task, state, actions, rerender) {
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

  const rawOutput = task.delivery?.summary
    ? el('details', { className: 'details-box', open: true, dataset: { rawOutput: task.id } },
        el('summary', null, '完整分析输出'), renderMarkdown(task.delivery.summary),
      )
    : (task.error ? el('div', { className: 'inline-banner banner-error' }, `任务错误：${task.error}`) : null)

  return el('div', { className: 'drawer-section', dataset: { tracePanel: task.id } }, ...[
    rawOutput,
    ...renderTaskDeliveryExtras(task, actions, rerender),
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
    const elapsedMs = t.createdAt ? Math.max(0, Date.now() - Date.parse(t.createdAt)) : 0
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
            onClick: () => { state.selectedTaskId = t.id; void loadTrace(t.id, rerender) },
          }, '轨迹'),
          el('button', {
            className: 'btn btn-danger-ghost btn-xs', type: 'button',
            onClick: async () => { await api.cancelTask(t.id); await actions.refreshAll() },
          }, '取消'),
        ),
      ),
      el('div', { className: 'meta-line mono' },
        el('span', null, detail),
        elapsedMs > 0 ? el('span', { className: 'muted' }, formatDuration(elapsedMs)) : null,
      ),
    ))
  }
  return el('div', { className: 'drawer-section live-workers-zone' },
    el('div', { className: 'section-head' }, el('h3', null, `运行中子进程（${active.length}）`)),
    list,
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
    const bodyText = isFailed
      ? (task.error || task.delivery?.summary || '任务执行失败')
      : (task.delivery?.summary || '任务已完成（暂无文字摘要）')
    const isLong = bodyText.length > 320 || bodyText.split('\n').length > 8
    const isFull = ui.expandedReports.has(task.id)

    const bodyNode = el('div', { className: `report-body${isFull ? ' is-expanded' : ''}` },
      isFailed ? el('div', { className: 'inline-banner banner-error' }, bodyText) : renderMarkdown(bodyText),
    )

    const extraBlocks = renderTaskDeliveryExtras(task, actions, rerender)
    return el('article', { className: `report-card${isFailed ? ' is-failed' : ''}`, dataset: { unreadReport: task.id } },
      el('div', { className: 'row-between' },
        el('div', { className: 'meta-line' },
          el('span', { className: `harness-tag ${tagCls}` }, isFailed ? '失败' : tagBase),
          el('strong', null, task.title || task.id),
          task.delivery?.durationMs !== undefined ? el('span', { className: 'muted mono' }, formatDuration(task.delivery.durationMs)) : null,
        ),
        el('button', {
          className: 'btn btn-ghost btn-xs', type: 'button', dataset: { markRead: task.id },
          onClick: () => actions.markTaskRead?.(task.id),
        }, '已阅'),
      ),
      bodyNode,
      ...extraBlocks,
      el('div', { className: 'card-actions' },
        actions.replyAboutTask ? el('button', {
          className: 'btn btn-primary btn-xs', type: 'button', dataset: { replyTask: task.id },
          onClick: () => actions.replyAboutTask(task),
        }, '在左栏接着聊') : null,
        actions.briefTask ? el('button', {
          className: 'btn btn-ghost btn-xs', type: 'button', dataset: { briefReport: task.id },
          onClick: async (e) => {
            const btn = e.currentTarget
            btn.disabled = true
            try { await actions.briefTask(task.id) }
            finally { btn.disabled = false }
          },
        }, '让秘书提炼') : null,
        isLong ? el('button', {
          className: 'btn btn-ghost btn-xs', type: 'button',
          onClick: () => {
            if (isFull) ui.expandedReports.delete(task.id)
            else ui.expandedReports.add(task.id)
            rerender()
          },
        }, isFull ? '收起正文' : '展开全文') : null,
        el('button', {
          className: 'btn btn-ghost btn-xs', type: 'button',
          onClick: () => {
            state.selectedTaskId = task.id
            void loadTrace(task.id, rerender)
          },
        }, '轨迹'),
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
      const isDone = task.status === 'completed' || task.status === 'failed'
      const expanded = state.selectedTaskId === task.id
      const row = el('article', { className: 'list-row', dataset: { taskItem: task.id } },
        el('div', { className: 'row-between' },
          el('div', { className: 'meta-line' }, el('span', { className: `status-text ${stCls}` }, stLabel), el('strong', null, task.title)),
          el('div', { className: 'card-actions' },
            isActive ? el('button', { className: 'btn btn-sm btn-danger', type: 'button', onClick: async () => { await api.cancelTask(task.id); await actions.refreshAll() } }, '取消') : null,
            isDone && actions.briefTask ? el('button', {
              className: 'btn btn-ghost btn-xs', type: 'button', dataset: { briefTaskBtn: task.id },
              onClick: async (e) => {
                const btn = e.currentTarget
                btn.disabled = true
                try { await actions.briefTask(task.id) }
                finally { btn.disabled = false }
              },
            }, '解读') : null,
            el('button', {
              className: 'btn btn-sm', type: 'button', dataset: { toggleTrace: task.id },
              onClick: () => {
                state.selectedTaskId = expanded ? null : task.id
                if (!expanded) void loadTrace(task.id, rerender)
                else rerender()
              },
            }, expanded ? '收起' : (task.delivery?.patches?.length ? '审 Diff' : '详情')),
          ),
        ),
        el('div', { className: 'meta-line mono' },
          task.harness && task.harness !== 'pi' ? el('span', { className: 'mono muted' }, `[${task.harness}]`) : null,
          task.reworkCount > 0 ? el('span', { className: 'status-text status-warn' }, `返工 ×${task.reworkCount}`) : null,
          [task.id, task.mode, task.editMode, task.delivery?.durationMs !== undefined ? formatDuration(task.delivery.durationMs) : '', formatTime(task.createdAt)].filter(Boolean).join(' · '),
        ),
      )
      if (expanded) row.append(renderTracePanel(task, state, actions, rerender))
      list.append(row)
    }
    sec.append(list)
  }

  container.replaceChildren(sec)
}
