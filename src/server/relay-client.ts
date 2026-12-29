/** 多设备中继出站客户端（RelayNodeClient）：从内网宿主主动连出至 Relay Hub，支持零知识 E2EE 密文隧道与零公网端口暴露。 */
import { randomBytes } from 'node:crypto'
import { request as httpRequest } from 'node:http'
import type { ConnectorVault } from '../runtime/connectors/vault.ts'
import type { StateStore } from '../storage/state-store.ts'
import { isA2aPublicPath, isInboundWebhookPath, type MobileNodeIdentityView } from './mobile-net.ts'
import { RelayE2eResponder } from './relay-e2e.ts'
import { connectWebSocketClient, type WsConnection } from './ws-codec.ts'

export interface MobileRelayStatusView {
  readonly enabled: boolean; readonly state: 'disconnected' | 'connecting' | 'connected' | 'error'
  readonly relayUrl?: string; readonly publicOrigin?: string; readonly hasRelayKey: boolean
  readonly e2eEnabled?: boolean; readonly e2eOnly?: boolean
  readonly connectedAt?: string; readonly error?: string
}
export interface RelayConfigureInput {
  readonly enabled: boolean; readonly relayUrl?: string; readonly relayKey?: string; readonly clearRelayKey?: boolean
  readonly e2eOnly?: boolean; readonly rotateE2eKey?: boolean
}

const KV_MOBILE_RELAY = 'v4-mobile-relay'
const VAULT_RELAY_KEY = 'mobile:relay-key'
const VAULT_RELAY_E2E_KEY = 'mobile:relay-e2e-key'
const CONNECT_WAIT_MS = 8_000

function normalizeRelayUrl(raw: string): { publicOrigin: string; wsConnectUrl: string } {
  let u: URL
  try { u = new URL(raw.trim()) } catch { throw Object.assign(new Error('中继地址格式非法'), { statusCode: 400 }) }
  if (!['http:', 'https:', 'ws:', 'wss:'].includes(u.protocol)) throw Object.assign(new Error('中继地址需使用 http/https/ws/wss 协议'), { statusCode: 400 })
  const httpProto = u.protocol === 'wss:' || u.protocol === 'https:' ? 'https:' : 'http:'
  const wsProto = httpProto === 'https:' ? 'wss:' : 'ws:'
  const basePath = u.pathname.replace(/\/+$/, '')
  return { publicOrigin: `${httpProto}//${u.host}${basePath}`, wsConnectUrl: `${wsProto}//${u.host}${basePath}/relay/connect` }
}

export class RelayNodeClient {
  private readonly store: StateStore
  private readonly vault: ConnectorVault
  private readonly getNode: () => MobileNodeIdentityView
  private readonly getLocalPort: () => number
  private enabled = false
  private e2eOnly = false
  private state: 'disconnected' | 'connecting' | 'connected' | 'error' = 'disconnected'
  private relayUrl?: string
  private connectedAt?: string
  private error?: string
  private hubWs?: WsConnection
  private reconnectTimer?: ReturnType<typeof setTimeout>
  private backoffMs = 1000
  private closed = false
  private connectGen = 0
  private connectedNodeName?: string
  private readonly localStreams = new Map<string, WsConnection>()
  private readonly e2eSessions = new Map<string, RelayE2eResponder>()
  private readonly waiters = new Set<() => void>()
  private mailboxHooks?: { onConnected?: () => void; onEvent?: (seq: number) => void; onSyncRes?: (msg: Record<string, unknown>) => void }

  constructor(opts: {
    readonly store: StateStore; readonly vault: ConnectorVault
    readonly getNode: () => MobileNodeIdentityView; readonly getLocalPort: () => number
  }) {
    this.store = opts.store; this.vault = opts.vault; this.getNode = opts.getNode; this.getLocalPort = opts.getLocalPort
    const saved = this.store.getRaw<{ enabled?: boolean; relayUrl?: string; e2eOnly?: boolean }>(KV_MOBILE_RELAY)
    if (saved?.relayUrl) this.relayUrl = saved.relayUrl
    if (saved?.e2eOnly) this.e2eOnly = true
    if (saved?.enabled && this.relayUrl) this.enabled = true
  }

  ensureE2eKey(): string {
    const existing = this.vault.get(VAULT_RELAY_E2E_KEY)?.trim()
    if (existing) return existing
    const created = randomBytes(32).toString('base64url')
    this.vault.set(VAULT_RELAY_E2E_KEY, created)
    return created
  }

