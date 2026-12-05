/** 抽屉 Tab 3：BYOK 模型接口（正交获取模型/连通探活、密钥脱敏、就地二次确认）、4 角色路由与工作区管理。 */
import { api, el } from './api.js'

const PROTOCOLS = ['openai-completions', 'openai-responses', 'anthropic-messages', 'google-generative-ai']
const ROLES = [
  ['secretary', '秘书主会话'],
  ['fastWorker', '只读轻轨 Worker'],
  ['codingWorker', '编码重轨 Worker'],
  ['dreamer', '记忆做梦 Dreamer'],
]

const emptyDraft = () => ({
  editingId: null, id: '', name: '', api: 'openai-completions', baseUrl: '', apiKey: '',
  models: [], discovered: [], probeModel: '', fetchBanner: null, probeBanner: null, saveBanner: null,
})

const draft = { ...emptyDraft(), roleBanner: null, wsBanner: null, confirmProv: null, confirmWs: null }

const banner = (info) => info ? el('div', { className: `inline-banner banner-${info.kind}` }, info.text) : null
const field = (label, ctrl) => el('label', { className: 'field' }, label, ctrl)

function confirmDelete(isConfirming, label, onAsk, onCancel, onConfirm) {
  if (!isConfirming) return [el('button', { className: 'btn btn-sm btn-danger', type: 'button', onClick: onAsk }, label)]
  return [
    el('button', { className: 'btn btn-sm btn-danger', type: 'button', onClick: onConfirm }, `确认${label}`),
    el('button', { className: 'btn btn-sm', type: 'button', onClick: onCancel }, '取消'),
  ]
}

