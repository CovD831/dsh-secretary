/** 零依赖 RFC 6455 WebSocket 编解码器（服务端 Upgrade 升级 + 客户端握手与掩码帧收发，限 4MB 载荷）。 */
import { createHash, randomBytes } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { request as httpRequest, type IncomingMessage } from 'node:http'
import { request as httpsRequest } from 'node:https'
import type { Duplex } from 'node:stream'

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
export const MAX_WS_PAYLOAD = 4 * 1024 * 1024
const wsAccept = (key: string): string => createHash('sha1').update(key + WS_GUID, 'latin1').digest('base64')

function encodeWsFrame(opcode: number, payload: Buffer, mask: boolean): Buffer {
  const len = payload.length, headLen = len < 126 ? 2 : len < 65536 ? 4 : 10, maskLen = mask ? 4 : 0
  const out = Buffer.allocUnsafe(headLen + maskLen + len)
  out[0] = 0x80 | (opcode & 0x0f)
  const maskBit = mask ? 0x80 : 0
  if (len < 126) { out[1] = maskBit | len }
  else if (len < 65536) { out[1] = maskBit | 126; out.writeUInt16BE(len, 2) }
  else { out[1] = maskBit | 127; out.writeBigUInt64BE(BigInt(len), 2) }
  if (mask) {
    const key = randomBytes(4); key.copy(out, headLen)
    for (let i = 0, s = headLen + 4; i < len; i++) out[s + i] = payload[i]! ^ key[i & 3]!
  } else { payload.copy(out, headLen) }
  return out
}

export class WsConnection extends EventEmitter {
  private buf: Buffer = Buffer.alloc(0)
  private closed = false
  private closeEmitted = false
  private fragOpcode: number | null = null
  private fragChunks: Buffer[] = []
  private fragBytes = 0
  private pendingMessages: string[] = []

  constructor(private readonly socket: Duplex, initialHead: Buffer, private readonly outboundMask: boolean) {
    super()
    if ('setNoDelay' in socket && typeof socket.setNoDelay === 'function') socket.setNoDelay(true)
    socket.pause()
    this.on('newListener', ev => {
      if (ev === 'message' && this.pendingMessages.length > 0) {
        queueMicrotask(() => {
          while (this.pendingMessages.length > 0 && this.listenerCount('message') > 0) this.emit('message', this.pendingMessages.shift()!)
        })
      }
    })
    socket.on('data', c => this.onData(Buffer.isBuffer(c) ? c : Buffer.from(c)))
    socket.on('error', err => { if (!this.closed) this.emit('error', err); this.finishClose(1006, '') })
    socket.on('close', () => this.finishClose(1006, ''))
    setImmediate(() => {
      if (initialHead.length > 0) this.onData(initialHead)
      if (!this.closed && !socket.destroyed) socket.resume()
    })
  }

  isOpen(): boolean { return !this.closed && !this.socket.destroyed }
  sendText(data: string): void {
    if (!this.isOpen()) return
    const payload = Buffer.from(data, 'utf8')
    if (payload.length > MAX_WS_PAYLOAD) throw new Error('WebSocket payload exceeds 4MB limit')
    this.socket.write(encodeWsFrame(0x1, payload, this.outboundMask))
  }
  ping(data: Buffer = Buffer.alloc(0)): void {
    if (this.isOpen()) this.socket.write(encodeWsFrame(0x9, data.subarray(0, 125), this.outboundMask))
  }
  close(code = 1000, reason = ''): void {
    if (this.closed) return
    this.closed = true
    const reasonBuf = Buffer.from(reason, 'utf8').subarray(0, 123), payload = Buffer.allocUnsafe(2 + reasonBuf.length)
    payload.writeUInt16BE(code, 0); reasonBuf.copy(payload, 2)
    try { this.socket.write(encodeWsFrame(0x8, payload, this.outboundMask)); this.socket.end() } catch { /* ignore */ }
    setTimeout(() => { if (!this.socket.destroyed) this.socket.destroy() }, 500).unref()
    this.finishClose(code, reasonBuf.toString('utf8'))
  }
  destroy(): void { this.closed = true; this.socket.destroy(); this.finishClose(1006, '') }

  private finishClose(code: number, reason: string): void {
    this.closed = true
    if (this.closeEmitted) return
    this.closeEmitted = true; this.emit('close', code, reason)
  }

  private onData(chunk: Buffer): void {
    if (this.closed) return
    this.buf = this.buf.length > 0 ? Buffer.concat([this.buf, chunk]) : chunk
    while (this.buf.length >= 2 && !this.closed) {
      const b0 = this.buf[0]!, b1 = this.buf[1]!, fin = (b0 & 0x80) !== 0, opcode = b0 & 0x0f, masked = (b1 & 0x80) !== 0
      let len = b1 & 0x7f, offset = 2
      if (len === 126) { if (this.buf.length < 4) return; len = this.buf.readUInt16BE(2); offset = 4 }
      else if (len === 127) {
        if (this.buf.length < 10) return
        const big = this.buf.readBigUInt64BE(2)
        if (big > BigInt(MAX_WS_PAYLOAD)) { this.close(1009, 'Frame too large'); return }
        len = Number(big); offset = 10
      }
      if (len > MAX_WS_PAYLOAD) { this.close(1009, 'Frame too large'); return }
      const total = offset + (masked ? 4 : 0) + len
      if (this.buf.length < total) return
      let payload = this.buf.subarray(offset + (masked ? 4 : 0), total)
      if (masked) {
        const mask = this.buf.subarray(offset, offset + 4); payload = Buffer.from(payload)
        for (let i = 0; i < payload.length; i++) payload[i] = payload[i]! ^ mask[i & 3]!
      }
      this.buf = this.buf.subarray(total)
      this.dispatchFrame(fin, opcode, payload)
    }
  }

