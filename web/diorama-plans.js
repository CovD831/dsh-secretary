/** 微缩像素工作室布局图集与后端实时状态只读投影器（严禁反向写业务状态）。 */

export const DIORAMA_ASSETS = {
  floor_wood: { url: '/assets/office/floor_wood.png', w: 32, h: 16, ax: 16, ay: 8 },
  corridor_tile: { url: '/assets/office/corridor_tile.png', w: 32, h: 16, ax: 16, ay: 8 },
  stone_tile: { url: '/assets/office/stone_tile.png', w: 32, h: 16, ax: 16, ay: 8 },
  rug_persian: { url: '/assets/office-diorama/rug_persian.png', w: 128, h: 64, ax: 64, ay: 32 },
  rug_sage: { url: '/assets/office-diorama/rug_sage.png', w: 128, h: 64, ax: 64, ay: 32 },
  rug_indigo: { url: '/assets/office-diorama/rug_indigo.png', w: 128, h: 64, ax: 64, ay: 32 },
  welcome_mat: { url: '/assets/office-diorama/welcome_mat.png', w: 64, h: 32, ax: 32, ay: 16 },
  reception_desk: { url: '/assets/office/reception_desk.png', w: 96, h: 72, ax: 48, ay: 58 },
  exec_desk: { url: '/assets/office/exec_desk.png', w: 96, h: 72, ax: 48, ay: 58 },
  desk_cluster: { url: '/assets/office-diorama/desk_cluster.png', w: 128, h: 96, ax: 64, ay: 78 },
  collab_table: { url: '/assets/office-diorama/collab_table.png', w: 128, h: 96, ax: 64, ay: 78 },
  bookshelf: { url: '/assets/office/bookshelf.png', w: 64, h: 56, ax: 32, ay: 50 },
  file_cabinet: { url: '/assets/office/file_cabinet.png', w: 64, h: 56, ax: 32, ay: 50 },
  office_chair: { url: '/assets/office/office_chair.png', w: 32, h: 48, ax: 16, ay: 44 },
  plant_pot: { url: '/assets/office/plant_pot.png', w: 32, h: 48, ax: 16, ay: 44 },
  water_cooler: { url: '/assets/office/water_cooler.png', w: 32, h: 48, ax: 16, ay: 44 },
  lamp_table: { url: '/assets/office-diorama/lamp_table.png', w: 40, h: 52, ax: 20, ay: 44 },
  armchair_green: { url: '/assets/office-diorama/armchair_green.png', w: 56, h: 52, ax: 28, ay: 44 },
  printer_copier: { url: '/assets/office-diorama/printer_copier.png', w: 64, h: 64, ax: 32, ay: 54 },
  courtyard_tree: { url: '/assets/office-diorama/courtyard_tree.png', w: 64, h: 72, ax: 32, ay: 62 },
  window_wide: { url: '/assets/office-diorama/window_wide.png', w: 80, h: 60, ax: 40, ay: 54 },
  facade_window: { url: '/assets/office-diorama/facade_window.png', w: 64, h: 40, ax: 32, ay: 36 },
  wall_sconce: { url: '/assets/office-diorama/wall_sconce.png', w: 24, h: 36, ax: 12, ay: 30 },
  whiteboard_wall: { url: '/assets/office-diorama/whiteboard_wall.png', w: 88, h: 64, ax: 44, ay: 58 },
  idea_board: { url: '/assets/office-diorama/idea_board.png', w: 88, h: 64, ax: 44, ay: 58 },
  wall_painting: { url: '/assets/office-diorama/wall_painting.png', w: 72, h: 56, ax: 36, ay: 50 },
  door_wood: { url: '/assets/office-diorama/door_wood.png', w: 40, h: 64, ax: 20, ay: 58 },
  clock_wall: { url: '/assets/office/clock_wall.png', w: 32, h: 32, ax: 16, ay: 24 },
  char_secretary: { url: '/assets/office/char_secretary.png', w: 128, h: 96, ax: 16, ay: 44 },
  char_worker: { url: '/assets/office/char_worker.png', w: 128, h: 96, ax: 16, ay: 44 },
}