function renderProviderSection(state, actions, rerender) {
  const sec = el('section', { className: 'section-card' },
    el('div', { className: 'section-head' },
      el('h3', null, 'BYOK 模型接口'),
      draft.editingId ? el('button', { className: 'btn btn-ghost btn-sm', type: 'button', onClick: () => { Object.assign(draft, emptyDraft()); rerender() } }, '新建接口') : null,
    ),
  )

  for (const p of state.providers) {
    sec.append(el('div', { className: 'card', dataset: { providerCard: p.id } },
      el('div', { className: 'row-between' },
        el('div', { className: 'tag-row' },
          el('strong', null, p.name || p.id),
          el('span', { className: 'badge mono' }, p.id),
          el('span', { className: 'badge' }, p.api),
          el('span', { className: 'badge mono' }, p.keyConfigured ? (p.keyMasked || '已配密钥') : '无密钥'),
        ),
        el('div', { className: 'card-actions' },
          el('button', {
            className: 'btn btn-sm', type: 'button',
            onClick: () => {
              Object.assign(draft, emptyDraft(), {
                editingId: p.id, id: p.id, name: p.name, api: p.api, baseUrl: p.baseUrl,
                models: (p.models ?? []).map(m => m.id), probeModel: p.models?.[0]?.id ?? '',
              })
              rerender()
            },
          }, '编辑'),
          ...confirmDelete(
            draft.confirmProv === p.id, '删除',
            () => { draft.confirmProv = p.id; rerender() },
            () => { draft.confirmProv = null; rerender() },
            async () => { draft.confirmProv = null; await api.removeProvider(p.id); await actions.refreshAll(); rerender() },
          ),
        ),
      ),
      el('div', { className: 'muted mono' }, `${p.baseUrl} · ${(p.models ?? []).length} 个模型`),
    ))
  }

  const idIn = el('input', { className: 'input mono', id: 'prov-id', placeholder: '如 local / openai', value: draft.id, disabled: Boolean(draft.editingId), onInput: e => { draft.id = e.target.value } })
  const nameIn = el('input', { className: 'input', id: 'prov-name', placeholder: '显示名称', value: draft.name, onInput: e => { draft.name = e.target.value } })
  const apiSel = el('select', { className: 'select mono', id: 'prov-api', onChange: e => { draft.api = e.target.value } }, ...PROTOCOLS.map(p => el('option', { value: p, selected: draft.api === p }, p)))
  const urlIn = el('input', { className: 'input mono', id: 'prov-url', placeholder: 'https://api.example.com/v1', value: draft.baseUrl, onInput: e => { draft.baseUrl = e.target.value } })
  const keyIn = el('input', { className: 'input mono', id: 'prov-key', type: 'password', placeholder: draft.editingId ? '留空保留已保存密钥' : 'sk-...', value: draft.apiKey, onInput: e => { draft.apiKey = e.target.value } })
  const modelsIn = el('input', { className: 'input mono', id: 'prov-models', placeholder: '逗号分隔模型 ID，或点获取模型', value: draft.models.join(', '), onInput: e => { draft.models = e.target.value.split(',').map(s => s.trim()).filter(Boolean) } })
  const probeIn = el('input', { className: 'input mono', id: 'prov-probe-model', placeholder: '待探活模型 ID', value: draft.probeModel || draft.models[0] || '', onInput: e => { draft.probeModel = e.target.value } })

  const credPayload = () => ({ ...(draft.editingId ? { providerId: draft.editingId } : {}), baseUrl: draft.baseUrl.trim(), ...(draft.apiKey.trim() ? { apiKey: draft.apiKey.trim() } : {}) })

  const fetchBtn = el('button', {
    className: 'btn btn-sm', id: 'btn-fetch-models', type: 'button',
    onClick: async (e) => {
      e.currentTarget.disabled = true
      draft.fetchBanner = { kind: 'info', text: '正在向 /models 拉取清单…' }
      rerender()
      try {
        const res = await api.fetchModels(credPayload())
        if (!res.ok) { draft.fetchBanner = { kind: 'error', text: `获取模型失败：${res.error || '未知错误'}` } }
        else {
          draft.discovered = (res.models ?? []).map(m => m.id)
          if (!draft.models.length && draft.discovered.length) draft.models = [...draft.discovered]
          if (!draft.probeModel && draft.discovered[0]) draft.probeModel = draft.discovered[0]
          draft.fetchBanner = { kind: 'ok', text: `已获取 ${draft.discovered.length} 个模型（尚未验证连通性）` }
        }
      } catch (err) { draft.fetchBanner = { kind: 'error', text: `获取模型异常：${err.message}` } }
      rerender()
    },
  }, '获取模型')

  const probeBtn = el('button', {
    className: 'btn btn-sm', id: 'btn-probe-model', type: 'button',
    onClick: async (e) => {
      const targetModel = (draft.probeModel || draft.models[0] || '').trim()
      if (!targetModel) { draft.probeBanner = { kind: 'warn', text: '请先填写或选择一个待探活模型 ID' }; rerender(); return }
      e.currentTarget.disabled = true
      draft.probeBanner = { kind: 'info', text: `正在向 ${targetModel} 发送 1-token 探活…` }
      rerender()
      try {
        const res = await api.probeModel({ ...credPayload(), model: targetModel, api: draft.api })
        draft.probeBanner = res.ok
          ? { kind: 'ok', text: `连通正常 · ${res.model} (${res.latencyMs} ms)` }
          : { kind: 'error', text: `连通失败 · ${res.error || `HTTP ${res.status}`} (${res.latencyMs} ms)` }
      } catch (err) { draft.probeBanner = { kind: 'error', text: `探活异常：${err.message}` } }
      rerender()
    },
  }, '检测连通')

  const saveBtn = el('button', {
    className: 'btn btn-primary btn-sm', id: 'btn-save-provider', type: 'button',
    onClick: async () => {
      const id = draft.id.trim(), baseUrl = draft.baseUrl.trim(), models = draft.models.map(m => ({ id: m, name: m }))
      if (!id || !baseUrl || !models.length) { draft.saveBanner = { kind: 'error', text: '请完整填写接口 ID、Base URL 和至少一个模型 ID' }; rerender(); return }
      try {
        await api.upsertProvider(id, { name: draft.name.trim() || id, api: draft.api, baseUrl, ...(draft.apiKey.trim() ? { apiKey: draft.apiKey.trim() } : {}), models })
        draft.editingId = id; draft.apiKey = ''
        draft.saveBanner = { kind: 'ok', text: `已保存接口 ${id}（含 ${models.length} 个模型）` }
        await actions.refreshAll()
      } catch (err) { draft.saveBanner = { kind: 'error', text: `保存失败：${err.message}` } }
      rerender()
    },
  }, draft.editingId ? '更新接口' : '保存接口')

  sec.append(
    el('div', { className: 'field-row' }, field('接口 ID', idIn), field('名称', nameIn)),
    el('div', { className: 'field-row' }, field('协议', apiSel), field('API Key（脱敏存储）', keyIn)),
    field('Base URL', urlIn),
    field('已选模型（逗号分隔）', modelsIn),
    el('div', { className: 'card-actions' }, fetchBtn, saveBtn),
    banner(draft.fetchBanner),
    draft.discovered.length ? el('div', { className: 'chip-wrap' }, ...draft.discovered.map(mid => {
      const active = draft.models.includes(mid)
      return el('button', {
        className: `chip mono${active ? ' selected' : ''}`, type: 'button',
        onClick: () => {
          draft.models = active ? draft.models.filter(x => x !== mid) : [...draft.models, mid]
          if (!draft.probeModel) draft.probeModel = mid
          rerender()
        },
      }, mid)
    })) : null,
    el('div', { className: 'field-row' }, field('探活目标模型', probeIn), field('真实 1-token 对话探活', probeBtn)),
    banner(draft.probeBanner),
    banner(draft.saveBanner),
  )
  return sec
}

