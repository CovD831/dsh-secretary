/** 设置抽屉子模块：工作区管理（选目录、路径自动探测、安全 git init、嵌套仓库扫描与 Worktree GC）。 */
import { api, el } from './api.js'

const WS_ID_RE = /^[a-z][a-z0-9-]*$/
const emptyWs = () => ({
  editingWsId: null, wsId: '', wsIdTouched: false, wsRepo: '', wsBranch: '', wsBranchTouched: false,
  wsMode: 'worktree', wsApprovalMode: '', wsCowPaths: '', wsVerifyCommands: '', wsPrepare: '',
  wsPicking: false, detectingCow: false, lastProbe: null,
})
const wsDraft = { ...emptyWs(), wsBanner: null, confirmWs: null, discoverOpen: false, discoverRoot: '', discovered: [], gcBanner: null, gcBusy: false }

function parseCowPathsInput(raw) {
  const seen = new Set()
  const out = []
  for (const part of String(raw || '').split(/[\r\n,]+/)) {
    const s = part.trim()
    if (s && !seen.has(s)) { seen.add(s); out.push(s) }
  }
  return out
}

function parseVerifyCommandsInput(raw) {
  return String(raw || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean)
}

function mergeCowPathsText(existingRaw, detected) {
  const seen = new Set(parseCowPathsInput(existingRaw))
  for (const p of detected || []) { if (p) seen.add(p) }
  return [...seen].join('\n')
}

