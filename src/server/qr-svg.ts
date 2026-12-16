/** 零外部依赖离线 QR Code（ISO/IEC 18004 Byte 模式，V1–V8，EC Level L）SVG 生成器。 */

interface QrSpec {
  readonly v: number; readonly n: number; readonly data: number
  readonly ec: number; readonly blk: number; readonly align: readonly number[]
}

const VERSIONS: readonly QrSpec[] = [
  { v: 1, n: 21, data: 19, ec: 7, blk: 1, align: [] },
  { v: 2, n: 25, data: 34, ec: 10, blk: 1, align: [6, 18] },
  { v: 3, n: 29, data: 55, ec: 15, blk: 1, align: [6, 22] },
  { v: 4, n: 33, data: 80, ec: 20, blk: 1, align: [6, 26] },
  { v: 5, n: 37, data: 108, ec: 26, blk: 1, align: [6, 30] },
  { v: 6, n: 41, data: 68, ec: 18, blk: 2, align: [6, 34] },
  { v: 7, n: 45, data: 78, ec: 20, blk: 2, align: [6, 22, 38] },
  { v: 8, n: 49, data: 97, ec: 24, blk: 2, align: [6, 24, 42] },
]

const GF_EXP = new Uint8Array(512)
const GF_LOG = new Uint8Array(256)
for (let i = 0, x = 1; i < 255; i++) {
  GF_EXP[i] = x; GF_EXP[i + 255] = x; GF_LOG[x] = i
  x = (x << 1) ^ (x & 0x80 ? 0x11d : 0)
}
const gfMul = (a: number, b: number) => (a === 0 || b === 0 ? 0 : GF_EXP[GF_LOG[a]! + GF_LOG[b]!]!)

function rsRemainder(data: Uint8Array, ecLen: number): Uint8Array {
  let gen = [1]
  for (let i = 0; i < ecLen; i++) {
    const next = new Array<number>(gen.length + 1).fill(0)
    for (let j = 0; j < gen.length; j++) { next[j]! ^= gen[j]!; next[j + 1]! ^= gfMul(gen[j]!, GF_EXP[i]!) }
    gen = next
  }
  const rem = new Uint8Array(ecLen)
  for (const byte of data) {
    const factor = byte ^ rem[0]!
    rem.copyWithin(0, 1); rem[ecLen - 1] = 0
    for (let j = 0; j < ecLen; j++) rem[j]! ^= gfMul(gen[j + 1]!, factor)
  }
  return rem
}

function bchEncode(data: number, poly: number, dataBits: number, totalBits: number): number {
  const shift = totalBits - dataBits
  let rem = data << shift
  for (let i = totalBits - 1; i >= shift; i--) if ((rem >> i) & 1) rem ^= poly << (i - shift)
  return (data << shift) | rem
}

function buildCodewordBits(bytes: Uint8Array, spec: QrSpec): boolean[] {
  const totalData = spec.data * spec.blk
  const rawBits: boolean[] = []
  const push = (dst: boolean[], val: number, len: number) => {
    for (let i = len - 1; i >= 0; i--) dst.push(Boolean((val >> i) & 1))
  }
  push(rawBits, 0b0100, 4); push(rawBits, bytes.length, 8)
  for (const b of bytes) push(rawBits, b, 8)
  const capBits = totalData * 8
  for (let i = 0; i < 4 && rawBits.length < capBits; i++) rawBits.push(false)
  while (rawBits.length % 8 !== 0) rawBits.push(false)
  const dataBytes = new Uint8Array(totalData)
  for (let i = 0; i < rawBits.length / 8; i++) {
    let v = 0
    for (let b = 0; b < 8; b++) v = (v << 1) | (rawBits[i * 8 + b] ? 1 : 0)
    dataBytes[i] = v
  }
  for (let i = rawBits.length / 8, p = 0; i < totalData; i++, p++) dataBytes[i] = p % 2 === 0 ? 0xec : 0x11

  const dataBlocks: Uint8Array[] = []
  const ecBlocks: Uint8Array[] = []
  for (let b = 0; b < spec.blk; b++) {
    const chunk = dataBytes.subarray(b * spec.data, (b + 1) * spec.data)
    dataBlocks.push(chunk); ecBlocks.push(rsRemainder(chunk, spec.ec))
  }
  const outBits: boolean[] = []
  for (let i = 0; i < spec.data; i++) for (const blk of dataBlocks) push(outBits, blk[i]!, 8)
  for (let i = 0; i < spec.ec; i++) for (const blk of ecBlocks) push(outBits, blk[i]!, 8)
  return outBits
}

