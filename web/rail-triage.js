/** 右侧注意力分诊台：需你处理 / 待审与待合并 / 推进中（WorkItem 分组）/ 历史归档与 409 阻塞直达。 */
import { createConfirmButton, el, formatDuration, keyedPatch } from './dom.js'
import { renderMarkdown } from './markdown.js'
import { highlightCode } from './vendor/hljs.js'

const ACTIVE_STATUSES = new Set(['running', 'queued'])
const NEEDS_YOU_STATUSES = new Set(['failed', 'waiting_quota', 'interrupted'])
const WI_LABELS = { working: '推进中', needs_you: '待拍板', ready_to_merge: '待合并', done: '已结单', cancelled: '已取消' }
const PHASE_LABELS = { provisioning: '建沙箱', preparing: '准备中', running: '运行中', diff_review: '复核中', waiting_quota: '限流退避', queued: '排队中' }
const railStateMap = new WeakMap()

export const isUnmergedWorktree = (t) => t?.editMode === 'worktree' && Boolean(t?.branch) && !t?.worktreeMergedAt && !t?.worktreeCleanedAt

export function clipSummaryText(raw, max = 260) {
  const text = String(raw || '').trim()
  if (!text) return ''
  const clipped = text.length > max
  let out = clipped ? text.slice(0, max) : text
  if ((clipped || out.endsWith('…')) && (out.match(/`/g) || []).length % 2 === 1) { const i = out.lastIndexOf('`'); if (i >= 0) out = out.slice(0, i).trimEnd() }
  return (clipped || out !== text) ? `${out.replace(/…+$/, '').trimEnd()}…` : out
}

export function computeDiffTotals(task) {
  const d = task?.delivery
  if (typeof d?.totalAdditions === 'number' || typeof d?.totalDeletions === 'number') return { additions: d.totalAdditions || 0, deletions: d.totalDeletions || 0 }
  let additions = 0, deletions = 0
  for (const p of d?.patches || []) {
    for (const line of String(p?.patch || '').split('\n')) {
      if (line.startsWith('+') && !line.startsWith('+++')) additions++
      else if (line.startsWith('-') && !line.startsWith('---')) deletions++
    }
  }
  return { additions, deletions }
}

/** 单一归类分诊：确保同一任务绝不跨区重复出现。 */
export function classifyTriage(state = {}) {
  const tasks = Array.isArray(state.tasks) ? state.tasks : []
  const rulings = (Array.isArray(state.rulings) ? state.rulings : []).filter(r => !r.status || r.status === 'pending')
  const rulingTaskIds = new Set(rulings.map(r => r.taskId).filter(Boolean))
  const retriedIds = new Set(tasks.map(t => t.retryOf).filter(Boolean))
  const unread = state.unreadTaskIds instanceof Set ? state.unreadTaskIds : new Set(state.unreadTaskIds || [])
  const needsYouTasks = [], review = [], working = [], archive = []
  for (const t of tasks) {
    if ((t.status === 'failed' || t.status === 'interrupted') && retriedIds.has(t.id)) archive.push(t)
    else if (NEEDS_YOU_STATUSES.has(t.status) || (t.status === 'waiting_approval' && !rulingTaskIds.has(t.id))) needsYouTasks.push(t)
    else if (t.status === 'waiting_approval' && rulingTaskIds.has(t.id)) continue
    else if (ACTIVE_STATUSES.has(t.status)) working.push(t)
    else if (Boolean(t.worktreeMergedAt)) archive.push(t)
    else if (unread.has(t.id) || isUnmergedWorktree(t)) review.push(t)
    else archive.push(t)
  }
  return { rulings, needsYouTasks, review, working, archive }
}

/** 将 WorkItem 409 blockers 解析为带一键直达动作的结构化条目。 */
export function parseWorkItemBlockers(blockers = [], item = {}, state = {}) {
  const tasks = Array.isArray(state.tasks) ? state.tasks : [], rulings = Array.isArray(state.rulings) ? state.rulings : []
  return (Array.isArray(blockers) ? blockers : []).map(raw => {
    const text = String(raw || '')
    const taskId = /(tk-[a-zA-Z0-9_-]+)/.exec(text)?.[1] || (item.taskIds || []).find(id => text.includes(id))
    const rulingId = /(rl-[a-zA-Z0-9_-]+)/.exec(text)?.[1] || (item.rulingIds || []).find(id => text.includes(id))
    if (/尚未合并|合并或清理/.test(text) && taskId) return { text, kind: 'merge', taskId, actions: ['去合并', '去审 Diff'] }
    if ((/裁决|pending/.test(text) && rulingId) || (rulingId && !taskId)) return { text, kind: 'ruling', rulingId, actions: ['去拍板'] }
    if (taskId) {
      const task = tasks.find(t => t.id === taskId)
      const pendingRuling = rulings.find(r => r.taskId === taskId && (!r.status || r.status === 'pending'))
      const actions = ['去审 Diff', '取消任务']
      if (task?.status === 'waiting_approval' && pendingRuling) actions.unshift('去拍板')
      return { text, kind: 'active_task', taskId, rulingId: pendingRuling?.id, actions }
    }
    return { text, kind: 'info', actions: [] }
  })
}

const fmtSec = (ms) => (!Number.isFinite(ms) || ms <= 0) ? '0s' : (ms < 60_000 ? `${Math.floor(ms / 1000)}s` : `${Math.floor(ms / 60_000)}m ${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}s`)

function syncRailTicker(container, ui) {
  const doc = container.ownerDocument || (typeof document !== 'undefined' ? document : null)
  const tick = () => {
    if (doc?.hidden || container.isConnected === false) { if (container.isConnected === false && ui.timer) { clearInterval(ui.timer); ui.timer = null } return }
    const now = Date.now()
    const eNodes = container.querySelectorAll?.('[data-live-elapsed]') || [], cNodes = container.querySelectorAll?.('[data-quota-countdown]') || []
    if (eNodes.length === 0 && cNodes.length === 0) { if (ui.timer) { clearInterval(ui.timer); ui.timer = null } return }
    for (const n of eNodes) { const ms = Date.parse(n.dataset?.elapsedSince || ''); if (Number.isFinite(ms)) n.textContent = fmtSec(Math.max(0, now - ms)) }
    for (const n of cNodes) { const ms = Date.parse(n.dataset?.retryAt || ''); if (Number.isFinite(ms)) n.textContent = ms > now ? `将在 ${fmtSec(ms - now)} 后重试` : '即将重试' }
  }
  const hasLive = (container.querySelectorAll?.('[data-live-elapsed],[data-quota-countdown]') || []).length > 0
  if (hasLive && !ui.timer && !doc?.hidden) ui.timer = setInterval(tick, 1000)
  if (!hasLive && ui.timer) { clearInterval(ui.timer); ui.timer = null }
}

async function runCardAction(errMap, key, fn, ctx) { errMap.delete(key); try { await fn(); await ctx.onRefresh?.() } catch (err) { errMap.set(key, err?.message || '操作失败'); ctx.rerender() } }
const taskErrBanner = (ctx, id) => { const m = ctx.ui?.taskErrors?.get(id); return m ? el('div', { className: 'triage-inline-err inline-banner banner-error', dataset: { taskError: id } }, m) : null }

function makeNeedsYouCard(entry, ctx) {
  if (entry.kind === 'ruling') {
    const r = entry.ruling
    return el('article', { className: 'triage-card is-urgent', dataset: { rulingId: r.id } },
      el('div', { className: 'row-between' },
        el('div', { className: 'meta-line' }, el('span', { className: 'harness-tag is-claude' }, '待裁决'), el('strong', null, r.toolName || r.kind || '人工拍板')),
        el('button', { className: 'btn btn-brass btn-xs', type: 'button', onClick: () => ctx.onOpenRuling?.(r) }, '去拍板'),
      ),
      el('div', { className: 'triage-copy' }, r.question || r.inputSummary || r.id),
      r.workspaceId ? el('div', { className: 'muted mono' }, r.workspaceId) : null,
    )
  }
  const t = entry.task, isQuota = t.status === 'waiting_quota'
  const retryOther = (ctx.state?.harnesses || []).find(h => h.available !== false && h.id !== t.harness)?.id
  return el('article', { className: 'triage-card is-failed', dataset: { taskId: t.id } },
    el('div', { className: 'row-between' },
      el('div', { className: 'meta-line' }, el('span', { className: 'harness-tag is-err' }, isQuota ? '限流退避' : '失败'), el('strong', null, t.title || t.id)),
      isQuota && t.nextRetryAt ? el('span', { className: 'status-text status-warn mono', dataset: { quotaCountdown: t.id, retryAt: t.nextRetryAt } }, '计算倒计时…') : null,
    ),
    t.error ? el('div', { className: 'inline-banner banner-error' }, t.error) : null,
    el('div', { className: 'card-actions' },
      typeof ctx.api?.retryTask === 'function' ? el('button', { className: 'btn btn-primary btn-xs', type: 'button', dataset: { retryTask: t.id }, onClick: () => void runCardAction(ctx.ui.taskErrors, t.id, () => ctx.api.retryTask(t.id, {}), ctx) }, '重试') : null,
      typeof ctx.api?.retryTask === 'function' && retryOther ? el('button', { className: 'btn btn-xs', type: 'button', dataset: { switchRetryTask: t.id }, onClick: () => void runCardAction(ctx.ui.taskErrors, t.id, () => ctx.api.retryTask(t.id, { harness: retryOther }), ctx) }, `换 ${retryOther} 重试`) : null,
      el('button', { className: 'btn btn-ghost btn-xs', type: 'button', onClick: () => ctx.onOpenInspector?.(t.id, 'stream') }, '详情'),
    ),
    taskErrBanner(ctx, t.id),
  )
}

function makeReviewCard(t, ctx) {
  const unread = ctx.state?.unreadTaskIds instanceof Set ? ctx.state.unreadTaskIds.has(t.id) : (ctx.state?.unreadTaskIds || []).includes(t.id)
  const unmerged = isUnmergedWorktree(t), { additions, deletions } = computeDiffTotals(t)
  const changedLen = Array.isArray(t.delivery?.changedFiles) ? t.delivery.changedFiles.length : (t.delivery?.patches?.length ?? null)
  const showDiffBtn = t.mode === 'coding' && ((changedLen ?? 0) > 0 || (unmerged && (!t.delivery || changedLen === null || changedLen > 0)))
  const briefText = t.delivery?.brief?.trim() ? clipSummaryText(t.delivery.brief, 480) : ''
  const summaryText = !briefText && t.delivery?.summary ? clipSummaryText(t.delivery.summary, 260) : ''
  const briefNode = briefText
    ? el('div', { className: 'report-body' }, renderMarkdown(briefText, { highlighter: highlightCode }))
    : (t.delivery?.briefStatus === 'pending' ? el('div', { className: 'muted' }, '正在提炼核心简报…')
      : (summaryText ? el('div', { className: 'report-body' }, renderMarkdown(summaryText, { highlighter: highlightCode })) : null))
  const mergeFn = ctx.api?.mergeTask ?? ctx.api?.mergeTaskWorktree, cleanFn = ctx.api?.cleanupTask ?? ctx.api?.cleanupTaskWorktree
  return el('article', { className: 'triage-card report-card', dataset: { taskId: t.id } },
    el('div', { className: 'row-between' },
      el('div', { className: 'meta-line' }, t.workspaceId ? el('span', { className: 'harness-tag' }, t.workspaceId) : null, el('strong', null, t.title || t.id), t.worktreeMergedAt ? el('span', { className: 'status-text status-ok', dataset: { mergedBadge: t.id } }, '已合并') : null, (additions > 0 || deletions > 0) ? el('span', { className: 'mono muted' }, `+${additions}/-${deletions}`) : null),
      unread ? el('button', { className: 'btn btn-ghost btn-xs', type: 'button', dataset: { markRead: t.id }, onClick: async () => { try { await ctx.api?.markTaskRead?.(t.id) } catch (err) { ctx.ui.taskErrors.set(t.id, err?.message || '标记已阅失败'); ctx.rerender() } } }, '已阅') : null,
    ),
    briefNode,
    el('div', { className: 'card-actions' },
      ...(showDiffBtn ? [el('button', { className: 'btn btn-sm', type: 'button', dataset: { reviewDiff: t.id }, onClick: () => ctx.onOpenInspector?.(t.id, 'diff') }, '审 Diff'), el('button', { className: 'btn btn-ghost btn-xs', type: 'button', dataset: { fullReport: t.id }, onClick: () => ctx.onOpenInspector?.(t.id, 'report') }, '完整报告')] : [el('button', { className: 'btn btn-sm', type: 'button', dataset: { viewDetail: t.id }, onClick: () => ctx.onOpenInspector?.(t.id, 'report') }, '查看详情')]),
      unmerged && mergeFn ? el('button', { className: 'btn btn-primary btn-xs', type: 'button', dataset: { mergeTask: t.id }, onClick: () => void runCardAction(ctx.ui.taskErrors, t.id, () => mergeFn(t.id), ctx) }, '合并') : null,
      unmerged && cleanFn ? createConfirmButton({ label: '丢弃', confirmLabel: '确认丢弃？', className: 'btn btn-danger-ghost btn-xs', onConfirm: () => void runCardAction(ctx.ui.taskErrors, t.id, () => (ctx.api.cleanupTask ? ctx.api.cleanupTask(t.id, { discardUnmerged: true }) : ctx.api.cleanupTaskWorktree(t.id, true)), ctx) }) : null,
    ),
    taskErrBanner(ctx, t.id),
  )
}

function makeWorkingGroup(group, ctx) {
  const wi = group.workItem
  const box = el('div', { className: 'working-group', dataset: { workItemGroup: group.key } },
    wi ? el('div', { className: 'meta-line muted' }, el('span', { className: 'mono' }, `#${wi.number}`), el('strong', null, wi.title)) : null,
  )
  for (const t of group.tasks) {
    const tool = ctx.state?.taskTools?.get?.(t.id) || ctx.state?.taskToolHistory?.get?.(t.id)?.slice(-1)[0]
    const elapsedMs = t.createdAt ? Math.max(0, Date.now() - Date.parse(t.createdAt)) : 0
    box.append(el('article', { className: 'triage-card live-worker-card', dataset: { taskId: t.id } },
      el('div', { className: 'row-between' },
        el('button', { className: 'triage-title-btn', type: 'button', onClick: () => ctx.onOpenInspector?.(t.id, 'stream') },
          el('span', { className: 'status-dot dot-ok' }), el('span', { className: 'harness-tag is-dsh' }, PHASE_LABELS[t.phase || t.status] || t.status), el('strong', null, t.title || t.id)),
        el('div', { className: 'card-actions' },
          t.createdAt ? el('span', { className: 'mono muted', dataset: { liveElapsed: t.id, elapsedSince: t.createdAt } }, fmtSec(elapsedMs)) : null,
          typeof ctx.api?.cancelTask === 'function' ? el('button', { className: 'btn btn-danger-ghost btn-xs', type: 'button', dataset: { cancelTask: t.id }, onClick: () => void runCardAction(ctx.ui.taskErrors, t.id, () => ctx.api.cancelTask(t.id), ctx) }, '中止') : null,
        ),
      ),
      tool ? el('div', { className: 'muted mono' }, `${tool.toolName || 'tool'}${tool.summary ? ` · ${tool.summary}` : ''}`) : null,
      taskErrBanner(ctx, t.id),
    ))
  }
  return box
}

function makeWorkItemCard(item, ui, ctx) {
  const blockers = ui.wiBlockers.get(item.id) || [], errText = ui.wiErrors.get(item.id) || ''
  const isClosed = item.status === 'done' || item.status === 'cancelled'
  const card = el('article', { className: 'triage-card workitem-card', dataset: { workItemId: item.id } },
    el('div', { className: 'row-between' },
      el('div', { className: 'meta-line' }, el('span', { className: 'mono muted' }, `#${item.number ?? item.id}`), el('span', { className: 'status-text' }, WI_LABELS[item.status] || item.status), item.workspaceId ? el('span', { className: 'harness-tag' }, item.workspaceId) : null, el('strong', null, item.title || item.id)),
      !isClosed && typeof ctx.api?.closeWorkItem === 'function' ? el('button', {
        className: 'btn btn-sm', type: 'button', dataset: { closeWorkItem: item.id },
        onClick: async () => {
          ui.wiBlockers.delete(item.id); ui.wiErrors.delete(item.id)
          try { await ctx.api.closeWorkItem(item.id, {}); await ctx.onRefresh?.() }
          catch (err) {
            if (err?.status === 409 && Array.isArray(err.body?.blockers)) ui.wiBlockers.set(item.id, parseWorkItemBlockers(err.body.blockers, item, ctx.state))
            else ui.wiErrors.set(item.id, err?.message || '结单失败')
            ctx.rerender()
          }
        },
      }, '结单') : null,
    ),
    item.doneMeans ? el('div', { className: 'contract-copy muted' }, `验收：${item.doneMeans}`) : null,
  )
  if ((item.taskIds?.length || 0) + (item.rulingIds?.length || 0) > 0) {
    card.append(el('div', { className: 'card-actions' },
      ...(item.taskIds || []).map(tid => el('button', { className: 'btn btn-ghost btn-xs mono', type: 'button', dataset: { jumpTask: tid }, onClick: () => ctx.onOpenInspector?.(tid, 'diff') }, tid)),
      ...(item.rulingIds || []).map(rid => el('button', { className: 'btn btn-ghost btn-xs mono', type: 'button', dataset: { jumpRuling: rid }, onClick: () => ctx.onOpenRuling?.((ctx.state?.rulings || []).find(x => x.id === rid) || { id: rid }) }, rid)),
    ))
  }
  for (const b of blockers) {
    const actRow = el('div', { className: 'card-actions' }, ...b.actions.map(label => el('button', {
      className: 'btn btn-xs', type: 'button', dataset: { blockerAction: label },
      onClick: async () => {
        if (label === '去合并' && b.taskId) await runCardAction(ui.wiErrors, item.id, () => (ctx.api?.mergeTask ?? ctx.api?.mergeTaskWorktree)?.(b.taskId), ctx)
        else if (label === '去审 Diff' && b.taskId) ctx.onOpenInspector?.(b.taskId, 'diff')
        else if (label === '去拍板') ctx.onOpenRuling?.((ctx.state?.rulings || []).find(r => r.id === b.rulingId) || { id: b.rulingId })
        else if (label === '取消任务' && b.taskId) await runCardAction(ui.wiErrors, item.id, () => ctx.api?.cancelTask?.(b.taskId), ctx)
      },
    }, label)))
    card.append(el('div', { className: 'inline-banner banner-warn wi-blocker-row', dataset: { blockerKind: b.kind } }, el('div', null, b.text), b.actions.length ? actRow : null))
  }
  if (errText) card.append(el('div', { className: 'triage-inline-err inline-banner banner-error', dataset: { workItemError: item.id } }, errText))
  return card
}

function ensureShell(container, ui) {
  if (container.dataset?.triageReady === '1') return railStateMap.get(container)
  container.dataset.triageReady = '1'
  const mkZone = (key, title) => {
    const list = el('div', { className: 'triage-zone-list' }), head = el('h3', { className: 'triage-zone-title' }, title)
    return { sec: el('section', { className: 'triage-zone drawer-section', dataset: { triageZone: key } }, head, list), head, list }
  }
  const shell = { zNeeds: mkZone('needs-you', '需你处理'), zReview: mkZone('review', '待审与待合并'), zWorking: mkZone('working', '推进中'), zWi: mkZone('workitems', '事项跟踪'), archDet: null, wsSel: null, archList: null, ui, ctx: null }
  const wsSel = el('select', { className: 'select select-sm', dataset: { archiveWsFilter: '1' }, onChange: e => { ui.archWs = e.target.value; shell.ctx?.rerender() } })
  const stSel = el('select', { className: 'select select-sm', dataset: { archiveStatusFilter: '1' }, onChange: e => { ui.archStatus = e.target.value; shell.ctx?.rerender() } },
    el('option', { value: '' }, '全部状态'), el('option', { value: 'completed' }, '已完成'), el('option', { value: 'cancelled' }, '已取消'))
  const archList = el('div', { className: 'triage-zone-list' })
  const archDet = el('details', { className: 'triage-archive details-box', dataset: { triageZone: 'archive' } }, el('summary', null, '历史归档'), el('div', { className: 'field-row' }, wsSel, stSel), archList)
  const promptIn = el('input', { className: 'input', type: 'text', placeholder: '输入子任务指令…', onInput: e => { ui.dispPrompt = e.target.value } })
  const modeSel = el('select', { className: 'select select-sm', onChange: e => { ui.dispMode = e.target.value } }, el('option', { value: 'coding' }, 'coding'), el('option', { value: 'readonly' }, 'readonly'))
  const dispErr = el('div', { className: 'triage-inline-err inline-banner banner-error', hidden: true })
  const dispDet = el('details', { className: 'triage-dispatch details-box', dataset: { triageZone: 'dispatch' } },
    el('summary', null, '手动派发任务'),
    el('div', { className: 'field-row' }, modeSel, el('button', {
      className: 'btn btn-primary btn-sm', type: 'button', dataset: { manualDispatchBtn: '1' },
      onClick: async () => {
        const cur = shell.ctx, prompt = ui.dispPrompt.trim()
        if (!prompt || typeof cur?.api?.startTask !== 'function') return
        dispErr.hidden = true
        try {
          await cur.api.startTask({ mode: ui.dispMode, prompt, title: prompt.slice(0, 32), ...(cur.state?.activeWorkspaceId ? { workspaceId: cur.state.activeWorkspaceId } : {}) })
          ui.dispPrompt = ''; promptIn.value = ''; await cur.onRefresh?.()
        } catch (err) { dispErr.textContent = err?.message || '启动任务失败'; dispErr.hidden = false }
      },
    }, '启动')),
    promptIn, dispErr,
  )
  Object.assign(shell, { archDet, wsSel, archList })
  container.replaceChildren(shell.zNeeds.sec, shell.zReview.sec, shell.zWorking.sec, shell.zWi.sec, archDet, dispDet)
  railStateMap.set(container, shell)
  return shell
}

const hasArmedConfirm = (n) => Boolean(n.querySelector?.('[data-confirm-armed="true"],[data-armed="true"],[data-armed="1"]'))
function patchZone(zone, title, items, keyFn, buildFn) {
  zone.sec.hidden = items.length === 0
  zone.head.textContent = title
  keyedPatch(zone.list, items, keyFn, buildFn, (n, item) => {
    if (hasArmedConfirm(n) && (item?.editMode !== 'worktree' || isUnmergedWorktree(item))) return
    const f = buildFn(item); n.className = f.className; n.replaceChildren(...f.children)
  })
}

export function renderTriageRail(container, { state, api, onOpenInspector, onOpenRuling, onRefresh } = {}) {
  if (!container) return
  let ui = railStateMap.get(container)?.ui
  if (!ui) ui = { wiBlockers: new Map(), wiErrors: new Map(), taskErrors: new Map(), archWs: '', archStatus: '', dispMode: 'coding', dispPrompt: '', wsSig: '', timer: null }
  const ctx = { state, api, ui, onOpenInspector, onOpenRuling, onRefresh, rerender: () => renderTriageRail(container, { state, api, onOpenInspector, onOpenRuling, onRefresh }) }
  const shell = ensureShell(container, ui)
  shell.ctx = ctx
  const { rulings, needsYouTasks, review, working, archive } = classifyTriage(state)

  const needsItems = [...rulings.map(r => ({ key: `r:${r.id}`, kind: 'ruling', ruling: r })), ...needsYouTasks.map(t => ({ key: `t:${t.id}`, kind: 'task', task: t }))]
  patchZone(shell.zNeeds, `需你处理 (${needsItems.length})`, needsItems, x => x.key, x => makeNeedsYouCard(x, ctx))
  patchZone(shell.zReview, `待审与待合并 (${review.length})`, review, t => t.id, t => makeReviewCard(t, ctx))

  const wiById = new Map((state?.workItems || []).map(w => [w.id, w])), groupsMap = new Map()
  for (const t of working) {
    const k = t.workItemId || '__standalone__'
    if (!groupsMap.has(k)) groupsMap.set(k, { key: k, workItem: wiById.get(k) || null, tasks: [] })
    groupsMap.get(k).tasks.push(t)
  }
  patchZone(shell.zWorking, `推进中 (${working.length})`, [...groupsMap.values()], g => g.key, g => makeWorkingGroup(g, ctx))

  const openWis = (state?.workItems || []).filter(w => w.status !== 'done' && w.status !== 'cancelled')
  patchZone(shell.zWi, `事项跟踪 (${openWis.length})`, openWis, w => w.id, w => makeWorkItemCard(w, ui, ctx))

  const workspaces = state?.settings?.workspaces || [], wsSig = workspaces.map(w => w.id).join('|')
  if (wsSig !== ui.wsSig) {
    ui.wsSig = wsSig
    shell.wsSel.replaceChildren(el('option', { value: '' }, '全部工作区'), ...workspaces.map(w => el('option', { value: w.id, selected: ui.archWs === w.id }, w.id)))
  }
  const filteredArch = archive.filter(t => (!ui.archWs || t.workspaceId === ui.archWs) && (!ui.archStatus || t.status === ui.archStatus))
  shell.archDet.hidden = archive.length === 0
  const syncArch = (n, t) => n.replaceChildren(el('span', { className: 'meta-line' }, el('span', null, t.title || t.id), t.worktreeMergedAt ? el('span', { className: 'status-text status-ok', dataset: { mergedBadge: t.id } }, '已合并') : null), el('span', { className: 'mono muted' }, `${t.workspaceId || ''} ${formatDuration(t.delivery?.durationMs)}`))
  keyedPatch(shell.archList, filteredArch, t => t.id, t => { const b = el('button', { className: 'triage-arch-row row-between', type: 'button', dataset: { archiveTask: t.id }, onClick: () => ctx.onOpenInspector?.(t.id, 'report') }); syncArch(b, t); return b }, syncArch)

  syncRailTicker(container, ui)
}
