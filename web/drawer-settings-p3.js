/** 设置抽屉 Stage 7 子模块：联网检索配置（Web Search）与零 Token 巡检调度器（Patrol）。 */
import { api, el } from './api.js'

const WEB_PROVIDERS = [
  ['auto', 'auto（自动）'],
  ['bing-rss', 'bing-rss（免密钥 Bing RSS）'],
  ['tavily', 'tavily'],
  ['brave', 'brave'],
  ['bocha', 'bocha'],
  ['searxng', 'searxng（自建 SearXNG）'],
]

const draft = {
  fetching: false, lastFetch: 0, lastPaused: null, webLoaded: false,
  wsDirty: false, wsEnabled: false, wsProvider: 'auto', wsBaseUrl: '', wsApiKey: '', clearApiKey: false, wsBanner: null,
  patrolBusy: false, patrolBanner: null, confirmJobId: null, formOpen: false,
  pName: '', pWs: '', pCmd: '', pAction: 'notify',
}

const banner = (info) => info ? el('div', { className: `inline-banner banner-${info.kind}` }, info.text) : null
const field = (label, ctrl) => el('label', { className: 'field' }, label, ctrl)

async function loadStage7Settings(state, rerender) {
  draft.fetching = true
  draft.lastFetch = Date.now()
  try {
    const [ws, patrol] = await Promise.all([
      api.webSearch?.().catch(() => null) ?? null,
      api.patrolStatus?.().catch(() => null) ?? null,
    ])
    if (ws !== null && ws !== undefined) state.webSearch = ws
    if (patrol !== null && patrol !== undefined) state.patrol = patrol
  } finally {
    draft.lastFetch = Date.now()
    draft.webLoaded = true
    draft.fetching = false
  }
  rerender()
}

function renderWebSearchSection(state, rerender) {
  const cfg = state.webSearch
  const webLoaded = draft.webLoaded || Boolean(cfg)
  if (cfg && !draft.wsDirty) {
    draft.wsEnabled = cfg.enabled !== false
    draft.wsProvider = cfg.provider || 'auto'
    draft.wsBaseUrl = cfg.baseUrl || ''
  }

  const enabledChk = el('label', { className: 'check-inline' },
    el('input', {
      id: 'ws-web-enabled', type: 'checkbox', checked: webLoaded ? draft.wsEnabled : false, disabled: !webLoaded,
      onChange: e => { draft.wsDirty = true; draft.wsEnabled = Boolean(e.target.checked) },
    }),
    webLoaded ? '启用联网检索' : '读取中…',
  )
  const clearChk = cfg?.keyConfigured ? el('label', { className: 'check-inline' },
    el('input', {
      id: 'ws-web-clear-key', type: 'checkbox', checked: draft.clearApiKey,
      onChange: e => { draft.wsDirty = true; draft.clearApiKey = Boolean(e.target.checked) },
    }),
    '清除已存密钥',
  ) : null

  const provSel = el('select', {
    className: 'select mono', id: 'ws-web-provider',
    onChange: e => { draft.wsDirty = true; draft.wsProvider = e.target.value; rerender() },
  }, ...WEB_PROVIDERS.map(([v, label]) => el('option', { value: v, selected: draft.wsProvider === v }, label)))

  const urlIn = el('input', {
    className: 'input mono', id: 'ws-web-url', placeholder: 'https://searxng.example.com（仅 SearXNG 需要）',
    value: draft.wsBaseUrl, onInput: e => { draft.wsDirty = true; draft.wsBaseUrl = e.target.value },
  })
  const keyIn = el('input', {
    className: 'input mono', id: 'ws-web-key', type: 'password',
    placeholder: cfg?.keyConfigured ? `已配置（${cfg.keyMasked || '****'}），留空保留` : '输入 API Key（auto/bing-rss 可留空）',
    value: draft.wsApiKey, onInput: e => { draft.wsDirty = true; draft.wsApiKey = e.target.value },
  })

  const saveBtn = el('button', {
    className: 'btn btn-primary btn-sm', id: 'btn-save-web-search', type: 'button',
    onClick: async () => {
      try {
        const body = {
          enabled: draft.wsEnabled,
          provider: draft.wsProvider,
          baseUrl: draft.wsBaseUrl.trim(),
          ...(draft.wsApiKey.trim() ? { apiKey: draft.wsApiKey.trim() } : {}),
          ...(draft.clearApiKey ? { clearApiKey: true } : {}),
        }
        state.webSearch = await api.saveWebSearch(body)
        draft.wsDirty = false; draft.wsApiKey = ''; draft.clearApiKey = false
        draft.wsBanner = { kind: 'ok', text: `已保存联网检索配置（${state.webSearch?.provider || draft.wsProvider}）` }
      } catch (err) { draft.wsBanner = { kind: 'error', text: `保存失败：${err.message}` } }
      rerender()
    },
  }, '保存联网配置')

  const testBtn = el('button', {
    className: 'btn btn-sm', id: 'btn-test-web-search', type: 'button',
    onClick: async () => {
      draft.wsBanner = { kind: 'info', text: '正在测试联网检索连通性…' }; rerender()
      try {
        const res = await api.testWebSearch({ query: 'OpenAI API' })
        draft.wsBanner = res?.ok
          ? { kind: 'ok', text: `联网测试成功 · ${res.provider} 返回 ${res.count ?? 0} 条 (${res.durationMs ?? 0}ms)` }
          : { kind: 'error', text: `联网测试失败：${res?.error || '未知错误'}` }
      } catch (err) { draft.wsBanner = { kind: 'error', text: `测试异常：${err.message}` } }
      rerender()
    },
  }, '测试联网')

  return el('section', { className: 'drawer-section', dataset: { section: 'web-search' } },
    el('div', { className: 'section-head' }, el('h2', null, '联网检索（Web Search）'), enabledChk),
    el('div', { className: 'field-row' }, field('搜索引擎 Provider', provSel), field('API Key（脱敏存储）', keyIn)),
    field('Base URL（SearXNG 必填）', urlIn),
    el('div', { className: 'card-actions' }, saveBtn, testBtn, clearChk),
    banner(draft.wsBanner),
  )
}