export function buildCompactPlan() {
  const cols = 12, rows = 8
  const tiles = []
  for (let v = 0; v < rows; v++) for (let u = 0; u < cols; u++) tiles.push({ u, v, id: u < 5 ? 'corridor_tile' : 'floor_wood' })
  const stone = []
  for (let u = -1; u <= cols; u++) stone.push({ u, v: rows })
  for (let v = 0; v <= rows; v++) { stone.push({ u: -1, v }); stone.push({ u: cols, v }) }

  return {
    cols, rows, tiles, stone, entrance: { u: 3, v: rows },
    walls: [
      { from: { u: 0, v: 0 }, to: { u: cols, v: 0 }, startH: 64, endH: 64, tier: 'back', shade: 'lit' },
      { from: { u: 0, v: 0 }, to: { u: 0, v: rows }, startH: 64, endH: 64, tier: 'back', shade: 'shaded' },
      { from: { u: 5, v: 0 }, to: { u: 5, v: 4.5 }, startH: 52, endH: 52, tier: 'partition', shade: 'shaded' },
      { from: { u: 0, v: rows }, to: { u: 2, v: rows }, startH: 18, endH: 18, tier: 'cutaway', shade: 'exterior' },
      { from: { u: 4, v: rows }, to: { u: cols, v: rows }, startH: 18, endH: 18, tier: 'cutaway', shade: 'exterior', hasWindow: true },
      { from: { u: cols, v: 0 }, to: { u: cols, v: rows }, startH: 18, endH: 18, tier: 'cutaway', shade: 'shaded' },
    ],
    wallMounts: [
      { assetId: 'window_wide', wall: 'back', at: 2.6, bu: 0, bv: 0, h: 16 },
      { assetId: 'wall_sconce', wall: 'back', at: 0.9, bu: 0, bv: 0, h: 24 },
      { assetId: 'whiteboard_wall', wall: 'back', at: 7.8, bu: 0, bv: 0, h: 14 },
      { assetId: 'wall_sconce', wall: 'back', at: 10.6, bu: 0, bv: 0, h: 24 },
      { assetId: 'clock_wall', wall: 'left', at: 2.1, bu: 0, bv: 0, h: 28 },
      { assetId: 'wall_painting', wall: 'left', at: 5.1, bu: 0, bv: 0, h: 18 },
    ],
    rugs: [
      { id: 'rug_persian', u: 0.8, v: 1.6, w: 3.6, h: 3.8 },
      { id: 'rug_sage', u: 5.7, v: 1.1, w: 3.8, h: 3.4 },
      { id: 'rug_indigo', u: 7.6, v: 4.6, w: 3.8, h: 3.1 },
    ],
    entities: [
      { id: 'memory-shelf', assetId: 'bookshelf', u: 0.3, v: 0.3, size: [2, 1], kind: 'memory' },
      { id: 'sec-desk', assetId: 'reception_desk', u: 1.4, v: 2.3, size: [3, 2], suiteKind: 'reception' },
      { id: 'sec-lamp', assetId: 'lamp_table', u: 0.4, v: 5.8, size: [1, 1] },
      { id: 'lobby-plant', assetId: 'plant_pot', u: 3.9, v: 0.4, size: [1, 1] },
      { id: 'dev-cluster', assetId: 'desk_cluster', u: 5.9, v: 1.4, size: [4, 3], suiteKind: 'workstation' },
      { id: 'review-table', assetId: 'collab_table', u: 7.6, v: 4.9, size: [4, 3], suiteKind: 'collab' },
      { id: 'studio-plant', assetId: 'plant_pot', u: 10.7, v: 0.4, size: [1, 1] },
      { id: 'cooler', assetId: 'water_cooler', u: 5.2, v: 0.3, size: [1, 1] },
      { id: 'ext-tree-l', assetId: 'courtyard_tree', u: -1.1, v: 6.8, size: [2, 2], exterior: true },
    ],
    lights: [
      { u: 0.9, v: 0.6, r: 2.7, kind: 'sconce' },
      { u: 10.6, v: 0.6, r: 2.8, kind: 'sconce' },
      { u: 0.8, v: 6.0, r: 2.3, kind: 'lamp' },
      { u: 2.6, v: 1.4, r: 2.8, kind: 'window' },
    ],
  }
}