function renderRolesSection(state, actions, rerender) {
  const opts = state.providers.flatMap(p => (p.models ?? []).map(m => ({ value: `${p.id}::${m.id}`, label: `${p.id} / ${m.id}` })))
  const approvalSel = el('select', { className: 'select', id: 'setting-approval' },
    el('option', { value: 'always-ask', selected: state.settings.approvalMode === 'always-ask' }, 'always-ask（写/命令每次审批）'),
    el('option', { value: 'smart-auto', selected: state.settings.approvalMode === 'smart-auto' }, 'smart-auto（风险动作触发审批）'),
    el('option', { value: 'full-trust', selected: state.settings.approvalMode === 'full-trust' }, 'full-trust（仅硬红线拦截）'),
  )
  const selects = {}
  const grid = el('div', { className: 'field-row' }, ...ROLES.map(([key, label]) => {
    const cur = state.settings.models?.[key]
    const val = cur ? `${cur.provider}::${cur.model}` : ''
    const sel = el('select', { className: 'select mono', id: `role-${key}` },
      el('option', { value: '', selected: !val }, '自动回退'),
      ...opts.map(o => el('option', { value: o.value, selected: val === o.value }, o.label)),
    )
    selects[key] = sel
    return field(label, sel)
  }))

  const saveBtn = el('button', {
    className: 'btn btn-primary btn-sm', id: 'btn-save-roles', type: 'button',
    onClick: async () => {
      const models = {}
      for (const [k] of ROLES) {
        if (selects[k].value) { const [provider, model] = selects[k].value.split('::'); models[k] = { provider, model } }
      }
      try {
        await api.patchSettings({ approvalMode: approvalSel.value, models })
        draft.roleBanner = { kind: 'ok', text: '已保存角色模型路由与审批档位' }
        await actions.refreshAll()
      } catch (err) { draft.roleBanner = { kind: 'error', text: `保存失败：${err.message}` } }
      rerender()
    },
  }, '保存路由与档位')

  return el('section', { className: 'section-card' },
    el('div', { className: 'section-head' }, el('h3', null, '角色模型路由与审批档位')),
    field('全局审批档位', approvalSel), grid, el('div', { className: 'card-actions' }, saveBtn), banner(draft.roleBanner),
  )
}

