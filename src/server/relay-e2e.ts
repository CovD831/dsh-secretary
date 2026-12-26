/** 同构 WebCrypto 端到端加密中继服务端应答器：P-256 ECDH + HKDF 双向密钥确认 + AES-256-GCM 隧道与分片回环代理。 */
import { request as httpRequest } from 'node:http'
import { connectWebSocketClient, type WsConnection } from './ws-codec.ts'

export const RELAY_E2E_PROTOCOL = 'dsh-relay-e2e/v1'
export const RELAY_E2E_CHUNK_BYTES = 256 * 1024
const C2S_PREFIX = new Uint8Array([0x43, 0x32, 0x53, 0x00])
const S2C_PREFIX = new Uint8Array([0x53, 0x32, 0x43, 0x00])
const HOP_DROP = new Set([
  'host', 'connection', 'content-length', 'transfer-encoding', 'upgrade',
  'sec-websocket-key', 'sec-websocket-version', 'sec-websocket-extensions',
  'cf-connecting-ip', 'cf-ray', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-real-ip', 'forwarded', 'via',
])
const enc = new TextEncoder()
const dec = new TextDecoder()
const subtle = globalThis.crypto.subtle
const toAb = (u: Uint8Array): ArrayBuffer => u.buffer.slice(u.byteOffset, u.byteOffset + u.byteLength) as ArrayBuffer

export const b64uEncode = (u: Uint8Array): string => Buffer.from(u).toString('base64url')
export const b64uDecode = (s: string): Uint8Array => new Uint8Array(Buffer.from(s, 'base64url'))

export interface DerivedE2eKeys {
  readonly c2sKey: CryptoKey
  readonly s2cKey: CryptoKey
  readonly confirmKey: CryptoKey
}

export function makeAeadIv(prefix4: Uint8Array, seq: number): Uint8Array {
  const iv = new Uint8Array(12)
  iv.set(prefix4, 0)
  new DataView(iv.buffer).setBigUint64(4, BigInt(seq), false)
  return iv
}