export function buildExpandedPlan() {
  const cols = 16, rows = 10
  const tiles = []
  for (let v = 0; v < rows; v++) for (let u = 0; u < cols; u++) tiles.push({ u, v, id: (u < 5 || (v >= 5 && u < 10)) ? 'corridor_tile' : 'floor_wood' })
  const stone = []
  for (let u = -1; u <= cols; u++) { stone.push({ u, v: rows }); stone.push({ u, v: rows + 1 }) }
  for (let v = 0; v <= rows + 1; v++) { stone.push({ u: -1, v }); stone.push({ u: cols, v }) }

  return {
    cols, rows, tiles, stone, entrance: { u: 7, v: rows },
    walls: [
      { from: { u: 0, v: 0 }, to: { u: cols, v: 0 }, startH: 64, endH: 64, tier: 'back', shade: 'lit' },
      { from: { u: 0, v: 0 }, to: { u: 0, v: rows }, startH: 64, endH: 64, tier: 'back', shade: 'shaded' },
      { from: { u: 5, v: 0 }, to: { u: 5, v: 6 }, startH: 56, endH: 56, tier: 'partition', shade: 'shaded' },
      { from: { u: 11, v: 0 }, to: { u: 11, v: 5 }, startH: 56, endH: 56, tier: 'partition', shade: 'shaded' },
      { from: { u: 0, v: 6 }, to: { u: 4, v: 6 }, startH: 20, endH: 20, tier: 'cutaway', shade: 'lit' },
      { from: { u: 0, v: rows }, to: { u: 6, v: rows }, startH: 18, endH: 18, tier: 'cutaway', shade: 'exterior', hasWindow: true },
      { from: { u: 8, v: rows }, to: { u: cols, v: rows }, startH: 18, endH: 18, tier: 'cutaway', shade: 'exterior', hasWindow: true },
      { from: { u: cols, v: 0 }, to: { u: cols, v: rows }, startH: 18, endH: 18, tier: 'cutaway', shade: 'shaded' },
    ],
    wallMounts: [
      { assetId: 'window_wide', wall: 'back', at: 2.5, bu: 0, bv: 0, h: 16 },
      { assetId: 'wall_sconce', wall: 'back', at: 0.8, bu: 0, bv: 0, h: 24 },
      { assetId: 'whiteboard_wall', wall: 'back', at: 8.0, bu: 0, bv: 0, h: 14 },
      { assetId: 'wall_sconce', wall: 'back', at: 10.3, bu: 0, bv: 0, h: 24 },
      { assetId: 'idea_board', wall: 'back', at: 13.5, bu: 0, bv: 0, h: 14 },
      { assetId: 'clock_wall', wall: 'left', at: 2.2, bu: 0, bv: 0, h: 28 },
      { assetId: 'wall_painting', wall: 'left', at: 7.8, bu: 0, bv: 0, h: 18 },
    ],
    rugs: [
      { id: 'rug_persian', u: 0.7, v: 1.5, w: 3.6, h: 3.6 },
      { id: 'rug_sage', u: 6.0, v: 1.4, w: 4.2, h: 4.0 },
      { id: 'rug_indigo', u: 11.6, v: 1.4, w: 3.8, h: 4.0 },
      { id: 'rug_persian', u: 0.8, v: 6.8, w: 3.4, h: 2.6 },
    ],
    entities: [
      { id: 'memory-shelf', assetId: 'bookshelf', u: 0.3, v: 0.3, size: [2, 1], kind: 'memory' },
      { id: 'sec-desk', assetId: 'reception_desk', u: 1.4, v: 2.1, size: [3, 2], suiteKind: 'reception' },
      { id: 'lobby-plant', assetId: 'plant_pot', u: 4.0, v: 0.4, size: [1, 1] },
      { id: 'dev-cluster', assetId: 'desk_cluster', u: 6.1, v: 1.6, size: [4, 3], suiteKind: 'workstation' },
      { id: 'printer', assetId: 'printer_copier', u: 5.3, v: 0.3, size: [2, 2] },
      { id: 'review-table', assetId: 'collab_table', u: 11.6, v: 1.7, size: [4, 3], suiteKind: 'collab' },
      { id: 'study-desk', assetId: 'exec_desk', u: 1.2, v: 7.0, size: [3, 2], suiteKind: 'study' },
      { id: 'lounge-chair', assetId: 'armchair_green', u: 12.6, v: 6.4, size: [2, 2] },
      { id: 'lounge-lamp', assetId: 'lamp_table', u: 14.5, v: 6.8, size: [1, 1] },
      { id: 'cabinet', assetId: 'file_cabinet', u: 14.2, v: 0.3, size: [2, 1] },
      { id: 'cooler', assetId: 'water_cooler', u: 11.2, v: 0.3, size: [1, 1] },
      { id: 'studio-plant', assetId: 'plant_pot', u: 14.7, v: 8.6, size: [1, 1] },
      { id: 'ext-tree-l', assetId: 'courtyard_tree', u: -1.0, v: 8.6, size: [2, 2], exterior: true },
      { id: 'ext-tree-r', assetId: 'courtyard_tree', u: 14.2, v: 10.2, size: [2, 2], exterior: true },
    ],
    lights: [
      { u: 0.8, v: 0.6, r: 2.8, kind: 'sconce' },
      { u: 10.3, v: 0.6, r: 2.8, kind: 'sconce' },
      { u: 14.8, v: 7.2, r: 2.5, kind: 'lamp' },
      { u: 2.5, v: 1.4, r: 3.0, kind: 'window' },
    ],
  }
}

