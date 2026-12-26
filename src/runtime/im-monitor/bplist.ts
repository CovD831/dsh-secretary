/** 纯 TypeScript Apple Binary Plist (bplist00) 解析与编码器（支持 UTF-16BE 中文与防越界/防递归栈溢出）。 */
const MAGIC = 'bplist00'
const COCOA_EPOCH_OFFSET = 978_307_200
const MAX_OBJECTS = 10_000
const MAX_DEPTH = 32
const VALID_SIZES = new Set([1, 2, 4, 8])

function readUIntBE(buf: Buffer, offset: number, size: number): number {
  if (offset < 0 || offset + size > buf.length) throw new Error('bplist offset out of bounds')
  if (size === 1) return buf.readUInt8(offset)
  if (size === 2) return buf.readUInt16BE(offset)
  if (size === 4) return buf.readUInt32BE(offset)
  if (size === 8) return Number(buf.readBigUInt64BE(offset))
  throw new Error(`Unsupported bplist integer size: ${size}`)
}

function readLength(buf: Buffer, offset: number, lo: number): { readonly len: number; readonly start: number } {
  if (lo !== 0x0f) return { len: lo, start: offset + 1 }
  if (offset + 2 > buf.length) throw new Error('bplist length header truncated')
  const marker = buf[offset + 1]!
  if ((marker >> 4) !== 0x1) throw new Error('bplist extended length must be integer')
  const intSize = 1 << (marker & 0x0f)
  return { len: readUIntBE(buf, offset + 2, intSize), start: offset + 2 + intSize }
}

export function parseBplist(input: Buffer | Uint8Array): unknown {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input.buffer, input.byteOffset, input.byteLength)
  if (buf.length < 40 || buf.subarray(0, 8).toString('ascii') !== MAGIC) throw new Error('Invalid bplist00 header')
  const tr = buf.subarray(buf.length - 32)
  const offSize = tr[6]!, refSize = tr[7]!
  const numObjects = Number(tr.readBigUInt64BE(8)), topObject = Number(tr.readBigUInt64BE(16)), offTable = Number(tr.readBigUInt64BE(24))
  if (!VALID_SIZES.has(offSize) || !VALID_SIZES.has(refSize)) throw new Error('Invalid bplist trailer sizes')
  if (numObjects < 1 || numObjects > MAX_OBJECTS || topObject < 0 || topObject >= numObjects) throw new Error('Invalid bplist object counts')
  if (offTable < 8 || offTable + numObjects * offSize > buf.length - 32) throw new Error('Invalid bplist offset table')

  const decodeAt = (refIdx: number, depth: number): unknown => {
    if (depth > MAX_DEPTH) throw new Error('bplist nesting depth exceeded')
    if (refIdx < 0 || refIdx >= numObjects) throw new Error('bplist ref index out of bounds')
    const off = readUIntBE(buf, offTable + refIdx * offSize, offSize)
    if (off < 8 || off >= offTable) throw new Error('bplist object offset out of bounds')
    const marker = buf[off]!, hi = marker >> 4, lo = marker & 0x0f
    if (hi === 0x0) return lo === 0x08 ? false : lo === 0x09 ? true : null
    if (hi === 0x1) {
      const byteLen = 1 << lo
      if (byteLen === 8) {
        if (off + 9 > buf.length) throw new Error('bplist int64 out of bounds')
        return Number(buf.readBigInt64BE(off + 1))
      }
      return readUIntBE(buf, off + 1, byteLen)
    }
    if (hi === 0x2) {
      if (lo === 2 && off + 5 <= buf.length) return buf.readFloatBE(off + 1)
      if (lo === 3 && off + 9 <= buf.length) return buf.readDoubleBE(off + 1)
      throw new Error('Invalid bplist float')
    }
    if (hi === 0x3 && lo === 3 && off + 9 <= buf.length) {
      return new Date((buf.readDoubleBE(off + 1) + COCOA_EPOCH_OFFSET) * 1000).toISOString()
    }
    if (hi === 0x4) {
      const { len, start } = readLength(buf, off, lo)
      if (start + len > offTable) throw new Error('bplist data out of bounds')
      return Buffer.from(buf.subarray(start, start + len))
    }
    if (hi === 0x5) {
      const { len, start } = readLength(buf, off, lo)
      if (start + len > offTable) throw new Error('bplist ascii out of bounds')
      return buf.toString('latin1', start, start + len)
    }
    if (hi === 0x6) {
      const { len, start } = readLength(buf, off, lo), byteLen = len * 2
      if (start + byteLen > offTable) throw new Error('bplist utf16 out of bounds')
      const swapped = Buffer.allocUnsafe(byteLen)
      for (let i = 0; i < byteLen; i += 2) { swapped[i] = buf[start + i + 1]!; swapped[i + 1] = buf[start + i]! }
      return swapped.toString('utf16le')
    }
    if (hi === 0x7) {
      const { len, start } = readLength(buf, off, lo)
      if (start + len > offTable) throw new Error('bplist utf8 out of bounds')
      return buf.toString('utf8', start, start + len)
    }
    if (hi === 0x8) return { CF$UID: readUIntBE(buf, off + 1, lo + 1) }
    if (hi === 0xa || hi === 0xc) {
      const { len, start } = readLength(buf, off, lo)
      if (start + len * refSize > offTable) throw new Error('bplist array out of bounds')
      const out: unknown[] = []
      for (let i = 0; i < len; i++) out.push(decodeAt(readUIntBE(buf, start + i * refSize, refSize), depth + 1))
      return out
    }
    if (hi === 0xd) {
      const { len, start } = readLength(buf, off, lo)
      if (start + len * 2 * refSize > offTable) throw new Error('bplist dict out of bounds')
      const out: Record<string, unknown> = {}
      for (let i = 0; i < len; i++) {
        const key = String(decodeAt(readUIntBE(buf, start + i * refSize, refSize), depth + 1))
        const val = decodeAt(readUIntBE(buf, start + (len + i) * refSize, refSize), depth + 1)
        if (key !== '__proto__') Object.defineProperty(out, key, { value: val, enumerable: true, configurable: true, writable: true })
      }
      return out
    }
    throw new Error(`Unsupported bplist marker: 0x${marker.toString(16)}`)
  }

  return decodeAt(topObject, 0)
}

