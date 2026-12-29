/** 统一单端口本机回环代签网关（127.0.0.1:0）：复用 /m(兼容/r) + /c + /c-prompt 与滑动 gw_* 租约。 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { extractProxyToken } from './connectors/proxy-helpers.ts'
import {
  GatewayLeaseStore, type GatewayLeaseInfo, type GatewayLeaseScope,
} from './loopback-gateway-leases.ts'

export type { GatewayLeaseInfo, GatewayLeaseScope } from './loopback-gateway-leases.ts'
export { DEFAULT_HARD_TTL_MS, DEFAULT_SLIDING_TTL_MS, GATEWAY_TOKEN_PREFIX, GatewayLeaseStore } from './loopback-gateway-leases.ts'

export type GatewaySubHandler = (
  req: IncomingMessage,
  res: ServerResponse,
  lease: GatewayLeaseInfo,
  pathname: string,
  rawSearch: string,
) => Promise<void>

const MODEL_ROUTE_RE = /^\/(?:m|r)\/([a-z0-9-]+)(\/.*)?$/i

function writeJsonError(res: ServerResponse, status: number, payload: unknown): void {
  if (res.headersSent || res.writableEnded) return
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(payload))
}

export class LoopbackGatewayServer {
  readonly leases: GatewayLeaseStore
  private server?: Server
  private boundPort = 0
  private modelHandler?: GatewaySubHandler
  private connectorHandler?: GatewaySubHandler
  private mcpHandler?: GatewaySubHandler

  constructor(opts?: { readonly now?: () => number; readonly slidingTtlMs?: number; readonly hardTtlMs?: number }) {
    this.leases = new GatewayLeaseStore(opts)
  }

  getOrigin(): string | undefined { return this.boundPort > 0 ? `http://127.0.0.1:${this.boundPort}` : undefined }
  isRunning(): boolean { return Boolean(this.server && this.boundPort > 0) }
  setModelHandler(fn?: GatewaySubHandler): void { this.modelHandler = fn }
  setConnectorHandler(fn?: GatewaySubHandler): void { this.connectorHandler = fn }
  setMcpHandler(fn?: GatewaySubHandler): void { this.mcpHandler = fn }

  issueToken(scope: GatewayLeaseScope, opts?: { readonly slidingTtlMs?: number; readonly hardTtlMs?: number }): string {
    return this.leases.issue(scope, opts)
  }

  revokeToken(token: string): boolean { return this.leases.revokeToken(token) }
  revokeByThread(threadId: string): number { return this.leases.revokeByThread(threadId) }

  async start(): Promise<string> {
    if (this.server && this.boundPort > 0) return `http://127.0.0.1:${this.boundPort}`
    const srv = createServer((req, res) => { void this.handleRequest(req, res) })
    await new Promise<void>((resolve, reject) => {
      srv.once('error', reject)
      srv.listen(0, '127.0.0.1', () => { srv.removeListener('error', reject); resolve() })
    })
    srv.unref()
    const addr = srv.address()
    this.boundPort = typeof addr === 'object' && addr ? addr.port : 0
    this.server = srv
    return `http://127.0.0.1:${this.boundPort}`
  }

  async close(): Promise<void> {
    const srv = this.server
    this.server = undefined
    this.boundPort = 0
    this.leases.clear()
    if (srv) {
      srv.closeAllConnections?.()
      await new Promise<void>(resolve => srv.close(() => resolve()))
    }
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const rawUrl = req.url ?? '/'
    const qIdx = rawUrl.indexOf('?')
    const pathname = qIdx >= 0 ? rawUrl.slice(0, qIdx) : rawUrl
    const rawSearch = qIdx >= 0 ? rawUrl.slice(qIdx + 1) : ''
    const tok = extractProxyToken(req.headers)

    if (MODEL_ROUTE_RE.test(pathname)) {
      const lease = this.leases.authenticate(tok, { allowInternal: true })
      if (!lease) { writeJsonError(res, 401, { error: { message: 'Unauthorized proxy token' } }); return }
      if (!this.modelHandler) { writeJsonError(res, 404, { error: { message: 'Model proxy handler not mounted' } }); return }
      await this.modelHandler(req, res, lease, pathname, rawSearch)
      return
    }

    if (pathname === '/c' || pathname === '/c-prompt' || pathname.startsWith('/c/')) {
      const lease = this.leases.authenticate(tok, { allowInternal: false })
      if (!lease) { writeJsonError(res, 401, { error: 'Unauthorized connector proxy token' }); return }
      if (!this.connectorHandler) { writeJsonError(res, 404, { error: 'Connector proxy handler not mounted' }); return }
      await this.connectorHandler(req, res, lease, pathname, rawSearch)
      return
    }

    if (pathname === '/mcp') {
      const lease = this.leases.authenticate(tok, { allowInternal: false })
      if (!lease) { writeJsonError(res, 401, { error: { message: 'Unauthorized MCP bridge token' } }); return }
      if (!this.mcpHandler) { writeJsonError(res, 404, { error: { message: 'MCP bridge handler not mounted' } }); return }
      await this.mcpHandler(req, res, lease, pathname, rawSearch)
      return
    }

    const lease = this.leases.authenticate(tok, { allowInternal: true })
    if (!lease) { writeJsonError(res, 401, { error: { message: 'Unauthorized proxy token' } }); return }
    writeJsonError(res, 404, { error: { message: 'Invalid proxy route' } })
  }
}