const HARNESS_TAG_LABELS = {
  claude: 'Claude',
  codex: 'Codex',
  dsh: 'DSH',
  opencode: 'OpenCode',
  agy: 'agy',
  gemini: 'Gemini',
}

export function projectLiveStudioState(state) {
  const pendingRulings = (state.rulings ?? []).filter(r => r.status === 'pending')
  const tasks = state.tasks ?? []
  const active = tasks.filter(t => t.status === 'running' || t.status === 'queued' || t.status === 'waiting_approval')
  const unmerged = tasks.filter(t => t.status === 'completed' && t.editMode === 'worktree' && t.branch && !t.worktreeMergedAt && !t.worktreeCleanedAt)

  const candidates = [...active, ...unmerged].slice(0, 3)
  const workers = candidates.map((t) => {
    const liveTool = state.taskTools?.get(t.id)
    const blocked = t.status === 'waiting_approval' || pendingRulings.some(r => r.taskId === t.id)
    const done = t.status === 'completed'
    const status = blocked ? 'needsDecision' : done ? 'done' : (t.mode === 'readonly' ? 'reviewing' : 'working')
    const subtitle = blocked
      ? '已挂起，等待你在下方拍板'
      : done
        ? '已完工，点击查看 Diff 并合并'
        : liveTool
          ? `执行 ${liveTool.toolName}…`
          : (t.mode === 'readonly' ? '只读摸底中…' : '隔离 worktree 施工中…')
    const tag = (t.harness && HARNESS_TAG_LABELS[t.harness]) || (t.mode === 'readonly' ? '只读' : '编码')
    return {
      id: t.id,
      taskId: t.id,
      tag,
      title: t.title || t.id,
      subtitle,
      status,
      actionType: blocked ? 'focus-ruling' : 'open-task',
    }
  })

  if (pendingRulings.some(r => !r.taskId) && workers.length < 3) {
    workers.push({
      id: 'sec-ask',
      tag: '待裁',
      title: '秘书等待拍板',
      subtitle: pendingRulings.find(r => !r.taskId)?.question?.slice(0, 36) || '请查看下方拍板条',
      status: 'needsDecision',
      actionType: 'focus-ruling',
    })
  }

  const secBusy = Boolean(state.chatInFlight || state.streaming)
  const portrait = pendingRulings.length > 0
    ? '/assets/f1-proof/portrait_concerned.png'
    : (secBusy || active.length > 0)
      ? '/assets/f1-proof/portrait_working.png'
      : unmerged.length > 0
        ? '/assets/f1-proof/portrait_happy.png'
        : '/assets/f1-proof/portrait_neutral.png'

  const isDreaming = Boolean(state.dreaming || state.memoryData?.dreamer?.running || state.dreamer?.running)

  return {
    secretary: secBusy ? 'working' : 'idle',
    dreamer: isDreaming,
    workers,
    portrait,
    activeCount: active.length,
    pendingCount: pendingRulings.length,
    unmergedCount: unmerged.length,
  }
}
