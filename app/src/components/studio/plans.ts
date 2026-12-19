export type DioramaBackdrop = 'transparent' | 'walnut'
export type ActorStatus = 'idle' | 'working' | 'reviewing' | 'done' | 'needsDecision'
export type HitActionType = 'open-thread' | 'open-task' | 'open-focus' | 'open-memory'

export interface StudioWorkerItem {
  readonly id: string
  readonly title: string
  readonly harness: string
  readonly status: ActorStatus
  readonly tag: string
  readonly subtitle: string
  readonly actionType?: HitActionType
}

export interface StudioSnapshot {
  readonly secretary: ActorStatus
  readonly dreamer?: boolean
  readonly workers: readonly StudioWorkerItem[]
}

export interface HitBox {
  readonly id: string
  readonly x: number
  readonly y: number
  readonly w: number
  readonly h: number
  readonly title: string
  readonly subtitle: string
  readonly harness?: string
  readonly status?: ActorStatus
  readonly actionType: HitActionType
  readonly threadId?: string
  readonly taskId?: string
}

export interface AssetMeta { readonly url: string; readonly w: number; readonly h: number; readonly ax: number; readonly ay: number }

export const DIORAMA_ASSETS: Readonly<Record<string, AssetMeta>> = {
  floor_wood: { url: '/studio/office/floor_wood.png', w: 32, h: 16, ax: 16, ay: 8 },
  corridor_tile: { url: '/studio/office/corridor_tile.png', w: 32, h: 16, ax: 16, ay: 8 },
  stone_tile: { url: '/studio/office/stone_tile.png', w: 32, h: 16, ax: 16, ay: 8 },
  rug_persian: { url: '/studio/office-diorama/rug_persian.png', w: 128, h: 64, ax: 64, ay: 32 },
  rug_sage: { url: '/studio/office-diorama/rug_sage.png', w: 128, h: 64, ax: 64, ay: 32 },
  rug_indigo: { url: '/studio/office-diorama/rug_indigo.png', w: 128, h: 64, ax: 64, ay: 32 },
  welcome_mat: { url: '/studio/office-diorama/welcome_mat.png', w: 64, h: 32, ax: 32, ay: 16 },
  reception_desk: { url: '/studio/office/reception_desk.png', w: 96, h: 72, ax: 48, ay: 58 },
  exec_desk: { url: '/studio/office/exec_desk.png', w: 96, h: 72, ax: 48, ay: 58 },
  desk_cluster: { url: '/studio/office-diorama/desk_cluster.png', w: 128, h: 96, ax: 64, ay: 78 },
  collab_table: { url: '/studio/office-diorama/collab_table.png', w: 128, h: 96, ax: 64, ay: 78 },
  bookshelf: { url: '/studio/office/bookshelf.png', w: 64, h: 56, ax: 32, ay: 50 },
  file_cabinet: { url: '/studio/office/file_cabinet.png', w: 64, h: 56, ax: 32, ay: 50 },
  office_chair: { url: '/studio/office/office_chair.png', w: 32, h: 48, ax: 16, ay: 44 },
  plant_pot: { url: '/studio/office/plant_pot.png', w: 32, h: 48, ax: 16, ay: 44 },
  water_cooler: { url: '/studio/office/water_cooler.png', w: 32, h: 48, ax: 16, ay: 44 },
  lamp_table: { url: '/studio/office-diorama/lamp_table.png', w: 40, h: 52, ax: 20, ay: 44 },
  armchair_green: { url: '/studio/office-diorama/armchair_green.png', w: 56, h: 52, ax: 28, ay: 44 },
  printer_copier: { url: '/studio/office-diorama/printer_copier.png', w: 64, h: 64, ax: 32, ay: 54 },
  courtyard_tree: { url: '/studio/office-diorama/courtyard_tree.png', w: 64, h: 72, ax: 32, ay: 62 },
  window_wide: { url: '/studio/office-diorama/window_wide.png', w: 80, h: 60, ax: 40, ay: 54 },
  facade_window: { url: '/studio/office-diorama/facade_window.png', w: 64, h: 40, ax: 32, ay: 36 },
  wall_sconce: { url: '/studio/office-diorama/wall_sconce.png', w: 24, h: 36, ax: 12, ay: 30 },
  whiteboard_wall: { url: '/studio/office-diorama/whiteboard_wall.png', w: 88, h: 64, ax: 44, ay: 58 },
  idea_board: { url: '/studio/office-diorama/idea_board.png', w: 88, h: 64, ax: 44, ay: 58 },
  wall_painting: { url: '/studio/office-diorama/wall_painting.png', w: 72, h: 56, ax: 36, ay: 50 },
  door_wood: { url: '/studio/office-diorama/door_wood.png', w: 40, h: 64, ax: 20, ay: 58 },
  clock_wall: { url: '/studio/office/clock_wall.png', w: 32, h: 32, ax: 16, ay: 24 },
  char_secretary: { url: '/studio/office/char_secretary.png', w: 128, h: 96, ax: 16, ay: 44 },
  char_worker: { url: '/studio/office/char_worker.png', w: 128, h: 96, ax: 16, ay: 44 },
}

