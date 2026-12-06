/** 设置抽屉子模块：工作区管理（本地选目录/路径自动探测/合法 ID 推导/草稿防丢/隔离模式切换）。 */
import { api, el } from './api.js'

const WS_ID_RE = /^[a-z][a-z0-9-]*$/
const emptyWs = () => ({ wsId: '', wsIdTouched: false, wsRepo: '', wsBranch: '', wsBranchTouched: false, wsMode: 'worktree', wsPicking: false })
const wsDraft = { ...emptyWs(), wsBanner: null, confirmWs: null }

function deriveWsId(rawPath) {
  const seg = rawPath.trim().replace(/^["']|["']$/g, '').replace(/[\\/]+$/, '').split(/[\\/]/).pop() || ''
  const slug = seg.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '')
  return !slug ? '' : (/^[a-z]/.test(slug) ? slug : `ws-${slug}`)
}

const banner = (info) => info ? el('div', { className: `inline-banner banner-${info.kind}` }, info.text) : null
const field = (label, ctrl) => el('label', { className: 'field' }, label, ctrl)

export function renderWorkspacesSection(state, actions, rerender) {
  const list = state.settings.workspaces ?? []
  const sec = el('section', { className: 'section-card' }, el('div', { className: 'section-head' }, el('h3', null, '工作区管理')))

  for (const ws of list) {
    const mode = ws.editMode ?? 'worktree'
    const confirming = wsDraft.confirmWs === ws.id
    sec.append(el('div', { className: 'card', dataset: { wsCard: ws.id } },
      el('div', { className: 'row-between' },
        el('div', { className: 'tag-row' }, el('strong', { className: 'mono' }, ws.id), el('span', { className: 'badge' }, mode), el('span', { className: 'badge mono' }, ws.baseBranch || 'main')),
        el('div', { className: 'card-actions' },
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
            el('button', {
              className: 'btn btn-sm btn-danger', type: 'button',
              onClick: async () => { wsDraft.confirmWs = null; await api.putWorkspaces(list.filter(w => w.id !== ws.id)); await actions.refreshAll(); rerender() },
            }, '确认移除'),
            el('button', { className: 'btn btn-sm', type: 'button', onClick: () => { wsDraft.confirmWs = null; rerender() } }, '取消'),
          ] : [
            el('button', { className: 'btn btn-sm btn-danger', type: 'button', onClick: () => { wsDraft.confirmWs = ws.id; rerender() } }, '移除'),
          ]),
        ),
      ),
      el('div', { className: 'muted mono' }, ws.repository),
    ))
  }

  const wsBannerSlot = el('div')
  const paintBanner = () => { wsBannerSlot.replaceChildren(...(wsDraft.wsBanner ? [banner(wsDraft.wsBanner)] : [])) }
  paintBanner()

  const applyProbe = (probe, syncDom = false) => {
    if (!probe) return
    if (probe.path) wsDraft.wsRepo = probe.path
    if (!wsDraft.wsIdTouched && probe.suggestedId) wsDraft.wsId = probe.suggestedId
    if (!wsDraft.wsBranchTouched && probe.currentBranch) wsDraft.wsBranch = probe.currentBranch
    if (probe.exists && probe.isDirectory) {
      wsDraft.wsMode = probe.suggestedEditMode || (probe.isGitRepo && probe.hasCommits ? 'worktree' : 'in-place')
      wsDraft.wsBanner = probe.isGitRepo && probe.hasCommits
        ? { kind: 'ok', text: `已识别 Git 仓库（分支 ${probe.currentBranch || 'main'}，已默认选 worktree 隔离）` }
        : { kind: 'info', text: '检测到普通文件夹（非已提交 Git 仓），已自动切为 in-place 原地修改' }
    } else if (probe.error) {
      wsDraft.wsBanner = { kind: 'warn', text: probe.error }
    }
    if (syncDom) {
      wsRepo.value = wsDraft.wsRepo; wsId.value = wsDraft.wsId; wsBranch.value = wsDraft.wsBranch; wsMode.value = wsDraft.wsMode; paintBanner()
    }
  }

  const wsId = el('input', {
    className: 'input mono', id: 'ws-id', placeholder: '留空将按目录名自动生成（小写字母开头）', value: wsDraft.wsId,
    onInput: e => { wsDraft.wsId = e.target.value; wsDraft.wsIdTouched = Boolean(e.target.value.trim()) },
  })
  const wsBranch = el('input', {
    className: 'input mono', id: 'ws-branch', placeholder: '留空自动识别当前分支', value: wsDraft.wsBranch,
    onInput: e => { wsDraft.wsBranch = e.target.value; wsDraft.wsBranchTouched = Boolean(e.target.value.trim()) },
  })
  const wsRepo = el('input', {
    className: 'input mono', id: 'ws-repo', placeholder: '本地绝对路径，如 /Users/you/repo 或 ~/repo', value: wsDraft.wsRepo,
    onInput: e => {
      wsDraft.wsRepo = e.target.value
      if (!wsDraft.wsIdTouched) { wsDraft.wsId = deriveWsId(wsDraft.wsRepo); wsId.value = wsDraft.wsId }
    },
    onBlur: async () => {
      const p = wsDraft.wsRepo.trim()
      if (!p) return
      try {
        const probe = await api.inspectWorkspaceDir(p)
        if (wsDraft.wsRepo.trim() === p) applyProbe(probe, true)
      } catch { /* ignore */ }
    },
  })
  const wsMode = el('select', { className: 'select', id: 'ws-edit-mode', onChange: e => { wsDraft.wsMode = e.target.value } },
    el('option', { value: 'worktree', selected: wsDraft.wsMode === 'worktree' }, 'worktree（隔离分支，默认安全）'),
    el('option', { value: 'in-place', selected: wsDraft.wsMode === 'in-place' }, 'in-place（原地直接修改）'),
  )
  const pickBtn = el('button', {
    className: 'btn btn-sm', id: 'btn-pick-workspace', type: 'button', disabled: wsDraft.wsPicking,
    onClick: async () => {
      wsDraft.wsPicking = true; wsDraft.wsBanner = { kind: 'info', text: '正在打开系统文件夹选择窗口…' }; rerender()
      try {
        const res = await api.pickWorkspaceDir()
        if (res.cancelled) wsDraft.wsBanner = null
        else if (!res.supported || res.reason) wsDraft.wsBanner = { kind: 'warn', text: res.reason || '暂不支持原生弹窗，请直接粘贴绝对路径' }
        else applyProbe(res.probe)
      } catch (err) { wsDraft.wsBanner = { kind: 'error', text: `选择目录失败：${err.message}` } }
      wsDraft.wsPicking = false; rerender()
    },
  }, wsDraft.wsPicking ? '等待选择…' : '选择目录')

  const addBtn = el('button', {
    className: 'btn btn-primary btn-sm', id: 'btn-add-workspace', type: 'button',
    onClick: async () => {
      const repo = wsDraft.wsRepo.trim(), rawId = wsDraft.wsId.trim() || deriveWsId(repo)
      if (!repo) { wsDraft.wsBanner = { kind: 'error', text: '请先填写本地目录路径，或点击「选择目录」' }; paintBanner(); return }
      if (rawId && !WS_ID_RE.test(rawId)) { wsDraft.wsBanner = { kind: 'error', text: `工作区 ID "${rawId}" 格式非法：需小写字母开头，仅含小写字母、数字或连字符` }; paintBanner(); return }
      try {
        const res = await api.putWorkspaces([...list, { id: rawId, repository: repo, ...(wsDraft.wsBranch.trim() ? { baseBranch: wsDraft.wsBranch.trim() } : {}), editMode: wsDraft.wsMode }])
        const added = res.items?.[res.items.length - 1]
        Object.assign(wsDraft, emptyWs(), { wsBanner: { kind: 'ok', text: `已添加工作区 ${added?.id || rawId}` } })
        await actions.refreshAll()
      } catch (err) { wsDraft.wsBanner = { kind: 'error', text: `添加失败：${err.message}` } }
      rerender()
    },
  }, '添加工作区')

  sec.append(
    field('本地绝对路径', wsRepo),
    el('div', { className: 'field-row' }, field('工作区 ID', wsId), field('基线分支', wsBranch)),
    field('默认编辑模式', wsMode),
    el('div', { className: 'card-actions' }, pickBtn, addBtn), wsBannerSlot,
  )
  return sec
}
