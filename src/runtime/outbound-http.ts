/** 共享出站 HTTP/HTTPS 客户端：DNS 固定解析、防重绑定校验与连接前后 Socket 远端 IP 门禁。 */
import { lookup as dnsLookupCallback } from 'node:dns'
import { Agent as HttpAgent, request as httpRequest, type ClientRequestArgs, type IncomingMessage, type RequestOptions } from 'node:http'
import { Agent as HttpsAgent, request as httpsRequest, type RequestOptions as HttpsRequestOptions } from 'node:https'
import { connect as netConnect, isIP, type Socket } from 'node:net'
import { Readable, type Duplex } from 'node:stream'
import { connect as tlsConnect } from 'node:tls'

export interface LookupEntry { readonly address: string; readonly family?: number }
export type LookupFn = (hostname: string) => Promise<readonly LookupEntry[]>
export type IpGuard = (ip: string) => boolean | void

export interface OutboundHttpOptions {
  readonly method?: string
  readonly headers?: Record<string, string>
  readonly body?: string | Buffer
  readonly signal?: AbortSignal
  readonly addrs?: readonly LookupEntry[]
  readonly lookup?: RequestOptions['lookup']
  readonly validateIp?: IpGuard
  readonly ca?: string
  readonly cert?: string
  readonly key?: string
  readonly rejectUnauthorized?: boolean
  readonly servername?: string
}

function checkIp(ip: string, validateIp?: IpGuard): Error | undefined {
  if (!validateIp) return undefined
  try {
    return validateIp(ip) === false ? new Error(`Blocked IP address: ${ip}`) : undefined
  } catch (err) {
    return err instanceof Error ? err : new Error(String(err))
  }
}

function toAbortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new DOMException('The operation was aborted', 'AbortError')
}

export function createPinnedLookup(addrs: readonly LookupEntry[]) {
  const list = addrs.map(a => ({ address: a.address, family: (a.family === 6 || isIP(a.address) === 6 ? 6 : 4) as 4 | 6 }))
  return (_host: string, opts: { all?: boolean }, cb: (err: NodeJS.ErrnoException | null, addr: never, family?: number) => void): void => {
    const first = list[0]
    if (!first) {
      cb(Object.assign(new Error('DNS returned no addresses'), { code: 'ENOTFOUND' }) as NodeJS.ErrnoException, undefined as never)
      return
    }
    if (opts?.all) { cb(null, list as never); return }
    cb(null, first.address as never, first.family)
  }
}

function wrapLookup(baseLookup: RequestOptions['lookup'] | undefined, validateIp?: IpGuard): NonNullable<RequestOptions['lookup']> {
  const raw = (baseLookup ?? dnsLookupCallback) as (
    host: string,
    opts: unknown,
    cb: (err: NodeJS.ErrnoException | null, addr: unknown, family?: number) => void,
  ) => void
  if (!validateIp) return raw as NonNullable<RequestOptions['lookup']>
  return ((host: string, opts: unknown, cbArg?: unknown) => {
    const cb = (typeof opts === 'function' ? opts : cbArg) as (err: NodeJS.ErrnoException | null, addr: unknown, family?: number) => void
    const lOpts = typeof opts === 'function' ? {} : opts
    raw(host, lOpts, (err, addr, family) => {
      if (err) { cb(err, addr, family); return }
      if (Array.isArray(addr)) {
        if (!addr.length) { cb(new Error(`DNS returned no addresses for ${host}`) as NodeJS.ErrnoException, undefined); return }
        for (const entry of addr as readonly LookupEntry[]) {
          const bad = checkIp(entry.address, validateIp)
          if (bad) { cb(bad as NodeJS.ErrnoException, undefined); return }
        }
        cb(null, addr, family)
        return
      }
      const ip = typeof addr === 'string' ? addr : ''
      const bad = ip ? checkIp(ip, validateIp) : new Error(`DNS returned no addresses for ${host}`)
      if (bad) { cb(bad as NodeJS.ErrnoException, undefined); return }
      cb(null, addr, family)
    })
  }) as NonNullable<RequestOptions['lookup']>
}

