/** 前端同构 WebCrypto 零知识 E2EE 中继客户端隧道：P-256 ECDH + HKDF 双向鉴权 + AES-256-GCM 复用通道。 */
import {
  b64uDecode, b64uEncode, bodyToBytes, buildE2eWsUrl, C2S_PREFIX, CHUNK_BYTES,
  dec, enc, getSubtle, makeAeadIv, normalizeInitHeaders, RELAY_E2E_PROTOCOL, S2C_PREFIX, toAb, toResponseHeaders,
} from './relay-e2e-crypto.ts'

export { RELAY_E2E_PROTOCOL }
const HANDSHAKE_TIMEOUT_MS = 10_000
const REQ_TIMEOUT_MS = 35_000

export interface E2eWebSocketLike {
  readonly readyState: number
  onopen: (() => void) | null
  onmessage: ((ev: { data: unknown }) => void) | null
  onerror: ((ev: unknown) => void) | null
  onclose: ((ev: { code?: number; reason?: string }) => void) | null
  send(data: string): void
  close(code?: number, reason?: string): void
}

export type E2eWebSocketFactory = (url: string) => E2eWebSocketLike
let customWsFactory: E2eWebSocketFactory | undefined
export function setRelayWebSocketFactoryForTest(factory?: E2eWebSocketFactory): void {
  customWsFactory = factory
}

interface PendingHttp {
  readonly resolve: (res: Response) => void
  readonly reject: (err: Error) => void
  readonly timer: ReturnType<typeof setTimeout>
  status?: number
  headers?: Headers
  chunks?: Uint8Array[]
}

interface EventSub {
  readonly onOpen?: () => void
  readonly onMessage: (data: string) => void
  readonly onClose: (code: number, reason: string) => void
}

export class RelayE2eTunnel {
  private ws?: E2eWebSocketLike
  private c2sKey?: CryptoKey
  private s2cKey?: CryptoKey
  private ready = false
  private closed = false
  private connectPromise?: Promise<void>
  private sendSeq = 0
  private recvSeq = 0
  private seqGen = 0
  private sendChain: Promise<void> = Promise.resolve()
  private recvChain: Promise<void> = Promise.resolve()
  private readonly pendingHttp = new Map<string, PendingHttp>()
  private readonly eventSubs = new Map<string, EventSub>()

  constructor(
    private readonly baseUrl: string,
    private readonly nodeId: string,
    private readonly e2eKey: string,
  ) {}

  isAlive(): boolean { return !this.closed }
  isReady(): boolean { return !this.closed && this.ready && this.ws?.readyState === 1 }
  close(reason = 'client closed'): void { if (!this.closed) this.teardown(reason, 1000) }

  private async ensureConnected(): Promise<void> {
    if (this.closed) throw new Error('E2EE 隧道已关闭')
    if (this.ready && this.ws?.readyState === 1) return
    if (this.connectPromise) return this.connectPromise
    this.connectPromise = this.handshake().catch(err => {
      this.connectPromise = undefined
      throw err
    })
    return this.connectPromise
  }