export interface GridPoint { readonly u: number; readonly v: number }
export interface TileSpec { readonly u: number; readonly v: number; readonly id: string }
export interface WallSeg {
  readonly from: GridPoint; readonly to: GridPoint
  readonly startH: number; readonly endH: number
  readonly tier: 'back' | 'partition' | 'cutaway'
  readonly shade: 'lit' | 'shaded' | 'exterior'
  readonly hasWindow?: boolean
}
export interface WallMount { readonly assetId: string; readonly wall: 'back' | 'left'; readonly at: number; readonly bu: number; readonly bv: number; readonly h: number }
export interface RugSpec { readonly id: string; readonly u: number; readonly v: number; readonly w: number; readonly h: number }
export interface EntitySpec {
  readonly id: string; readonly assetId: string; readonly u: number; readonly v: number; readonly size: readonly [number, number]
  readonly kind?: 'memory'; readonly suiteKind?: 'reception' | 'workstation' | 'collab' | 'study'; readonly exterior?: boolean
}
export interface LightSpec { readonly u: number; readonly v: number; readonly r: number; readonly kind: 'sconce' | 'lamp' | 'window' }
export interface RoomPlan {
  readonly cols: number; readonly rows: number; readonly tiles: readonly TileSpec[]; readonly stone: readonly GridPoint[]
  readonly entrance: GridPoint; readonly walls: readonly WallSeg[]; readonly wallMounts: readonly WallMount[]
  readonly rugs: readonly RugSpec[]; readonly entities: readonly EntitySpec[]; readonly lights: readonly LightSpec[]
}

export function buildCompactPlan(): RoomPlan {
  const cols = 12, rows = 8
  const tiles: TileSpec[] = []
  for (let v = 0; v < rows; v++) for (let u = 0; u < cols; u++) tiles.push({ u, v, id: u < 5 ? 'corridor_tile' : 'floor_wood' })
  const stone: GridPoint[] = []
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
      { u: 0.9, v: 0.6, r: 2.7, kind: 'sconce' }, { u: 10.6, v: 0.6, r: 2.8, kind: 'sconce' },
      { u: 0.8, v: 6.0, r: 2.3, kind: 'lamp' }, { u: 2.6, v: 1.4, r: 2.8, kind: 'window' },
    ],
  }
}

export function buildExpandedPlan(): RoomPlan {
  const cols = 16, rows = 10
  const tiles: TileSpec[] = []
  for (let v = 0; v < rows; v++) for (let u = 0; u < cols; u++) tiles.push({ u, v, id: (u < 5 || (v >= 5 && u < 10)) ? 'corridor_tile' : 'floor_wood' })
  const stone: GridPoint[] = []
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
      { id: 'rug_persian', u: 0.7, v: 1.5, w: 3.6, h: 3.6 }, { id: 'rug_sage', u: 6.0, v: 1.4, w: 4.2, h: 4.0 },
      { id: 'rug_indigo', u: 11.6, v: 1.4, w: 3.8, h: 4.0 }, { id: 'rug_persian', u: 0.8, v: 6.8, w: 3.4, h: 2.6 },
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
      { u: 0.8, v: 0.6, r: 2.8, kind: 'sconce' }, { u: 10.3, v: 0.6, r: 2.8, kind: 'sconce' },
      { u: 14.8, v: 7.2, r: 2.5, kind: 'lamp' }, { u: 2.5, v: 1.4, r: 3.0, kind: 'window' },
    ],
  }
}