  rotateE2eKey(): string {
    const created = randomBytes(32).toString('base64url')
    this.vault.set(VAULT_RELAY_E2E_KEY, created)
    for (const [sid, sess] of this.e2eSessions) { this.e2eSessions.delete(sid); sess.dispose() }
    return created
  }

  setMailboxHooks(hooks: { onConnected?: () => void; onEvent?: (seq: number) => void; onSyncRes?: (msg: Record<string, unknown>) => void }): void { this.mailboxHooks = hooks }
  sendMailboxFrame(frame: Record<string, unknown>): boolean {
    if (this.state !== 'connected' || !this.hubWs?.isOpen()) return false
    try { this.hubWs.sendText(JSON.stringify(frame)); return true } catch { return false }
  }
  getStatus(): MobileRelayStatusView {
    return {
      enabled: this.enabled, state: this.state, hasRelayKey: this.vault.has(VAULT_RELAY_KEY),
      e2eEnabled: true, e2eOnly: this.e2eOnly,
      ...(this.relayUrl ? { relayUrl: this.relayUrl, publicOrigin: this.relayUrl } : {}),
      ...(this.connectedAt ? { connectedAt: this.connectedAt } : {}),
      ...(this.error ? { error: this.error } : {}),
    }
  }

  private persist(): void {
    this.store.setRaw(KV_MOBILE_RELAY, { enabled: this.enabled, ...(this.e2eOnly ? { e2eOnly: true } : {}), ...(this.relayUrl ? { relayUrl: this.relayUrl } : {}) })
  }
  private notifyWaiters(): void { for (const w of this.waiters) w() }