export function attachSocketIpGuard(socket: Socket, validateIp: IpGuard, onFail: (err: Error) => void): void {
  if (socket.remoteAddress) {
    const bad = checkIp(socket.remoteAddress, validateIp)
    if (bad) { onFail(bad); return }
  }
  socket.on('lookup', (err: Error | null, address?: string) => {
    if (!err && address) {
      const bad = checkIp(address, validateIp)
      if (bad) onFail(bad)
    }
  })
  socket.on('connectionAttempt', (address: string) => {
    const bad = checkIp(address, validateIp)
    if (bad) onFail(bad)
  })
  socket.on('connect', () => {
    const ip = socket.remoteAddress
    const bad = ip ? checkIp(ip, validateIp) : new Error('Connected socket missing remoteAddress')
    if (bad) onFail(bad)
  })
}

function connectValidatedTcp(
  connOpts: { host?: string; hostname?: string; port?: number | string; lookup?: RequestOptions['lookup'] },
  validateIp: IpGuard | undefined,
  signal: AbortSignal | undefined,
  onReady: (tcp: Socket) => void,
  cb: (err: Error | null, stream: Duplex) => void,
): void {
  if (signal?.aborted) { cb(toAbortError(signal), undefined as never); return }
  const host = String(connOpts.host || connOpts.hostname || '').replace(/^\[|\]$/g, '')
  const tcp = netConnect({ host, port: Number(connOpts.port), ...(connOpts.lookup ? { lookup: connOpts.lookup as never } : {}) })
  let done = false
  const noop = () => undefined
  const onAbort = () => fail(toAbortError(signal!))
  const cleanup = () => {
    tcp.off('error', fail)
    signal?.removeEventListener('abort', onAbort)
  }
  const fail = (err: Error) => {
    if (done) return
    done = true
    cleanup()
    tcp.on('error', noop)
    tcp.destroy(err)
    cb(err, undefined as never)
  }
  signal?.addEventListener('abort', onAbort, { once: true })
  tcp.on('error', fail)
  if (validateIp) attachSocketIpGuard(tcp, validateIp, fail)
  tcp.once('connect', () => {
    if (done) return
    if (validateIp) {
      const ip = tcp.remoteAddress
      const bad = ip ? checkIp(ip, validateIp) : new Error('Connected socket missing remoteAddress')
      if (bad) { fail(bad); return }
    }
    done = true
    cleanup()
    onReady(tcp)
  })
}

function createGuardedHttpsAgent(opts: OutboundHttpOptions): HttpsAgent {
  return new (class extends HttpsAgent {
    override createConnection(
      connOpts: HttpsRequestOptions,
      cb?: (err: Error | null, stream: Duplex) => void,
    ): Duplex | null | undefined {
      if (!cb) return undefined
      connectValidatedTcp(connOpts as never, opts.validateIp, opts.signal, tcp => {
        const rawSni = typeof connOpts.servername === 'string' ? connOpts.servername : opts.servername
        const sni = rawSni && isIP(rawSni) === 0 ? rawSni : undefined
        const tlsSock = tlsConnect({
          socket: tcp,
          ...(sni ? { servername: sni } : {}),
          ...(opts.ca ? { ca: opts.ca } : {}),
          ...(opts.cert ? { cert: opts.cert } : {}),
          ...(opts.key ? { key: opts.key } : {}),
          rejectUnauthorized: opts.rejectUnauthorized ?? true,
        })
        cb(null, tlsSock)
      }, cb)
      return undefined
    }
  })({ keepAlive: false })
}