function renderPatrolSection(state, rerender) {
  const patrol = state.patrol
  const workspaces = state.settings?.workspaces ?? []
  if (!draft.pWs && workspaces.length > 0) draft.pWs = workspaces[0].id

  const gatePaused = Boolean(patrol?.paused ?? state.settings?.paused)
  const gateTag = patrol
    ? el('span', { className: `status-text ${gatePaused ? 'status-warn' : 'status-ok'}`, dataset: { patrolGate: '1' } }, `总闸状态：${gatePaused ? '暂停中' : '运行中'}`)
    : el('span', { className: 'status-text status-muted' }, '正在读取巡检状态…')

  const pauseBtn = el('button', {
    className: `btn btn-sm${gatePaused ? ' btn-primary' : ''}`, id: 'btn-patrol-pause-toggle', type: 'button',
    disabled: draft.patrolBusy || !patrol,
    onClick: async () => {
      draft.patrolBusy = true; rerender()
      try {
        const nextPaused = !gatePaused
        state.settings = await api.patchSettings({ paused: nextPaused })
        draft.lastPaused = Boolean(state.settings?.paused)
        state.patrol = await api.patrolStatus().catch(() => ({ ...(state.patrol || {}), paused: nextPaused }))
        draft.patrolBanner = { kind: 'ok', text: nextPaused ? '已暂停巡检总闸' : '已恢复巡检总闸运行' }
      } catch (err) { draft.patrolBanner = { kind: 'error', text: `切换总闸失败：${err.message}` } }
      draft.patrolBusy = false; rerender()
    },
  }, gatePaused ? '恢复运行' : '暂停总闸')

  const runBtn = el('button', {
    className: 'btn btn-primary btn-sm', id: 'btn-patrol-run', type: 'button', disabled: draft.patrolBusy,
    onClick: async () => {
      draft.patrolBusy = true; draft.patrolBanner = { kind: 'info', text: '正在执行一轮零 Token 巡检…' }; rerender()
      try {
        const res = await api.runPatrol({ force: true })
        state.patrol = await api.patrolStatus().catch(() => state.patrol)
        draft.patrolBanner = res?.paused
          ? { kind: 'warn', text: '总闸暂停中，本轮巡检已跳过' }
          : { kind: 'ok', text: `巡检完成 · 本轮检查 ${(res?.ran ?? []).length} 项任务` }
      } catch (err) { draft.patrolBanner = { kind: 'error', text: `巡检失败：${err.message}` } }
      draft.patrolBusy = false; rerender()
    },
  }, draft.patrolBusy ? '巡检中…' : '立即巡检')

  const customById = new Map((patrol?.customJobs ?? []).map(c => [c.id, c]))
  const jobs = patrol?.jobs ?? []
  const jobList = jobs.length === 0
    ? el('div', { className: 'muted' }, patrol ? '暂无已注册巡检任务。' : '正在加载巡检任务…')
    : el('div', { className: 'row-list' }, ...jobs.map(j => {
        const id = j.jobId || j.id
        const custom = customById.get(id)
        const isCustom = j.kind === 'custom' || Boolean(custom)
        const confirming = draft.confirmJobId === id
        const delBtns = !isCustom ? [] : (confirming ? [
          el('button', {
            className: 'btn btn-danger btn-xs', type: 'button', dataset: { confirmDeletePatrol: id },
            onClick: async () => {
              draft.confirmJobId = null
              try {
                const res = await api.deletePatrolJob(id)
                if (res?.status) state.patrol = res.status
                draft.patrolBanner = { kind: 'ok', text: `已删除自定义巡检 ${j.name || id}` }
              } catch (err) { draft.patrolBanner = { kind: 'error', text: `删除失败：${err.message}` } }
              rerender()
            },
          }, '确认删除'),
          el('button', { className: 'btn btn-xs', type: 'button', onClick: () => { draft.confirmJobId = null; rerender() } }, '取消'),
        ] : [
          el('button', { className: 'btn btn-xs btn-ghost', type: 'button', dataset: { deletePatrol: id }, onClick: () => { draft.confirmJobId = id; rerender() } }, '删除'),
        ])
        const trigCount = j.triggerCount ?? j.triggeredCount ?? 0
        const errText = j.lastPrecheckResult === 'error' ? j.lastError : ''
        const summary = j.lastSummary || errText || (custom ? `${custom.workspaceId} · ${custom.precheckCommand}` : '')
        return el('article', { className: 'list-row', dataset: { patrolJob: id } },
          el('div', { className: 'row-between' },
            el('div', { className: 'meta-line' },
              el('strong', null, j.name || id),
              el('span', { className: 'mono muted' }, isCustom ? '自定义' : '内置'),
              j.lastPrecheckResult ? el('span', { className: `status-text ${j.lastPrecheckResult === 'error' ? 'status-err' : j.lastPrecheckResult === 'triggered' ? 'status-warn' : 'status-ok'}` }, j.lastPrecheckResult) : null,
              el('span', { className: 'mono muted' }, `运行 ${j.runCount ?? 0} / 触发 ${trigCount}`),
            ),
            el('div', { className: 'card-actions' }, ...delBtns),
          ),
          summary ? el('div', { className: 'muted mono' }, summary) : null,
        )
      }))

  const wsSel = el('select', { className: 'select mono', id: 'patrol-ws', onChange: e => { draft.pWs = e.target.value } },
    ...(workspaces.length ? workspaces.map(w => el('option', { value: w.id, selected: draft.pWs === w.id }, w.id)) : [el('option', { value: '' }, '请先添加工作区')]),
  )
  const actionSel = el('select', { className: 'select mono', id: 'patrol-action', onChange: e => { draft.pAction = e.target.value } },
    el('option', { value: 'notify', selected: draft.pAction === 'notify' }, 'notify（仅提醒）'),
    el('option', { value: 'readonly_task', selected: draft.pAction === 'readonly_task' }, 'readonly_task（派只读排查）'),
  )
  const addForm = el('details', { className: 'details-box', open: draft.formOpen, onToggle: e => { draft.formOpen = Boolean(e.currentTarget.open) } },
    el('summary', null, '新增自定义 --precheck 巡检（断网 Seatbelt 只读预检）'),
    el('div', { className: 'drawer-section' },
      el('div', { className: 'field-row' },
        field('任务名称', el('input', { className: 'input', id: 'patrol-name', placeholder: '如 未推送提交检查', value: draft.pName, onInput: e => { draft.pName = e.target.value } })),
        field('目标工作区', wsSel),
      ),
      el('div', { className: 'field-row' },
        field('预检命令（非零退出触发）', el('input', { className: 'input mono', id: 'patrol-cmd', placeholder: 'git status --porcelain', value: draft.pCmd, onInput: e => { draft.pCmd = e.target.value } })),
        field('触发动作', actionSel),
      ),
      el('div', { className: 'card-actions' }, el('button', {
        className: 'btn btn-primary btn-sm', id: 'btn-patrol-add', type: 'button',
        onClick: async () => {
          try {
            const res = await api.savePatrolJob({ name: draft.pName.trim(), workspaceId: draft.pWs, precheckCommand: draft.pCmd.trim(), action: draft.pAction })
            if (res?.status) state.patrol = res.status
            draft.pName = ''; draft.pCmd = ''
            draft.patrolBanner = { kind: 'ok', text: `已添加巡检任务 ${res?.job?.name || ''}` }
          } catch (err) { draft.patrolBanner = { kind: 'error', text: `创建失败：${err.message}` } }
          rerender()
        },
      }, '添加巡检任务')),
    ),
  )

  return el('section', { className: 'drawer-section', dataset: { section: 'patrol' } },
    el('div', { className: 'section-head' }, el('h2', null, '零 Token 巡检调度器（Patrol）'), el('div', { className: 'card-actions' }, gateTag, pauseBtn, runBtn)),
    jobList,
    addForm,
    banner(draft.patrolBanner),
  )
}

export function renderStage7SettingsSections(state, _actions, rerender) {
  const paused = Boolean(state.settings?.paused)
  const stale = Date.now() - draft.lastFetch > 3000
  const pausedChanged = draft.lastPaused !== paused
  if (!draft.fetching && (state.webSearch === undefined || state.patrol === undefined || stale || pausedChanged)) {
    draft.lastPaused = paused
    void loadStage7Settings(state, rerender)
  }
  return [renderWebSearchSection(state, rerender), renderPatrolSection(state, rerender)]
}