  private dropHubConnection(): void {
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = undefined }
    this.connectedNodeName = undefined
    for (const [sid, ws] of this.localStreams) { this.localStreams.delete(sid); ws.close(1001, 'relay reset') }
    for (const [sid, sess] of this.e2eSessions) { this.e2eSessions.delete(sid); sess.dispose() }
    const ws = this.hubWs; this.hubWs = undefined; ws?.close(1000, 'client stop')
  }

  async configure(input: RelayConfigureInput): Promise<MobileRelayStatusView> {
    const prevUrl = this.relayUrl
    if (input.clearRelayKey) this.vault.delete(VAULT_RELAY_KEY)
    if (input.relayKey?.trim()) this.vault.set(VAULT_RELAY_KEY, input.relayKey.trim())
    if (input.relayUrl?.trim()) this.relayUrl = normalizeRelayUrl(input.relayUrl).publicOrigin
    if (input.rotateE2eKey) this.rotateE2eKey()
    if (typeof input.e2eOnly === 'boolean') this.e2eOnly = input.e2eOnly
    this.enabled = input.enabled
    if (!input.enabled) {
      this.connectGen += 1; this.state = 'disconnected'; this.connectedAt = undefined; this.error = undefined
      this.persist(); this.dropHubConnection(); this.notifyWaiters(); return this.getStatus()
    }
    this.ensureE2eKey()
    if (!this.relayUrl) throw Object.assign(new Error('请填写 Relay Hub 地址'), { statusCode: 400 })
    const needReconnect = prevUrl !== this.relayUrl
      || Boolean(input.clearRelayKey || input.relayKey?.trim() || input.rotateE2eKey)
      || this.state !== 'connected' || !this.hubWs?.isOpen()
      || this.connectedNodeName !== this.getNode().nodeName
    this.persist()
    if (!needReconnect) {
      if (this.e2eOnly) {
        for (const [sid, ws] of this.localStreams) { this.localStreams.delete(sid); ws.close(1008, 'E2EE required') }
      }
      return this.getStatus()
    }
    this.backoffMs = 1000; this.dropHubConnection()
    void this.connectLoop(++this.connectGen)

    await new Promise<void>(resolveWait => {
      if (this.state === 'connected' || this.state === 'error') { resolveWait(); return }
      const done = () => { clearTimeout(timer); this.waiters.delete(onState); resolveWait() }
      const onState = () => { if (this.state === 'connected' || this.state === 'error') done() }
      const timer = setTimeout(done, CONNECT_WAIT_MS); timer.unref(); this.waiters.add(onState)
    })
    return this.getStatus()
  }

  resumeIfConfigured(): void {
    if (this.enabled && this.relayUrl && !this.closed) void this.connectLoop(++this.connectGen)
  }

  private async connectLoop(gen: number): Promise<void> {
    if (this.closed || !this.enabled || gen !== this.connectGen || !this.relayUrl) return
    const { wsConnectUrl } = normalizeRelayUrl(this.relayUrl), node = this.getNode(), relayKey = this.vault.get(VAULT_RELAY_KEY)
    this.state = 'connecting'; this.error = undefined
    try {
      const ws = await connectWebSocketClient(wsConnectUrl, {
        timeoutMs: CONNECT_WAIT_MS,
        headers: {
          'x-dsh-node-id': node.nodeId, 'x-dsh-node-name': encodeURIComponent(node.nodeName),
          'x-dsh-node-platform': node.platform, ...(relayKey ? { 'x-dsh-relay-key': relayKey } : {}),
        },
      })
      if (this.closed || !this.enabled || gen !== this.connectGen) { ws.close(1000, 'superseded'); return }
      this.hubWs = ws; this.state = 'connected'; this.error = undefined; this.backoffMs = 1000
      this.connectedNodeName = node.nodeName
      this.connectedAt = new Date().toISOString(); this.notifyWaiters()
      this.mailboxHooks?.onConnected?.()

      ws.on('message', (raw: string) => { void this.handleHubMessage(ws, raw) })
      ws.on('close', () => {
        if (this.hubWs === ws) this.hubWs = undefined
        for (const [sid, lws] of this.localStreams) { this.localStreams.delete(sid); lws.close(1001, 'hub disconnected') }
        for (const [sid, sess] of this.e2eSessions) { this.e2eSessions.delete(sid); sess.dispose() }
        if (!this.closed && this.enabled && gen === this.connectGen) { this.state = 'connecting'; this.scheduleReconnect(gen) }
      })
      ws.on('error', err => { this.error = err.message })
    } catch (err) {
      if (gen !== this.connectGen || this.closed || !this.enabled) return
      this.state = 'error'; this.error = err instanceof Error ? err.message : String(err)
      this.notifyWaiters(); this.scheduleReconnect(gen)
    }
  }

  private scheduleReconnect(gen: number): void {
    if (this.reconnectTimer || this.closed || !this.enabled || gen !== this.connectGen) return
    const wait = this.backoffMs; this.backoffMs = Math.min(10_000, this.backoffMs * 2)
    this.reconnectTimer = setTimeout(() => { this.reconnectTimer = undefined; void this.connectLoop(gen) }, wait)
    this.reconnectTimer.unref()
  }

  private async handleHubMessage(hubWs: WsConnection, raw: string): Promise<void> {
    let msg: Record<string, unknown>
    try { msg = JSON.parse(raw) as Record<string, unknown> } catch { return }
    const kind = msg['kind'], sid = String(msg['streamId'] ?? '')
    if (kind === 'http_req') await this.forwardHttp(hubWs, msg)
    else if (kind === 'ws_open') await this.forwardWsOpen(hubWs, msg)
    else if (kind === 'ws_frame') {
      const e2e = this.e2eSessions.get(sid)
      if (e2e) e2e.onRawFrame(String(msg['data'] ?? ''))
      else this.localStreams.get(sid)?.sendText(String(msg['data'] ?? ''))
    } else if (kind === 'ws_close') {
      const e2e = this.e2eSessions.get(sid)
      if (e2e) { this.e2eSessions.delete(sid); e2e.dispose() }
      const lws = this.localStreams.get(sid)
      if (lws) { this.localStreams.delete(sid); lws.close(Number(msg['code'] ?? 1000), String(msg['reason'] ?? '')) }
    } else if (kind === 'mailbox_event') {
      this.mailboxHooks?.onEvent?.(Number(msg['latestSeq'] ?? 0))
    } else if (kind === 'mailbox_sync_res') {
      this.mailboxHooks?.onSyncRes?.(msg)
    }
  }

  private sendRelayErr(hubWs: WsConnection, reqId: string, msg: string): void {
    try {
      hubWs.sendText(JSON.stringify({
        kind: 'http_res', reqId, status: 502, headers: { 'content-type': 'application/json' },
        bodyBase64: Buffer.from(JSON.stringify({ error: msg })).toString('base64'),
      }))
    } catch { /* ignore */ }
  }

  private async forwardHttp(hubWs: WsConnection, msg: Record<string, unknown>): Promise<void> {
    const reqId = String(msg['reqId'] ?? ''), rawPath = String(msg['path'] ?? '/'), pathname = rawPath.split('?')[0] ?? '/'
    if (this.e2eOnly && !isA2aPublicPath(pathname) && !isInboundWebhookPath(pathname)) {
      try {
        hubWs.sendText(JSON.stringify({
          kind: 'http_res', reqId, status: 426, headers: { 'content-type': 'application/json' },
          bodyBase64: Buffer.from(JSON.stringify({ error: '此节点已开启强制零知识端到端加密，请重新扫码配对访问', e2eRequired: true })).toString('base64'),
        }))
      } catch { /* ignore */ }
      return
    }
    const localPort = this.getLocalPort()
    const headers: Record<string, string> = { ...((msg['headers'] as Record<string, string>) ?? {}), host: `127.0.0.1:${localPort}`, 'x-dsh-relay-hop': '1' }
    const bodyBuf = msg['bodyBase64'] ? Buffer.from(String(msg['bodyBase64']), 'base64') : Buffer.alloc(0)
    if (bodyBuf.length > 0) headers['content-length'] = String(bodyBuf.length)

    await new Promise<void>(done => {
      const req = httpRequest({ host: '127.0.0.1', port: localPort, method: String(msg['method'] ?? 'GET'), path: rawPath, headers }, res => {
        const chunks: Buffer[] = []
        res.on('data', c => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)))
        res.on('end', () => {
          const outHeaders: Record<string, string | string[]> = {}
          for (const [k, v] of Object.entries(res.headers)) if (v !== undefined) outHeaders[k] = v
          try {
            hubWs.sendText(JSON.stringify({ kind: 'http_res', reqId, status: res.statusCode ?? 502, headers: outHeaders, bodyBase64: Buffer.concat(chunks).toString('base64') }))
          } catch { this.sendRelayErr(hubWs, reqId, 'Response exceeds relay frame limit') }
          done()
        })
      })
      req.on('error', err => { this.sendRelayErr(hubWs, reqId, err.message); done() })
      if (bodyBuf.length > 0) req.write(bodyBuf)
      req.end()
    })
  }

  private async forwardWsOpen(hubWs: WsConnection, msg: Record<string, unknown>): Promise<void> {
    const streamId = String(msg['streamId'] ?? ''), rawPath = String(msg['path'] ?? '/api/events/ws')
    if (rawPath === '/api/e2e/ws' || rawPath.startsWith('/api/e2e/ws?')) {
      const sess = new RelayE2eResponder({
        nodeId: this.getNode().nodeId, e2eKey: this.ensureE2eKey(), getLocalPort: this.getLocalPort,
        sendRaw: data => { try { if (hubWs.isOpen()) hubWs.sendText(JSON.stringify({ kind: 'ws_frame', streamId, data })) } catch { sess.dispose() } },
        closeStream: (code, reason) => {
          this.e2eSessions.delete(streamId)
          try { if (hubWs.isOpen()) hubWs.sendText(JSON.stringify({ kind: 'ws_close', streamId, code, reason })) } catch { /* ignore */ }
        },
      })
      this.e2eSessions.set(streamId, sess)
      try { hubWs.sendText(JSON.stringify({ kind: 'ws_opened', streamId })) } catch { this.e2eSessions.delete(streamId); sess.dispose() }
      return
    }
    if (this.e2eOnly) {
      try { hubWs.sendText(JSON.stringify({ kind: 'ws_reject', streamId, status: 426, reason: 'E2EE required' })) } catch { /* ignore */ }
      return
    }
    const localPort = this.getLocalPort()
    try {
      const lws = await connectWebSocketClient(`ws://127.0.0.1:${localPort}${rawPath}`, {
        headers: { ...((msg['headers'] as Record<string, string>) ?? {}), host: `127.0.0.1:${localPort}`, 'x-dsh-relay-hop': '1' },
      })
      this.localStreams.set(streamId, lws)
      hubWs.sendText(JSON.stringify({ kind: 'ws_opened', streamId }))
      lws.on('message', (data: string) => {
        if (!hubWs.isOpen()) return
        try { hubWs.sendText(JSON.stringify({ kind: 'ws_frame', streamId, data })) }
        catch { this.localStreams.delete(streamId); lws.close(1009, 'Frame too large') }
      })
      lws.on('close', (code: number, reason: string) => {
        if (this.localStreams.delete(streamId) && hubWs.isOpen()) {
          try { hubWs.sendText(JSON.stringify({ kind: 'ws_close', streamId, code, reason })) } catch { /* ignore */ }
        }
      })
    } catch (err) {
      const status = typeof (err as { statusCode?: unknown })?.statusCode === 'number' ? (err as { statusCode: number }).statusCode : 502
      try { hubWs.sendText(JSON.stringify({ kind: 'ws_reject', streamId, status, reason: err instanceof Error ? err.message : 'rejected' })) } catch { /* ignore */ }
    }
  }

  async close(): Promise<void> { this.closed = true; this.enabled = false; this.connectGen += 1; this.dropHubConnection(); this.notifyWaiters() }
}