function createGuardedHttpAgent(opts: OutboundHttpOptions): HttpAgent {
  return new (class extends HttpAgent {
    override createConnection(
      connOpts: ClientRequestArgs,
      cb?: (err: Error | null, stream: Duplex) => void,
    ): Duplex | null | undefined {
      if (!cb) return undefined
      connectValidatedTcp(connOpts as never, opts.validateIp, opts.signal, tcp => cb(null, tcp), cb)
      return undefined
    }
  })({ keepAlive: false })
}

export function outboundHttpRequest(url: URL, opts: OutboundHttpOptions = {}): Promise<Response> {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return Promise.reject(new Error(`Blocked protocol: ${url.protocol}`))
  if (opts.signal?.aborted) return Promise.reject(toAbortError(opts.signal))
  const isHttps = url.protocol === 'https:'
  const host = url.hostname.replace(/^\[|\]$/g, '')
  if (opts.validateIp) {
    if (isIP(host) !== 0) {
      const bad = checkIp(host, opts.validateIp)
      if (bad) return Promise.reject(bad)
    }
    if (opts.addrs) {
      if (!opts.addrs.length) return Promise.reject(new Error(`DNS returned no addresses for ${host}`))
      for (const a of opts.addrs) {
        const bad = checkIp(a.address, opts.validateIp)
        if (bad) return Promise.reject(bad)
      }
    }
  }
  const headers: Record<string, string> = { ...(opts.headers ?? {}) }
  if (opts.body !== undefined && !Object.keys(headers).some(k => k.toLowerCase() === 'content-length')) {
    headers['Content-Length'] = String(Buffer.isBuffer(opts.body) ? opts.body.length : Buffer.byteLength(opts.body, 'utf8'))
  }
  const baseLookup = opts.lookup ?? (opts.addrs?.length ? (createPinnedLookup(opts.addrs) as unknown as RequestOptions['lookup']) : undefined)
  const servername = opts.servername ?? (isHttps && isIP(host) === 0 ? host : undefined)
  return new Promise((resolve, reject) => {
    let settled = false
    const rejectOnce = (err: unknown) => {
      if (settled) return
      settled = true
      reject(err)
    }
    const baseReq = {
      protocol: url.protocol,
      hostname: host,
      port: url.port ? Number(url.port) : (isHttps ? 443 : 80),
      path: `${url.pathname}${url.search}`,
      method: opts.method ?? 'GET',
      headers,
      signal: opts.signal,
      lookup: wrapLookup(baseLookup, opts.validateIp),
    }
    const onRes = (res: IncomingMessage) => {
      try {
        const status = res.statusCode ?? 0
        if (status < 200 || status > 599) {
          res.destroy()
          rejectOnce(new Error(`非法上游 HTTP 状态码: ${status}`))
          return
        }
        const resHeaders = new Headers()
        for (const [k, v] of Object.entries(res.headers)) {
          for (const item of (Array.isArray(v) ? v : v !== undefined ? [v] : [])) resHeaders.append(k, item)
        }
        if (status === 204 || status === 205 || status === 304 || (status >= 300 && status < 400 && resHeaders.has('location'))) {
          res.destroy()
          settled = true
          resolve(new Response(null, { status, headers: resHeaders }))
          return
        }
        settled = true
        resolve(new Response(Readable.toWeb(res) as ReadableStream<Uint8Array>, { status, headers: resHeaders }))
      } catch (err) {
        res.destroy()
        rejectOnce(err)
      }
    }
    const req = isHttps
      ? httpsRequest({ ...baseReq, agent: createGuardedHttpsAgent(opts), ...(servername ? { servername } : {}) }, onRes)
      : httpRequest({ ...baseReq, agent: createGuardedHttpAgent(opts) }, onRes)
    if (opts.validateIp) {
      const validateIp = opts.validateIp
      req.on('socket', socket => {
        attachSocketIpGuard(socket, validateIp, err => {
          req.destroy(err)
          rejectOnce(err)
        })
      })
    }
    req.on('error', rejectOnce)
    if (!req.destroyed && opts.body !== undefined) req.write(opts.body)
    if (!req.destroyed) req.end()
  })
}