function deriveWsId(rawPath) {
  const seg = rawPath.trim().replace(/^["']|["']$/g, '').replace(/[\\/]+$/, '').split(/[\\/]/).pop() || ''
  const slug = seg.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '')
  return !slug ? '' : (/^[a-z]/.test(slug) ? slug : `ws-${slug}`)
}

const banner = (info) => info ? el('div', { className: `inline-banner banner-${info.kind}` }, info.text) : null
const field = (label, ctrl) => el('label', { className: 'field' }, label, ctrl)

export function renderWorkspacesSection(state, actions, rerender) {
  const list = state.settings.workspaces ?? []
  const gcBtn = el('button', {
    className: 'btn btn-sm', id: 'btn-ws-gc', type: 'button', disabled: wsDraft.gcBusy,
    onClick: async () => {
      wsDraft.gcBusy = true; wsDraft.gcBanner = { kind: 'info', text: '正在安全巡检并清理已合并的干净 Worktree…' }; rerender()
      try {
        const res = await api.gcWorkspaces()
        wsDraft.gcBanner = { kind: 'ok', text: `巡检完成：检查 ${res.checked} 棵，安全回收 ${res.removed} 棵，保守保留 ${res.kept} 棵` }
      } catch (err) { wsDraft.gcBanner = { kind: 'error', text: `清理失败：${err.message}` } }
      wsDraft.gcBusy = false; rerender()
    },
  }, wsDraft.gcBusy ? '清理中…' : '清理已合并 Worktree')

  const sec = el('section', { className: 'drawer-section' },
    el('div', { className: 'section-head' }, el('h2', null, '工作区管理'), gcBtn),
    banner(wsDraft.gcBanner),
  )

  if (list.length > 0) {
    const rows = el('div', { className: 'row-list' })
    for (const ws of list) {
      const mode = ws.editMode ?? 'worktree'
      const confirming = wsDraft.confirmWs === ws.id
      rows.append(el('div', { className: 'list-row', dataset: { wsCard: ws.id } },
        el('div', { className: 'row-between' },
          el('div', { className: 'meta-line' },
            el('strong', { className: 'mono' }, ws.id),
            el('span', null, mode),
            el('span', { className: 'mono' }, ws.baseBranch || 'main'),
            ws.approvalMode ? el('span', { className: 'mono' }, ws.approvalMode) : null,
          ),
          el('div', { className: 'card-actions' },
            el('button', {
              className: 'btn btn-sm', type: 'button', dataset: { editWs: ws.id },
              onClick: () => {
                Object.assign(wsDraft, {
                  editingWsId: ws.id, wsId: ws.id, wsIdTouched: true, wsRepo: ws.repository,
                  wsBranch: ws.baseBranch || '', wsBranchTouched: true, wsMode: mode,
                  wsApprovalMode: ws.approvalMode || '',
                  wsCowPaths: (ws.cowPaths || []).join('\n'),
                  wsVerifyCommands: (ws.verifyCommands || []).join('\n'),
                  wsPrepare: ws.prepare || '',
                  wsBanner: { kind: 'info', text: `正在编辑工作区 ${ws.id}` },
                })
                rerender()
              },
            }, '编辑'),
            el('button', {
              className: 'btn btn-sm', type: 'button',
              onClick: async () => {
                const nextMode = mode === 'worktree' ? 'in-place' : 'worktree'
                try {
                  await api.putWorkspaces(list.map(w => w.id === ws.id ? { ...w, editMode: nextMode } : w))
                  wsDraft.wsBanner = { kind: 'ok', text: `工作区 ${ws.id} 已切换为 ${nextMode}` }
                  await actions.refreshAll()
                } catch (err) { wsDraft.wsBanner = { kind: 'error', text: `切换失败：${err.message}` } }
                rerender()
              },
            }, mode === 'worktree' ? '改原地修改' : '改 Worktree'),
            ...(confirming ? [
              el('button', { className: 'btn btn-sm btn-danger', type: 'button', onClick: async () => { wsDraft.confirmWs = null; await api.putWorkspaces(list.filter(w => w.id !== ws.id)); await actions.refreshAll(); rerender() } }, '确认移除'),
              el('button', { className: 'btn btn-sm', type: 'button', onClick: () => { wsDraft.confirmWs = null; rerender() } }, '取消'),
            ] : [
              el('button', { className: 'btn btn-sm btn-danger', type: 'button', onClick: () => { wsDraft.confirmWs = ws.id; rerender() } }, '移除'),
            ]),
          ),
        ),
        el('div', { className: 'muted mono' }, ws.repository),
        (ws.cowPaths?.length || ws.verifyCommands?.length || ws.prepare)
          ? el('div', { className: 'meta-line muted' },
            ws.cowPaths?.length ? el('span', null, `CoW: ${ws.cowPaths.join(', ')}`) : null,
            ws.verifyCommands?.length ? el('span', null, `校验: ${ws.verifyCommands.length} 条`) : null,
            ws.prepare ? el('span', { className: 'mono' }, `prepare: ${ws.prepare}`) : null,
          )
          : null,
      ))
    }
    sec.append(rows)
  }

  const wsBannerSlot = el('div')
  const paintBanner = () => { wsBannerSlot.replaceChildren(...(wsDraft.wsBanner ? [banner(wsDraft.wsBanner)] : [])) }
  paintBanner()

  const applyProbe = (probe, syncDom = false) => {
    if (!probe) return
    wsDraft.lastProbe = probe
    if (probe.path) wsDraft.wsRepo = probe.path
    if (!wsDraft.wsIdTouched && probe.suggestedId) wsDraft.wsId = probe.suggestedId
    if (!wsDraft.wsBranchTouched && probe.currentBranch) wsDraft.wsBranch = probe.currentBranch
    if (probe.exists && probe.isDirectory) {
      wsDraft.wsMode = probe.suggestedEditMode || (probe.isGitRepo && probe.hasCommits ? 'worktree' : 'in-place')
      wsDraft.wsBanner = probe.isGitRepo && probe.hasCommits
        ? { kind: 'ok', text: `已识别 Git 仓库（分支 ${probe.currentBranch || 'main'}，已默认选 worktree 隔离）` }
        : { kind: 'info', text: '检测到非已提交 Git 目录，已自动选 in-place；如需启用 worktree 隔离可点下方「初始化 Git」。' }
    } else if (probe.error) wsDraft.wsBanner = { kind: 'warn', text: probe.error }
    if (syncDom) { wsRepo.value = wsDraft.wsRepo; wsId.value = wsDraft.wsId; wsBranch.value = wsDraft.wsBranch; wsMode.value = wsDraft.wsMode; paintBanner() }
  }

  const wsId = el('input', { className: 'input mono', id: 'ws-id', disabled: Boolean(wsDraft.editingWsId), placeholder: '留空按目录名自动生成', value: wsDraft.wsId, onInput: e => { wsDraft.wsId = e.target.value; wsDraft.wsIdTouched = Boolean(e.target.value.trim()) } })
  const wsBranch = el('input', { className: 'input mono', id: 'ws-branch', placeholder: '留空自动识别当前分支', value: wsDraft.wsBranch, onInput: e => { wsDraft.wsBranch = e.target.value; wsDraft.wsBranchTouched = Boolean(e.target.value.trim()) } })
  const wsRepo = el('input', {
    className: 'input mono', id: 'ws-repo', placeholder: '本地绝对路径，如 /Users/you/repo 或 ~/repo', value: wsDraft.wsRepo,
    onInput: e => { wsDraft.wsRepo = e.target.value; if (!wsDraft.wsIdTouched) { wsDraft.wsId = deriveWsId(wsDraft.wsRepo); wsId.value = wsDraft.wsId } },
    onBlur: async () => {
      const p = wsDraft.wsRepo.trim()
      if (!p) return
      try { const probe = await api.inspectWorkspaceDir(p); if (wsDraft.wsRepo.trim() === p) { applyProbe(probe, true); rerender() } } catch { /* ignore */ }
    },
  })
  const wsMode = el('select', { className: 'select', id: 'ws-edit-mode', onChange: e => { wsDraft.wsMode = e.target.value } },
    el('option', { value: 'worktree', selected: wsDraft.wsMode === 'worktree' }, 'worktree（隔离分支，默认安全）'),
    el('option', { value: 'in-place', selected: wsDraft.wsMode === 'in-place' }, 'in-place（原地直接修改）'),
  )
  const wsApprovalMode = el('select', { className: 'select', id: 'ws-approval-mode', onChange: e => { wsDraft.wsApprovalMode = e.target.value } },
    el('option', { value: '', selected: wsDraft.wsApprovalMode === '' }, '继承全局默认'),
    el('option', { value: 'always-ask', selected: wsDraft.wsApprovalMode === 'always-ask' }, 'always-ask（每次均需审批）'),
    el('option', { value: 'smart-auto', selected: wsDraft.wsApprovalMode === 'smart-auto' }, 'smart-auto（智能自动）'),
    el('option', { value: 'full-trust', selected: wsDraft.wsApprovalMode === 'full-trust' }, 'full-trust（完全信任）'),
  )
  const wsCowPaths = el('textarea', {
    className: 'textarea mono ws-textarea-sm', id: 'ws-cow-paths',
    placeholder: '每行或逗号分隔，如：node_modules, .venv',
    value: wsDraft.wsCowPaths,
    onInput: e => { wsDraft.wsCowPaths = e.target.value },
  })
  const detectCowBtn = el('button', {
    className: 'btn btn-sm', id: 'btn-detect-cow', type: 'button', disabled: wsDraft.detectingCow,
    onClick: async () => {
      const repo = wsDraft.wsRepo.trim()
      if (!repo) { wsDraft.wsBanner = { kind: 'warn', text: '请先填写本地目录路径，再探测依赖目录' }; paintBanner(); return }
      wsDraft.detectingCow = true; rerender()
      try {
        const res = await api.detectWorkspaceCowPaths({ repository: repo })
        const detected = res.cowPaths ?? []
        if (detected.length > 0) {
          wsDraft.wsCowPaths = mergeCowPathsText(wsDraft.wsCowPaths, detected)
          wsDraft.wsBanner = { kind: 'ok', text: `已探测到 ${detected.length} 个依赖目录：${detected.join(', ')}` }
        } else {
          wsDraft.wsBanner = { kind: 'info', text: '未检测到常见重型依赖目录（node_modules / .venv / target 等）' }
        }
      } catch (err) { wsDraft.wsBanner = { kind: 'error', text: `探测失败：${err.message}` } }
      wsDraft.detectingCow = false; rerender()
    },
  }, wsDraft.detectingCow ? '探测中…' : '自动探测依赖目录')
  const wsVerifyCommands = el('textarea', {
    className: 'textarea mono ws-textarea-sm', id: 'ws-verify-commands',
    placeholder: '每行一条校验命令，如：\npnpm typecheck\npnpm test',
    value: wsDraft.wsVerifyCommands,
    onInput: e => { wsDraft.wsVerifyCommands = e.target.value },
  })
  const wsPrepare = el('input', {
    className: 'input mono', id: 'ws-prepare',
    placeholder: '可选：如 pnpm install --frozen-lockfile',
    value: wsDraft.wsPrepare,
    onInput: e => { wsDraft.wsPrepare = e.target.value },
  })
  const pickBtn = el('button', {
    className: 'btn btn-sm', id: 'btn-pick-workspace', type: 'button', disabled: wsDraft.wsPicking,
    onClick: async () => {
      wsDraft.wsPicking = true; wsDraft.wsBanner = { kind: 'info', text: '正在打开系统文件夹选择窗口…' }; rerender()
      try {
        const res = await api.pickWorkspaceDir()
        if (res.cancelled) wsDraft.wsBanner = null
        else if (!res.supported || res.reason) wsDraft.wsBanner = { kind: 'warn', text: res.reason || '请直接粘贴绝对路径' }
        else applyProbe(res.probe)
      } catch (err) { wsDraft.wsBanner = { kind: 'error', text: `选择目录失败：${err.message}` } }
      wsDraft.wsPicking = false; rerender()
    },
  }, wsDraft.wsPicking ? '等待选择…' : '选择目录')

  const showInitGit = Boolean(wsDraft.lastProbe?.isDirectory && !wsDraft.lastProbe?.isGitRepo && wsDraft.wsRepo.trim())
  const initGitBtn = showInitGit ? el('button', {
    className: 'btn btn-sm', id: 'btn-init-git', type: 'button',
    onClick: async () => {
      try {
        const res = await api.initGitWorkspace(wsDraft.wsRepo.trim(), true)
        applyProbe(res.probe)
        wsDraft.wsBanner = { kind: 'ok', text: `已初始化 Git 仓库（分支 ${res.probe?.currentBranch || 'main'}，可直接用 worktree）` }
      } catch (err) { wsDraft.wsBanner = { kind: 'error', text: `初始化失败：${err.message}` } }
      rerender()
    },
  }, '初始化 Git') : null

  const addBtn = el('button', {
    className: 'btn btn-primary btn-sm', id: 'btn-add-workspace', type: 'button',
    onClick: async () => {
      const repo = wsDraft.wsRepo.trim(), rawId = wsDraft.wsId.trim() || deriveWsId(repo)
      if (!repo) { wsDraft.wsBanner = { kind: 'error', text: '请先填写本地目录路径，或点击「选择目录」' }; paintBanner(); return }
      if (rawId && !WS_ID_RE.test(rawId)) { wsDraft.wsBanner = { kind: 'error', text: `工作区 ID "${rawId}" 格式非法` }; paintBanner(); return }
      const cowPaths = parseCowPathsInput(wsDraft.wsCowPaths)
      const verifyCommands = parseVerifyCommandsInput(wsDraft.wsVerifyCommands)
      const prepare = wsDraft.wsPrepare.trim()
      const approvalMode = wsDraft.wsApprovalMode
      const wsPayload = {
        id: rawId,
        repository: repo,
        ...(wsDraft.wsBranch.trim() ? { baseBranch: wsDraft.wsBranch.trim() } : {}),
        editMode: wsDraft.wsMode,
        ...(cowPaths.length ? { cowPaths } : {}),
        ...(verifyCommands.length ? { verifyCommands } : {}),
        ...(prepare ? { prepare } : {}),
        ...(approvalMode ? { approvalMode } : {}),
      }
      try {
        const nextList = wsDraft.editingWsId
          ? list.map(w => w.id === wsDraft.editingWsId ? wsPayload : w)
          : [...list, wsPayload]
        const res = await api.putWorkspaces(nextList)
        const saved = wsDraft.editingWsId
          ? res.items?.find(w => w.id === wsDraft.editingWsId)
          : res.items?.[res.items.length - 1]
        const msg = wsDraft.editingWsId
          ? `已保存工作区 ${saved?.id || rawId}`
          : `已添加工作区 ${saved?.id || rawId}`
        Object.assign(wsDraft, emptyWs(), { wsBanner: { kind: 'ok', text: msg } })
        await actions.refreshAll()
      } catch (err) { wsDraft.wsBanner = { kind: 'error', text: `${wsDraft.editingWsId ? '保存' : '添加'}失败：${err.message}` } }
      rerender()
    },
  }, wsDraft.editingWsId ? '保存工作区' : '添加工作区')
  const cancelEditBtn = wsDraft.editingWsId ? el('button', {
    className: 'btn btn-sm', id: 'btn-cancel-edit-ws', type: 'button',
    onClick: () => { Object.assign(wsDraft, emptyWs(), { wsBanner: null }); rerender() },
  }, '取消编辑') : null

  const discoverDetails = el('details', {
    className: 'details-box',
    open: Boolean(wsDraft.discoverOpen || wsDraft.discovered.length > 0),
    onToggle: e => { wsDraft.discoverOpen = Boolean(e.currentTarget.open) },
  },
    el('summary', null, '扫描目录下的嵌套 Git 仓库'),
    el('div', { className: 'composer-box' },
      el('input', { className: 'input mono', id: 'ws-discover-root', placeholder: '父目录路径，如 ~/projects', value: wsDraft.discoverRoot, onInput: e => { wsDraft.discoverRoot = e.target.value } }),
      el('button', {
        className: 'btn btn-sm', id: 'btn-ws-discover', type: 'button',
        onClick: async () => {
          wsDraft.discoverOpen = true
          try {
            const res = await api.discoverWorkspaces(wsDraft.discoverRoot.trim(), 3)
            wsDraft.discovered = res.items ?? []
            wsDraft.wsBanner = { kind: 'info', text: `在 ${res.root} 下扫描到 ${wsDraft.discovered.length} 个 Git 仓库` }
          } catch (err) { wsDraft.wsBanner = { kind: 'error', text: `扫描失败：${err.message}` } }
          rerender()
        },
      }, '扫描'),
    ),
    ...(wsDraft.discovered.length ? [el('div', { className: 'row-list' }, ...wsDraft.discovered.map(item => el('div', { className: 'list-row' },
      el('div', { className: 'row-between' },
        el('span', { className: 'mono' }, `${item.suggestedId} (${item.currentBranch || 'no-commit'})`),
        el('button', { className: 'btn btn-sm', type: 'button', onClick: () => { applyProbe(item); rerender() } }, '填入'),
      ),
      el('div', { className: 'muted mono' }, item.path),
    )))] : []),
  )

  sec.append(
    field('本地绝对路径', wsRepo),
    el('div', { className: 'field-row' }, field('工作区 ID', wsId), field('基线分支', wsBranch)),
    el('div', { className: 'field-row' }, field('默认编辑模式', wsMode), field('审批模式（approvalMode）', wsApprovalMode)),
    el('div', { className: 'field' },
      el('div', { className: 'field-head' }, el('span', null, 'CoW 依赖目录（每行或逗号分隔）'), detectCowBtn),
      wsCowPaths,
    ),
    field('校验命令（verifyCommands，每行一条）', wsVerifyCommands),
    el('div', { className: 'field' },
      el('label', { for: 'ws-prepare' }, '初始化脚本（prepare）'),
      wsPrepare,
      el('div', { className: 'field-hint' }, '将在 Seatbelt 沙箱内于 worktree 建立并拷贝依赖后执行'),
    ),
    el('div', { className: 'card-actions' }, pickBtn, initGitBtn, cancelEditBtn, addBtn),
    wsBannerSlot,
    discoverDetails,
  )
  return sec
}