export async function deriveTunnelKeys(opts: {
  readonly privateKey: CryptoKey
  readonly peerPublicKeyRaw: Uint8Array
  readonly e2eKeyB64u: string
  readonly nodeId: string
  readonly epkCliB64u: string
  readonly nCliB64u: string
  readonly epkSrvB64u: string
  readonly nSrvB64u: string
}): Promise<DerivedE2eKeys> {
  const salt = b64uDecode(opts.e2eKeyB64u)
  if (salt.length < 16) throw new Error('E2EE master key too short')
  const peerKey = await subtle.importKey('raw', toAb(opts.peerPublicKeyRaw), { name: 'ECDH', namedCurve: 'P-256' }, false, [])
  const dhBits = await subtle.deriveBits({ name: 'ECDH', public: peerKey }, opts.privateKey, 256)
  const hkdfKey = await subtle.importKey('raw', dhBits, 'HKDF', false, ['deriveBits'])
  const info = enc.encode(`${RELAY_E2E_PROTOCOL}|${opts.nodeId}|${opts.epkCliB64u}|${opts.nCliB64u}|${opts.epkSrvB64u}|${opts.nSrvB64u}`)
  const okm = new Uint8Array(await subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: toAb(salt), info: toAb(info) }, hkdfKey, 96 * 8))
  const [c2sKey, s2cKey, confirmKey] = await Promise.all([
    subtle.importKey('raw', toAb(okm.subarray(0, 32)), { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']),
    subtle.importKey('raw', toAb(okm.subarray(32, 64)), { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']),
    subtle.importKey('raw', toAb(okm.subarray(64, 96)), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']),
  ])
  return { c2sKey, s2cKey, confirmKey }
}

interface PendingReqStream { readonly method: string; readonly path: string; readonly headers: Record<string, string>; readonly chunks: Uint8Array[] }

export class RelayE2eResponder {
  private state: 'await_hi' | 'await_ok' | 'ready' | 'closed' = 'await_hi'
  private keys?: DerivedE2eKeys
  private sendSeq = 0
  private recvSeq = 0
  private sendChain: Promise<void> = Promise.resolve()
  private recvChain: Promise<void> = Promise.resolve()
  private readonly pendingReqs = new Map<string, PendingReqStream>()
  private readonly eventStreams = new Map<string, WsConnection>()

  constructor(private readonly opts: {
    readonly nodeId: string
    readonly e2eKey: string
    readonly getLocalPort: () => number
    readonly sendRaw: (text: string) => void
    readonly closeStream: (code: number, reason: string) => void
  }) {}

  onRawFrame(raw: string): void {
    this.recvChain = this.recvChain.then(() => this.processFrame(raw)).catch(err => {
      this.failAndClose(1008, err instanceof Error ? err.message : 'E2EE frame error')
    })
  }

  private async processFrame(raw: string): Promise<void> {
    if (this.state === 'closed') return
    let msg: Record<string, unknown>
    try { msg = JSON.parse(raw) as Record<string, unknown> } catch { throw new Error('Invalid E2EE JSON') }
    const t = msg['t']
    if (this.state === 'await_hi') {
      if (t !== 'hi') throw new Error('Expected hi')
      const epkCli = String(msg['epk'] ?? ''), nCli = String(msg['n'] ?? '')
      if (!epkCli || !nCli) throw new Error('Missing hi params')
      const kp = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits'])
      const epkSrvBytes = new Uint8Array(await subtle.exportKey('raw', kp.publicKey))
      const epkSrv = b64uEncode(epkSrvBytes)
      const nSrvBytes = globalThis.crypto.getRandomValues(new Uint8Array(16))
      const nSrv = b64uEncode(nSrvBytes)
      this.keys = await deriveTunnelKeys({
        privateKey: kp.privateKey, peerPublicKeyRaw: b64uDecode(epkCli), e2eKeyB64u: this.opts.e2eKey,
        nodeId: this.opts.nodeId, epkCliB64u: epkCli, nCliB64u: nCli, epkSrvB64u: epkSrv, nSrvB64u: nSrv,
      })
      const macS = new Uint8Array(await subtle.sign('HMAC', this.keys.confirmKey, toAb(enc.encode('srv-ok'))))
      this.state = 'await_ok'
      this.opts.sendRaw(JSON.stringify({ t: 'ack', epk: epkSrv, n: nSrv, mac: b64uEncode(macS) }))
      return
    }
    if (this.state === 'await_ok') {
      if (t !== 'ok' || !this.keys) throw new Error('Expected ok')
      const valid = await subtle.verify('HMAC', this.keys.confirmKey, toAb(b64uDecode(String(msg['mac'] ?? ''))), toAb(enc.encode('cli-ok')))
      if (!valid) {
        this.opts.sendRaw(JSON.stringify({ t: 'err', code: 'E2E_AUTH_FAILED', error: '端到端加密密钥校验失败' }))
        this.failAndClose(4401, 'E2E_AUTH_FAILED')
        return
      }
      this.state = 'ready'
      return
    }
    if (t !== 'd' || !this.keys) throw new Error('Expected encrypted frame')
    const seq = Number(msg['s'])
    if (!Number.isInteger(seq) || seq !== this.recvSeq) throw new Error('Invalid E2EE seq')
    this.recvSeq += 1
    const plain = new Uint8Array(await subtle.decrypt(
      { name: 'AES-GCM', iv: toAb(makeAeadIv(C2S_PREFIX, seq)), additionalData: toAb(enc.encode(`${RELAY_E2E_PROTOCOL}|${seq}`)) },
      this.keys.c2sKey, toAb(b64uDecode(String(msg['p'] ?? ''))),
    ))
    const inner = JSON.parse(dec.decode(plain)) as Record<string, unknown>
    this.handleInnerMessage(inner)
  }

  private sendEncrypted(inner: Record<string, unknown>): void {
    if (this.state !== 'ready' || !this.keys) return
    const payload = enc.encode(JSON.stringify(inner))
    this.sendChain = this.sendChain.then(async () => {
      if (this.state !== 'ready' || !this.keys) return
      const seq = this.sendSeq++
      const cipher = new Uint8Array(await subtle.encrypt(
        { name: 'AES-GCM', iv: toAb(makeAeadIv(S2C_PREFIX, seq)), additionalData: toAb(enc.encode(`${RELAY_E2E_PROTOCOL}|${seq}`)) },
        this.keys.s2cKey, toAb(payload),
      ))
      this.opts.sendRaw(JSON.stringify({ t: 'd', s: seq, p: b64uEncode(cipher) }))
    }).catch(() => { this.failAndClose(1011, 'E2EE encrypt error') })
  }

  private handleInnerMessage(msg: Record<string, unknown>): void {
    const k = msg['k'], id = String(msg['id'] ?? '')
    if (k === 'req') {
      const body = msg['bodyB64'] ? Buffer.from(b64uDecode(String(msg['bodyB64']))) : Buffer.alloc(0)
      void this.forwardLoopbackHttp(id, String(msg['method'] ?? 'GET'), String(msg['path'] ?? '/'), (msg['headers'] as Record<string, string>) ?? {}, body)
    } else if (k === 'req_head') {
      this.pendingReqs.set(id, { method: String(msg['method'] ?? 'GET'), path: String(msg['path'] ?? '/'), headers: (msg['headers'] as Record<string, string>) ?? {}, chunks: [] })
    } else if (k === 'req_chunk') {
      this.pendingReqs.get(id)?.chunks.push(b64uDecode(String(msg['chunkB64'] ?? '')))
    } else if (k === 'req_end') {
      const rec = this.pendingReqs.get(id)
      if (!rec) return
      this.pendingReqs.delete(id)
      void this.forwardLoopbackHttp(id, rec.method, rec.path, rec.headers, Buffer.concat(rec.chunks.map(c => Buffer.from(c))))
    } else if (k === 'ev_open') {
      void this.openLoopbackEvents(String(msg['subId'] ?? ''), Number(msg['sinceSeq'] ?? 0), typeof msg['token'] === 'string' ? msg['token'] : undefined)
    } else if (k === 'ev_close') {
      const subId = String(msg['subId'] ?? ''), lws = this.eventStreams.get(subId)
      if (lws) { this.eventStreams.delete(subId); lws.close(1000, 'client closed') }
    }
  }

  private sanitizeLoopbackHeaders(raw: Record<string, string>, localPort: number): Record<string, string> {
    const out: Record<string, string> = {}
    for (const [k, v] of Object.entries(raw)) {
      const lk = k.toLowerCase()
      if (!HOP_DROP.has(lk) && typeof v === 'string') out[lk] = v
    }
    out['host'] = `127.0.0.1:${localPort}`
    out['x-dsh-relay-hop'] = '1'
    return out
  }

  private async forwardLoopbackHttp(id: string, method: string, path: string, rawHeaders: Record<string, string>, bodyBuf: Buffer): Promise<void> {
    const localPort = this.opts.getLocalPort(), headers = this.sanitizeLoopbackHeaders(rawHeaders, localPort)
    if (bodyBuf.length > 0) headers['content-length'] = String(bodyBuf.length)
    await new Promise<void>(done => {
      const req = httpRequest({ host: '127.0.0.1', port: localPort, method, path, headers }, res => {
        const chunks: Buffer[] = []
        res.on('data', c => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)))
        res.on('end', () => {
          const outHeaders: Record<string, string | string[]> = {}
          for (const [k, v] of Object.entries(res.headers)) if (v !== undefined) outHeaders[k] = v
          const full = Buffer.concat(chunks), status = res.statusCode ?? 502
          if (full.length <= RELAY_E2E_CHUNK_BYTES) {
            this.sendEncrypted({ k: 'res', id, status, headers: outHeaders, bodyB64: b64uEncode(full) })
          } else {
            this.sendEncrypted({ k: 'res_head', id, status, headers: outHeaders })
            for (let off = 0; off < full.length; off += RELAY_E2E_CHUNK_BYTES) {
              this.sendEncrypted({ k: 'res_chunk', id, chunkB64: b64uEncode(full.subarray(off, off + RELAY_E2E_CHUNK_BYTES)) })
            }
            this.sendEncrypted({ k: 'res_end', id })
          }
          done()
        })
      })
      req.on('error', err => {
        this.sendEncrypted({ k: 'res', id, status: 502, headers: { 'content-type': 'application/json' }, bodyB64: b64uEncode(enc.encode(JSON.stringify({ error: err.message }))) })
        done()
      })
      if (bodyBuf.length > 0) req.write(bodyBuf)
      req.end()
    })
  }

  private async openLoopbackEvents(subId: string, sinceSeq: number, token?: string): Promise<void> {
    const localPort = this.opts.getLocalPort()
    const q = `sinceSeq=${Math.max(0, Math.floor(sinceSeq))}${token ? `&mob_token=${encodeURIComponent(token)}` : ''}`
    try {
      const lws = await connectWebSocketClient(`ws://127.0.0.1:${localPort}/api/events/ws?${q}`, {
        headers: { host: `127.0.0.1:${localPort}`, 'x-dsh-relay-hop': '1' },
      })
      if (this.state !== 'ready') { lws.close(1000, 'closed'); return }
      this.eventStreams.set(subId, lws)
      this.sendEncrypted({ k: 'ev_ready', subId })
      lws.on('message', (data: string) => this.sendEncrypted({ k: 'ev_frame', subId, data }))
      lws.on('close', (code: number, reason: string) => {
        if (this.eventStreams.delete(subId)) this.sendEncrypted({ k: 'ev_close', subId, code, reason })
      })
    } catch (err) {
      const st = typeof (err as { statusCode?: unknown })?.statusCode === 'number' ? (err as { statusCode: number }).statusCode : 502
      this.sendEncrypted({ k: 'ev_close', subId, code: st === 401 || st === 403 ? 4401 : 1008, reason: err instanceof Error ? err.message : 'rejected' })
    }
  }

  private failAndClose(code: number, reason: string): void {
    if (this.state === 'closed') return
    this.dispose()
    this.opts.closeStream(code, reason)
  }

  dispose(): void {
    this.state = 'closed'
    this.pendingReqs.clear()
    for (const [sid, ws] of this.eventStreams) { this.eventStreams.delete(sid); ws.close(1001, 'e2e closed') }
  }
}