  private handshake(): Promise<void> {
    const subtle = getSubtle(), salt = b64uDecode(this.e2eKey)
    if (salt.length < 16) return Promise.reject(new Error('E2E_AUTH_FAILED: 端到端加密密钥格式无效'))
    const wsUrl = buildE2eWsUrl(this.baseUrl, this.nodeId)
    const ws: E2eWebSocketLike = customWsFactory ? customWsFactory(wsUrl) : (new WebSocket(wsUrl) as unknown as E2eWebSocketLike)
    this.ws = ws; this.ready = false; this.sendSeq = 0; this.recvSeq = 0

    return new Promise((resolve, reject) => {
      let settled = false, phase: 'await_ack' | 'ready' = 'await_ack'
      let epkCli = '', nCli = '', kp: CryptoKeyPair | undefined
      const timer = setTimeout(() => fail(new Error('E2EE 隧道握手超时')), HANDSHAKE_TIMEOUT_MS)
      const fail = (err: Error) => {
        if (settled) return
        settled = true; clearTimeout(timer)
        this.teardown(err.message)
        reject(err)
      }

      ws.onopen = () => {
        void (async () => {
          const localKp = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits'])
          kp = localKp
          epkCli = b64uEncode(new Uint8Array(await subtle.exportKey('raw', localKp.publicKey)))
          nCli = b64uEncode(globalThis.crypto.getRandomValues(new Uint8Array(16)))
          ws.send(JSON.stringify({ t: 'hi', epk: epkCli, n: nCli }))
        })().catch(e => fail(e instanceof Error ? e : new Error(String(e))))
      }

      ws.onmessage = ev => {
        const raw = String(ev.data ?? '')
        this.recvChain = this.recvChain.then(async () => {
          const msg = JSON.parse(raw) as Record<string, unknown>
          if (msg['t'] === 'err') throw new Error(`${String(msg['code'] ?? 'E2E_ERROR')}: ${String(msg['error'] ?? '加密隧道拒绝连接')}`)
          if (phase === 'await_ack') {
            if (msg['t'] !== 'ack' || !kp) throw new Error('E2EE 握手响应异常')
            const epkSrv = String(msg['epk'] ?? ''), nSrv = String(msg['n'] ?? ''), macS = String(msg['mac'] ?? '')
            const peerKey = await subtle.importKey('raw', toAb(b64uDecode(epkSrv)), { name: 'ECDH', namedCurve: 'P-256' }, false, [])
            const dh = await subtle.deriveBits({ name: 'ECDH', public: peerKey }, kp.privateKey, 256)
            const hkdfKey = await subtle.importKey('raw', dh, 'HKDF', false, ['deriveBits'])
            const info = enc.encode(`${RELAY_E2E_PROTOCOL}|${this.nodeId}|${epkCli}|${nCli}|${epkSrv}|${nSrv}`)
            const okm = new Uint8Array(await subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: toAb(salt), info: toAb(info) }, hkdfKey, 96 * 8))
            const [c2s, s2c, confirm] = await Promise.all([
              subtle.importKey('raw', toAb(okm.subarray(0, 32)), { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']),
              subtle.importKey('raw', toAb(okm.subarray(32, 64)), { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']),
              subtle.importKey('raw', toAb(okm.subarray(64, 96)), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']),
            ])
            const okS = await subtle.verify('HMAC', confirm, toAb(b64uDecode(macS)), toAb(enc.encode('srv-ok')))
            if (!okS) throw new Error('E2E_AUTH_FAILED: 端到端加密密钥校验失败，请重新扫码配对')
            const macC = new Uint8Array(await subtle.sign('HMAC', confirm, toAb(enc.encode('cli-ok'))))
            this.c2sKey = c2s; this.s2cKey = s2c; phase = 'ready'; this.ready = true
            ws.send(JSON.stringify({ t: 'ok', mac: b64uEncode(macC) }))
            if (!settled) { settled = true; clearTimeout(timer); resolve() }
            return
          }
          if (msg['t'] !== 'd' || !this.s2cKey) throw new Error('Invalid E2EE frame')
          const seq = Number(msg['s'])
          if (!Number.isInteger(seq) || seq !== this.recvSeq) throw new Error('Invalid E2EE seq')
          this.recvSeq += 1
          const plain = new Uint8Array(await subtle.decrypt(
            { name: 'AES-GCM', iv: toAb(makeAeadIv(S2C_PREFIX, seq)), additionalData: toAb(enc.encode(`${RELAY_E2E_PROTOCOL}|${seq}`)) },
            this.s2cKey, toAb(b64uDecode(String(msg['p'] ?? ''))),
          ))
          this.handleInner(JSON.parse(dec.decode(plain)) as Record<string, unknown>)
        }).catch(e => {
          const err = e instanceof Error ? e : new Error(String(e))
          if (!settled) fail(err)
          else this.teardown(err.message)
        })
      }

      ws.onerror = () => fail(new Error('中继 E2EE WebSocket 连接失败'))
      ws.onclose = ev => {
        const msg = ev.reason || `中继 E2EE 连接断开 (${ev.code ?? 1006})`
        if (!settled) fail(new Error(msg))
        else this.teardown(msg, ev.code)
      }
    })
  }

  private sendEncrypted(inner: Record<string, unknown>): Promise<void> {
    const payload = enc.encode(JSON.stringify(inner)), subtle = getSubtle()
    const next = this.sendChain.then(async () => {
      if (!this.ready || !this.c2sKey || !this.ws || this.ws.readyState !== 1) throw new Error('E2EE 隧道未就绪')
      const seq = this.sendSeq++
      const cipher = new Uint8Array(await subtle.encrypt(
        { name: 'AES-GCM', iv: toAb(makeAeadIv(C2S_PREFIX, seq)), additionalData: toAb(enc.encode(`${RELAY_E2E_PROTOCOL}|${seq}`)) },
        this.c2sKey, toAb(payload),
      ))
      this.ws.send(JSON.stringify({ t: 'd', s: seq, p: b64uEncode(cipher) }))
    })
    this.sendChain = next.catch(() => undefined)
    return next
  }

  private handleInner(msg: Record<string, unknown>): void {
    const k = msg['k'], id = String(msg['id'] ?? '')
    if (k === 'res') {
      const p = this.pendingHttp.get(id)
      if (!p) return
      clearTimeout(p.timer); this.pendingHttp.delete(id)
      const status = Number(msg['status'] ?? 502), headers = toResponseHeaders((msg['headers'] as Record<string, string | string[]>) ?? {})
      const body = msg['bodyB64'] ? b64uDecode(String(msg['bodyB64'])) : new Uint8Array(0)
      p.resolve(status === 204 || status === 205 || status === 304 ? new Response(null, { status, headers }) : new Response(toAb(body), { status, headers }))
    } else if (k === 'res_head') {
      const p = this.pendingHttp.get(id)
      if (p) { p.status = Number(msg['status'] ?? 502); p.headers = toResponseHeaders((msg['headers'] as Record<string, string | string[]>) ?? {}); p.chunks = [] }
    } else if (k === 'res_chunk') {
      this.pendingHttp.get(id)?.chunks?.push(b64uDecode(String(msg['chunkB64'] ?? '')))
    } else if (k === 'res_end') {
      const p = this.pendingHttp.get(id)
      if (!p) return
      clearTimeout(p.timer); this.pendingHttp.delete(id)
      const total = (p.chunks ?? []).reduce((s, c) => s + c.length, 0), full = new Uint8Array(total)
      let off = 0
      for (const c of p.chunks ?? []) { full.set(c, off); off += c.length }
      const status = p.status ?? 502, headers = p.headers ?? new Headers()
      p.resolve(status === 204 || status === 205 || status === 304 ? new Response(null, { status, headers }) : new Response(toAb(full), { status, headers }))
    } else if (k === 'ev_ready') {
      this.eventSubs.get(String(msg['subId'] ?? ''))?.onOpen?.()
    } else if (k === 'ev_frame') {
      this.eventSubs.get(String(msg['subId'] ?? ''))?.onMessage(String(msg['data'] ?? ''))
    } else if (k === 'ev_close') {
      const subId = String(msg['subId'] ?? ''), sub = this.eventSubs.get(subId)
      if (sub) { this.eventSubs.delete(subId); sub.onClose(Number(msg['code'] ?? 1006), String(msg['reason'] ?? '')) }
    }
  }

  async fetch(path: string, init?: RequestInit): Promise<Response> {
    await this.ensureConnected()
    const id = `r${++this.seqGen}`, method = (init?.method ?? 'GET').toUpperCase()
    const headers = normalizeInitHeaders(init), body = await bodyToBytes(init?.body)
    return new Promise<Response>((resolve, reject) => {
      const onAbort = () => { clearTimeout(timer); this.pendingHttp.delete(id); reject(new DOMException('Aborted', 'AbortError')) }
      const timer = setTimeout(() => { init?.signal?.removeEventListener('abort', onAbort); this.pendingHttp.delete(id); reject(new Error('E2EE 请求超时')) }, REQ_TIMEOUT_MS)
      if (init?.signal?.aborted) { clearTimeout(timer); reject(new DOMException('Aborted', 'AbortError')); return }
      init?.signal?.addEventListener('abort', onAbort, { once: true })
      this.pendingHttp.set(id, {
        timer,
        resolve: r => { init?.signal?.removeEventListener('abort', onAbort); resolve(r) },
        reject: e => { init?.signal?.removeEventListener('abort', onAbort); reject(e) },
      })
      const sendReq = async () => {
        if (body.length <= CHUNK_BYTES) {
          await this.sendEncrypted({ k: 'req', id, method, path, headers, ...(body.length ? { bodyB64: b64uEncode(body) } : {}) })
        } else {
          await this.sendEncrypted({ k: 'req_head', id, method, path, headers })
          for (let off = 0; off < body.length; off += CHUNK_BYTES) {
            await this.sendEncrypted({ k: 'req_chunk', id, chunkB64: b64uEncode(body.subarray(off, off + CHUNK_BYTES)) })
          }
          await this.sendEncrypted({ k: 'req_end', id })
        }
      }
      void sendReq().catch(err => {
        const p = this.pendingHttp.get(id)
        if (p) { clearTimeout(p.timer); this.pendingHttp.delete(id); p.reject(err instanceof Error ? err : new Error(String(err))) }
      })
    })
  }

  subscribeEvents(sinceSeq: number, token: string | undefined, handlers: {
    readonly onOpen: () => void; readonly onMessage: (data: string) => void; readonly onClose: (code: number, reason: string) => void
  }): () => void {
    const subId = `s${++this.seqGen}`
    let closed = false
    this.eventSubs.set(subId, { onOpen: handlers.onOpen, onMessage: handlers.onMessage, onClose: handlers.onClose })
    void this.ensureConnected().then(async () => {
      if (closed) return
      await this.sendEncrypted({ k: 'ev_open', subId, sinceSeq, ...(token ? { token } : {}) })
    }).catch(err => {
      if (closed) return
      this.eventSubs.delete(subId)
      handlers.onClose(1006, err instanceof Error ? err.message : 'E2EE connect failed')
    })
    return () => {
      closed = true
      if (this.eventSubs.delete(subId) && this.ready) void this.sendEncrypted({ k: 'ev_close', subId }).catch(() => undefined)
    }
  }

  private teardown(reason: string, code = 1006): void {
    this.closed = true; this.ready = false; this.connectPromise = undefined
    const w = this.ws; this.ws = undefined
    try { w?.close(1000, reason) } catch { /* ignore */ }
    for (const [id, p] of this.pendingHttp) { clearTimeout(p.timer); this.pendingHttp.delete(id); p.reject(new Error(reason)) }
    for (const [sid, sub] of this.eventSubs) { this.eventSubs.delete(sid); sub.onClose(code, reason) }
    onTunnelClosed?.(this)
  }
}

const tunnelPool = new Map<string, RelayE2eTunnel>()
let onTunnelClosed: ((t: RelayE2eTunnel) => void) | undefined = t => {
  for (const [k, v] of tunnelPool) if (v === t) tunnelPool.delete(k)
}

export function getRelayE2eTunnel(baseUrl: string, nodeId: string, e2eKey: string): RelayE2eTunnel {
  const key = `${baseUrl}::${nodeId}::${e2eKey}`
  let t = tunnelPool.get(key)
  if (!t || !t.isAlive()) { t = new RelayE2eTunnel(baseUrl, nodeId, e2eKey); tunnelPool.set(key, t) }
  return t
}

export function closeAllRelayE2eTunnels(): void {
  for (const t of [...tunnelPool.values()]) t.close('reset')
  tunnelPool.clear()
}

export async function executeE2eFetch(opts: {
  readonly baseUrl: string; readonly nodeId: string; readonly e2eKey: string; readonly path: string; readonly init?: RequestInit
}): Promise<Response> {
  const t = getRelayE2eTunnel(opts.baseUrl, opts.nodeId, opts.e2eKey), wasReady = t.isReady()
  try {
    return await t.fetch(opts.path, opts.init)
  } catch (err) {
    if (!wasReady || opts.init?.signal?.aborted || (err instanceof Error && (err.name === 'AbortError' || /E2E_AUTH_FAILED/.test(err.message)))) throw err
    t.close('retry')
    return getRelayE2eTunnel(opts.baseUrl, opts.nodeId, opts.e2eKey).fetch(opts.path, opts.init)
  }
}

export function openE2eEventStream(opts: {
  readonly baseUrl: string; readonly nodeId: string; readonly e2eKey: string
  readonly sinceSeq: number; readonly token?: string
  readonly onOpen: () => void; readonly onMessage: (data: string) => void; readonly onClose: (code: number, reason: string) => void
}): () => void {
  return getRelayE2eTunnel(opts.baseUrl, opts.nodeId, opts.e2eKey).subscribeEvents(opts.sinceSeq, opts.token, opts)
}