function writeLengthHeader(base: number, len: number): Buffer {
  if (len < 15) return Buffer.from([base | len])
  if (len <= 0xff) return Buffer.from([base | 0x0f, 0x10, len])
  if (len <= 0xffff) { const b = Buffer.allocUnsafe(4); b[0] = base | 0x0f; b[1] = 0x11; b.writeUInt16BE(len, 2); return b }
  const b = Buffer.allocUnsafe(6); b[0] = base | 0x0f; b[1] = 0x12; b.writeUInt32BE(len, 2); return b
}

export function encodeBplist(root: unknown): Buffer {
  const objs: Buffer[] = []
  const visit = (val: unknown): number => {
    const idx = objs.length
    objs.push(Buffer.alloc(0))
    if (val === null || val === undefined) { objs[idx] = Buffer.from([0x00]); return idx }
    if (typeof val === 'boolean') { objs[idx] = Buffer.from([val ? 0x09 : 0x08]); return idx }
    if (typeof val === 'number') {
      if (Number.isInteger(val) && val >= 0 && val <= 0xffffffff) {
        if (val <= 0xff) objs[idx] = Buffer.from([0x10, val])
        else if (val <= 0xffff) { const b = Buffer.allocUnsafe(3); b[0] = 0x11; b.writeUInt16BE(val, 1); objs[idx] = b }
        else { const b = Buffer.allocUnsafe(5); b[0] = 0x12; b.writeUInt32BE(val, 1); objs[idx] = b }
      } else { const b = Buffer.allocUnsafe(9); b[0] = 0x23; b.writeDoubleBE(val, 1); objs[idx] = b }
      return idx
    }
    if (typeof val === 'string') {
      const ascii = /^[\x00-\x7f]*$/.test(val)
      if (ascii) objs[idx] = Buffer.concat([writeLengthHeader(0x50, val.length), Buffer.from(val, 'latin1')])
      else {
        const le = Buffer.from(val, 'utf16le'), be = Buffer.allocUnsafe(le.length)
        for (let i = 0; i < le.length; i += 2) { be[i] = le[i + 1]!; be[i + 1] = le[i]! }
        objs[idx] = Buffer.concat([writeLengthHeader(0x60, val.length), be])
      }
      return idx
    }
    if (Buffer.isBuffer(val)) { objs[idx] = Buffer.concat([writeLengthHeader(0x40, val.length), val]); return idx }
    if (Array.isArray(val)) {
      const refs = val.map(visit)
      objs[idx] = Buffer.concat([writeLengthHeader(0xa0, refs.length), Buffer.from(refs)])
      return idx
    }
    const entries = Object.entries(val as Record<string, unknown>)
    const kRefs = entries.map(([k]) => visit(k)), vRefs = entries.map(([, v]) => visit(v))
    objs[idx] = Buffer.concat([writeLengthHeader(0xd0, entries.length), Buffer.from([...kRefs, ...vRefs])])
    return idx
  }
  const top = visit(root)
  if (objs.length > 255) throw new Error('encodeBplist only supports <= 255 objects')
  const offsets: number[] = []
  let cursor = 8
  for (const o of objs) { offsets.push(cursor); cursor += o.length }
  const offSize = cursor <= 0xff ? 1 : cursor <= 0xffff ? 2 : 4
  const offBuf = Buffer.allocUnsafe(offsets.length * offSize)
  offsets.forEach((off, i) => {
    if (offSize === 1) offBuf.writeUInt8(off, i)
    else if (offSize === 2) offBuf.writeUInt16BE(off, i * 2)
    else offBuf.writeUInt32BE(off, i * 4)
  })
  const trailer = Buffer.alloc(32)
  trailer[6] = offSize; trailer[7] = 1
  trailer.writeBigUInt64BE(BigInt(objs.length), 8)
  trailer.writeBigUInt64BE(BigInt(top), 16)
  trailer.writeBigUInt64BE(BigInt(cursor), 24)
  return Buffer.concat([Buffer.from(MAGIC, 'ascii'), ...objs, offBuf, trailer])
}