function renderWorkspacesSection(state, actions, rerender) {
  const list = state.settings.workspaces ?? []
  const sec = el('section', { className: 'section-card' }, el('div', { className: 'section-head' }, el('h3', null, '工作区管理')))
  for (const ws of list) {
    const mode = ws.editMode ?? 'worktree'
    sec.append(el('div', { className: 'card', dataset: { wsCard: ws.id } },
      el('div', { className: 'row-between' },
        el('div', { className: 'tag-row' }, el('strong', { className: 'mono' }, ws.id), el('span', { className: 'badge' }, mode), el('span', { className: 'badge mono' }, ws.baseBranch || 'main')),
        el('div', { className: 'card-actions' },
          el('button', {
            className: 'btn btn-sm', type: 'button',
            onClick: async () => {
              const nextMode = mode === 'worktree' ? 'in-place' : 'worktree'
              await api.putWorkspaces(list.map(w => w.id === ws.id ? { ...w, editMode: nextMode } : w))
              draft.wsBanner = { kind: 'ok', text: `工作区 ${ws.id} 已切换为 ${nextMode}` }
              await actions.refreshAll(); rerender()
            },
          }, mode === 'worktree' ? '改原地修改' : '改 Worktree'),
          ...confirmDelete(
            draft.confirmWs === ws.id, '移除',
            () => { draft.confirmWs = ws.id; rerender() },
            () => { draft.confirmWs = null; rerender() },
            async () => { draft.confirmWs = null; await api.putWorkspaces(list.filter(w => w.id !== ws.id)); await actions.refreshAll(); rerender() },
          ),
        ),
      ),
      el('div', { className: 'muted mono' }, ws.repository),
    ))
  }

  const wsId = el('input', { className: 'input mono', id: 'ws-id', placeholder: '如 demo（小写字母开头）' })
  const wsRepo = el('input', { className: 'input mono', id: 'ws-repo', placeholder: '本地绝对路径，如 /Users/you/repo' })
  const wsBranch = el('input', { className: 'input mono', id: 'ws-branch', value: 'main' })
  const wsMode = el('select', { className: 'select', id: 'ws-edit-mode' },
    el('option', { value: 'worktree', selected: true }, 'worktree（隔离分支，默认安全）'),
    el('option', { value: 'in-place' }, 'in-place（原地直接修改）'),
  )
  const addBtn = el('button', {
    className: 'btn btn-primary btn-sm', id: 'btn-add-workspace', type: 'button',
    onClick: async () => {
      try {
        await api.putWorkspaces([...list, { id: wsId.value.trim(), repository: wsRepo.value.trim(), baseBranch: wsBranch.value.trim() || 'main', editMode: wsMode.value }])
        draft.wsBanner = { kind: 'ok', text: `已添加工作区 ${wsId.value.trim()}` }
        await actions.refreshAll()
      } catch (err) { draft.wsBanner = { kind: 'error', text: `添加失败：${err.message}` } }
      rerender()
    },
  }, '添加工作区')

  sec.append(
    el('div', { className: 'field-row' }, field('工作区 ID', wsId), field('基线分支', wsBranch)),
    field('本地绝对路径', wsRepo), field('默认编辑模式', wsMode),
    el('div', { className: 'card-actions' }, addBtn), banner(draft.wsBanner),
  )
  return sec
}

export function renderSettingsDrawer(container, state, actions) {
  const rerender = () => renderSettingsDrawer(container, state, actions)
  container.replaceChildren(
    renderProviderSection(state, actions, rerender),
    renderRolesSection(state, actions, rerender),
    renderWorkspacesSection(state, actions, rerender),
  )
}