  private dispatchFrame(fin: boolean, opcode: number, payload: Buffer): void {
    if (opcode === 0x8) {
      const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005
      const reason = payload.length > 2 ? payload.subarray(2).toString('utf8') : ''
      if (!this.closed) {
        this.closed = true
        try { this.socket.write(encodeWsFrame(0x8, payload.subarray(0, 125), this.outboundMask)); this.socket.end() } catch { /* ignore */ }
      }
      this.finishClose(code, reason); return
    }
    if (opcode === 0x9) { if (this.isOpen()) this.socket.write(encodeWsFrame(0xA, payload.subarray(0, 125), this.outboundMask)); return }
    if (opcode === 0xA) { this.emit('pong', payload); return }
    if (opcode !== 0x0) {
      if (this.fragOpcode !== null) { this.close(1002, 'Unexpected frame'); return }
      if (fin) { if (opcode === 0x1) this.deliverText(payload.toString('utf8')); return }
      this.fragOpcode = opcode; this.fragChunks = [payload]; this.fragBytes = payload.length; return
    }
    if (this.fragOpcode === null) { this.close(1002, 'Unexpected continuation'); return }
    if ((this.fragBytes += payload.length) > MAX_WS_PAYLOAD) { this.close(1009, 'Message too large'); return }
    this.fragChunks.push(payload)
    if (fin) {
      const op = this.fragOpcode, full = Buffer.concat(this.fragChunks)
      this.fragOpcode = null; this.fragChunks = []; this.fragBytes = 0
      if (op === 0x1) this.deliverText(full.toString('utf8'))
    }
  }

  private deliverText(text: string): void {
    if (this.listenerCount('message') > 0) this.emit('message', text)
    else this.pendingMessages.push(text)
  }
}

export function upgradeToWebSocket(req: IncomingMessage, socket: Duplex, head: Buffer): WsConnection | null {
  const upgrade = String(req.headers.upgrade ?? '').toLowerCase()
  const key = typeof req.headers['sec-websocket-key'] === 'string' ? req.headers['sec-websocket-key'].trim() : ''
  if (!upgrade.includes('websocket') || !key) return null
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${wsAccept(key)}\r\n\r\n`)
  return new WsConnection(socket, head, false)
}

export function connectWebSocketClient(
  rawUrl: string,
  opts?: { readonly headers?: Record<string, string>; readonly timeoutMs?: number },
): Promise<WsConnection> {
  return new Promise((resolveConn, rejectConn) => {
    const u = new URL(rawUrl)
    if (u.protocol !== 'ws:' && u.protocol !== 'wss:') { rejectConn(new Error(`Unsupported WebSocket protocol: ${u.protocol}`)); return }
    const key = randomBytes(16).toString('base64'), expected = wsAccept(key), isTls = u.protocol === 'wss:'
    const reqFn = isTls ? httpsRequest : httpRequest
    const port = u.port ? Number(u.port) : (isTls ? 443 : 80)
    const headers: Record<string, string> = {
      ...(opts?.headers ?? {}), connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-key': key, 'sec-websocket-version': '13',
    }
    let settled = false
    const fail = (err: Error & { statusCode?: number }) => { if (!settled) { settled = true; clearTimeout(timer); rejectConn(err) } }
    const req = reqFn({ hostname: u.hostname, port, path: `${u.pathname}${u.search}`, method: 'GET', headers })
    const timer = setTimeout(() => { req.destroy(); fail(new Error('WebSocket handshake timeout')) }, opts?.timeoutMs ?? 10_000)
    timer.unref()
    req.on('upgrade', (res, socket, head) => {
      if (settled) { socket.destroy(); return }
      const accept = String(res.headers['sec-websocket-accept'] ?? '').trim()
      if (res.statusCode !== 101 || accept !== expected) {
        socket.destroy(); fail(Object.assign(new Error(`Invalid WebSocket upgrade (${res.statusCode ?? 0})`), { statusCode: res.statusCode ?? 0 })); return
      }
      settled = true; clearTimeout(timer); resolveConn(new WsConnection(socket, head, true))
    })
    req.on('response', res => {
      const chunks: Buffer[] = []
      res.on('data', c => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)))
      res.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8')
        fail(Object.assign(new Error(`WebSocket rejected with HTTP ${res.statusCode ?? 0}`), { statusCode: res.statusCode ?? 0, body }))
      })
    })
    req.on('error', err => fail(err))
    req.end()
  })
}