function placeFunctions(spec: QrSpec, mod: boolean[][], res: boolean[][]): void {
  const n = spec.n
  const set = (r: number, c: number, v: boolean) => {
    if (r >= 0 && r < n && c >= 0 && c < n) { mod[r]![c] = v; res[r]![c] = true }
  }
  const drawFinder = (r0: number, c0: number) => {
    for (let dr = -1; dr <= 7; dr++) for (let dc = -1; dc <= 7; dc++) {
      const dark = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6
        && (dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4))
      set(r0 + dr, c0 + dc, dark)
    }
  }
  drawFinder(0, 0); drawFinder(0, n - 7); drawFinder(n - 7, 0)
  for (const cr of spec.align) for (const cc of spec.align) {
    if ((cr < 9 && cc < 9) || (cr < 9 && cc >= n - 8) || (cr >= n - 8 && cc < 9)) continue
    for (let dr = -2; dr <= 2; dr++) for (let dc = -2; dc <= 2; dc++) {
      set(cr + dr, cc + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1)
    }
  }
  for (let i = 8; i < n - 8; i++) { set(6, i, i % 2 === 0); set(i, 6, i % 2 === 0) }
  set(4 * spec.v + 9, 8, true)
  for (let i = 0; i <= 8; i++) { res[8]![i] = true; res[i]![8] = true }
  for (let i = 0; i < 8; i++) { res[8]![n - 1 - i] = true; if (i < 7) res[n - 1 - i]![8] = true }
  if (spec.v >= 7) {
    const ver = bchEncode(spec.v, 0x1f25, 6, 18)
    for (let i = 0; i < 6; i++) for (let j = 0; j < 3; j++) {
      const bit = Boolean((ver >> (i * 3 + j)) & 1)
      set(n - 11 + j, i, bit); set(i, n - 11 + j, bit)
    }
  }
}

export function encodeQrMatrix(text: string): boolean[][] {
  const bytes = new TextEncoder().encode(text)
  const spec = VERSIONS.find(v => bytes.length <= v.data * v.blk - 2)
  if (!spec) throw new Error(`QR 内容超出 V8-L 上限 (192 bytes): ${bytes.length}`)
  const n = spec.n
  const mod = Array.from({ length: n }, () => new Array<boolean>(n).fill(false))
  const res = Array.from({ length: n }, () => new Array<boolean>(n).fill(false))
  placeFunctions(spec, mod, res)

  const bits = buildCodewordBits(bytes, spec)
  let idx = 0, dir = -1
  for (let col = n - 1; col > 0; col -= 2) {
    if (col === 6) col--
    for (let step = 0; step < n; step++) {
      const r = dir === -1 ? n - 1 - step : step
      for (const c of [col, col - 1]) {
        if (res[r]![c]) continue
        const bit = idx < bits.length ? bits[idx++]! : false
        mod[r]![c] = (r + c) % 2 === 0 ? !bit : bit
      }
    }
    dir = -dir
  }

  const fmt = bchEncode(0b01000, 0x537, 5, 15) ^ 0x5412
  const tlR = [8, 8, 8, 8, 8, 8, 8, 8, 7, 5, 4, 3, 2, 1, 0]
  const tlC = [0, 1, 2, 3, 4, 5, 7, 8, 8, 8, 8, 8, 8, 8, 8]
  for (let k = 0; k < 15; k++) {
    const bit = Boolean((fmt >> (14 - k)) & 1)
    mod[tlR[k]!]![tlC[k]!] = bit
    if (k < 7) mod[n - 1 - k]![8] = bit
    else mod[8]![n - 15 + k] = bit
  }
  return mod
}

export function renderQrSvg(text: string): string {
  const matrix = encodeQrMatrix(text)
  const q = 4, dim = matrix.length + q * 2
  const cmds: string[] = []
  for (let r = 0; r < matrix.length; r++) {
    const row = matrix[r]!
    for (let c = 0; c < row.length; c++) {
      if (!row[c]) continue
      let end = c + 1
      while (end < row.length && row[end]) end++
      cmds.push(`M${c + q} ${r + q}h${end - c}v1h-${end - c}z`)
      c = end - 1
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${dim} ${dim}" shape-rendering="crispEdges"><rect width="100%" height="100%" fill="#faf6ee"/><path fill="#241d18" d="${cmds.join('')}"/></svg>`
}

export function toQrSvgDataUrl(text: string): string {
  return `data:image/svg+xml;base64,${Buffer.from(renderQrSvg(text), 'utf8').toString('base64')}`
}
