// @vitest-environment jsdom
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { createServer, type AddressInfo } from 'node:net'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ImMonitorService } from '../src/runtime/im-monitor/service.ts'
import { InboundSignalManager } from '../src/runtime/inbound-signals.ts'
import {
  getMacDesktopHostStatus,
  installMacDesktopApp,
  MAC_DESKTOP_APP_NAME,
  MAC_DESKTOP_BUNDLE_ID,
  MAC_FDA_DEEP_LINK,
  openMacFullDiskAccessSettings,
} from '../src/runtime/mac-desktop-host.ts'
import { ensureFdaGuideBinary, writeAtelierAppIcns } from '../src/runtime/mac-fda-guide.ts'
import { SecretaryHost } from '../src/runtime/secretary-host.ts'
import { SecretaryHttpServer } from '../src/server/http-server.ts'
import { createImMonitorRoutes } from '../src/server/im-monitor-routes.ts'

const req = createRequire(join(process.cwd(), 'app', 'package.json'))
const React = req('react') as { createElement: (...args: unknown[]) => unknown; act: (fn: () => void | Promise<void>) => Promise<void> }
const ReactDOMClient = req('react-dom/client') as { createRoot: (el: Element) => { render: (node: unknown) => void; unmount: () => void } }
const loadMod = <T = Record<string, unknown>>(rel: string): Promise<T> =>
  import(/* @vite-ignore */ join(process.cwd(), rel)) as Promise<T>

const dirs: string[] = []
const cleanups: Array<() => Promise<void> | void> = []

function makeTmpDir(prefix = 'v811-zth-'): string {
  const d = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(d)
  return d
}

function sendHttp(opts: {
  readonly port: number; readonly method: string; readonly path: string
  readonly headers?: Record<string, string>; readonly body?: unknown
}): Promise<{ readonly status: number; readonly json: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const raw = opts.body !== undefined ? JSON.stringify(opts.body) : undefined
    const reqHttp = httpRequest({
      hostname: '127.0.0.1', port: opts.port, method: opts.method, path: opts.path,
      headers: {
        ...(raw !== undefined ? { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(raw)) } : {}),
        ...(opts.headers ?? {}),
      },
    }, res => {
      let data = ''
      res.on('data', c => { data += c.toString('utf8') })
      res.on('end', () => {
        let json: Record<string, unknown> = {}
        try { json = JSON.parse(data) as Record<string, unknown> } catch { json = {} }
        resolve({ status: res.statusCode ?? 0, json })
      })
    })
    reqHttp.on('error', reject)
    if (raw !== undefined) reqHttp.write(raw)
    reqHttp.end()
  })
}

async function pickFreePort(): Promise<number> {
  return new Promise((res, rej) => {
    const srv = createServer()
    srv.once('error', rej)
    srv.listen(0, '127.0.0.1', () => {
      const port = (srv.address() as AddressInfo).port
      srv.close(() => res(port))
    })
  })
}

async function mount(el: unknown) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = ReactDOMClient.createRoot(host)
  await React.act(async () => { root.render(el) })
  cleanups.push(async () => { await React.act(async () => { root.unmount() }); host.remove() })
  return host
}

function findBtn(host: Element, label: string): HTMLButtonElement | undefined {
  return [...host.querySelectorAll('button')].find(b => b.textContent?.includes(label)) as HTMLButtonElement | undefined
}

const flush = () => React.act(async () => { await new Promise(r => window.setTimeout(r, 20)) })
const jsonResp = (data: unknown, status = 200) => ({ ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(data), json: async () => data })

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  Element.prototype.scrollIntoView = vi.fn()
})

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
})

describe('v8.11 Zero-Terminal Desktop Host & In-App Restart', () => {
  it('enforces loopback + X-DSH-Human-Reveal on /api/im-monitor/system-action and returns probe+macHost on status', async () => {
    const stateDir = makeTmpDir('v811-rt-')
    const appsDir = makeTmpDir('v811-apps-')
    const host = await SecretaryHost.create({ stateDir })
    const inboundSignals = new InboundSignalManager({ store: host.store, appender: host.appender, bus: host.bus, appendFeed: e => host.appendFeed(e), getVaultSecrets: () => host.vault.allValues() })
    const imMonitor = new ImMonitorService({ stateDir, store: host.store, vault: host.vault, inboundSignals, getVaultSecrets: () => host.vault.allValues() })
    const actions: string[] = []
    let srv!: SecretaryHttpServer
    srv = new SecretaryHttpServer({
      host, listenHost: '127.0.0.1',
      extraRoutes: [createImMonitorRoutes({
        host, imMonitor, stateDir, getPort: () => srv.port(), appsDir,
        systemHandlers: {
          openFda: async () => { actions.push('open_fda') },
          installApp: async () => { actions.push('install_app'); return { supported: true, installed: true, appName: MAC_DESKTOP_APP_NAME, appPath: join(appsDir, MAC_DESKTOP_APP_NAME), bundleId: MAC_DESKTOP_BUNDLE_ID, pid: process.pid } },
          revealApp: async () => { actions.push('reveal_app'); return join(appsDir, MAC_DESKTOP_APP_NAME) },
          restartService: () => { actions.push('restart_service') },
        },
      })],
    })
    const port = await srv.start(0, '127.0.0.1')
    cleanups.push(async () => { await imMonitor.stop(); await srv.close(); await host.close() })

    const stRes = await sendHttp({ port, method: 'GET', path: '/api/im-monitor/status' })
    expect(stRes.status).toBe(200)
    expect(stRes.json.probe).toBeTruthy()
    expect(stRes.json.macHost).toMatchObject({ appName: MAC_DESKTOP_APP_NAME, installed: false, pid: process.pid })

    expect((await sendHttp({ port, method: 'POST', path: '/api/im-monitor/system-action', body: { action: 'open_fda' } })).status).toBe(403)
    expect((await sendHttp({ port, method: 'POST', path: '/api/im-monitor/system-action', headers: { 'x-dsh-human-reveal': '1', 'x-forwarded-for': '203.0.113.8' }, body: { action: 'open_fda' } })).status).toBe(403)
    expect((await sendHttp({ port, method: 'POST', path: '/api/im-monitor/system-action', headers: { 'x-dsh-human-reveal': '1' }, body: { action: 'bogus' } })).status).toBe(400)

    for (const action of ['install_app', 'open_fda', 'reveal_app', 'restart_service']) {
      const r = await sendHttp({ port, method: 'POST', path: '/api/im-monitor/system-action', headers: { 'x-dsh-human-reveal': '1' }, body: { action } })
      expect(r.status).toBe(200)
    }
    expect(actions).toEqual(['install_app', 'open_fda', 'reveal_app', 'restart_service'])
  })

  it.skipIf(process.platform !== 'darwin')('builds a codesigned macOS stay-open 总秘工作台.app bundle in an isolated appsDir', async () => {
    const tempState = makeTmpDir('v811-macstate-')
    const tempApps = makeTmpDir('v811-macapps-')
    const res = await installMacDesktopApp({ stateDir: tempState, port: 49999, appsDir: tempApps, revealAfterInstall: false })
    expect(res).toMatchObject({ supported: true, installed: true, appName: MAC_DESKTOP_APP_NAME, bundleId: MAC_DESKTOP_BUNDLE_ID })
    expect(existsSync(join(res.appPath, 'Contents', 'MacOS', 'applet'))).toBe(true)
    expect(existsSync(join(res.appPath, 'Contents', 'Resources', 'launch-dsh.sh'))).toBe(true)
    expect(existsSync(join(res.appPath, 'Contents', 'Resources', 'applet.icns'))).toBe(true)

    const plist = join(res.appPath, 'Contents', 'Info.plist')
    expect(execFileSync('/usr/libexec/PlistBuddy', ['-c', 'Print :CFBundleIdentifier', plist]).toString('utf8').trim()).toBe(MAC_DESKTOP_BUNDLE_ID)
    expect(execFileSync('/usr/libexec/PlistBuddy', ['-c', 'Print :LSUIElement', plist]).toString('utf8').trim()).toBe('true')
    execFileSync('/usr/bin/codesign', ['-v', res.appPath])
    expect(getMacDesktopHostStatus({ appsDir: tempApps }).installed).toBe(true)

    const icnsExtra = join(tempApps, 'extra.icns')
    expect(await writeAtelierAppIcns(icnsExtra)).toBe(true)
    expect(existsSync(icnsExtra)).toBe(true)

    const cacheDir = makeTmpDir('v811-fdacache-')
    const binPath = await ensureFdaGuideBinary({ cacheDir })
    expect(execFileSync(binPath, ['--self-test'], { encoding: 'utf8' }).trim()).toBe('FDA_GUIDE_READY')

    const openCalls: Array<{ file: string; args: readonly string[] }> = []
    await openMacFullDiskAccessSettings({
      appsDir: tempApps,
      launchGuide: false,
      execFileImpl: ((file: string, args: readonly string[], cb: (e: null) => void) => {
        openCalls.push({ file, args })
        cb(null)
      }) as never,
    })
    expect(openCalls).toEqual([{ file: '/usr/bin/open', args: [MAC_FDA_DEEP_LINK] }])
  }, 30_000)

  it('self-restarts live child daemon on same port with a brand-new PID via restart_service', async () => {
    const tempState = makeTmpDir('v811-restate-')
    const emptyApps = makeTmpDir('v811-emptyapps-')
    const cliPath = join(process.cwd(), 'lib', 'cli.js')
    mkdirSync(tempState, { recursive: true })
    const port = await pickFreePort()

    const child: ChildProcess = spawn(process.execPath, [
      cliPath, 'serve', `--port=${port}`, `--state-dir=${tempState}`, '--no-builtin-deposits',
    ], {
      env: { ...process.env, DSH_HOME: tempState, DSH_MAC_APPS_DIR: emptyApps },
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    const waitStatus = async (pred: (body: Record<string, unknown>) => boolean, timeoutMs = 15_000) => {
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        try {
          const r = await sendHttp({ port, method: 'GET', path: '/api/im-monitor/status' })
          if (r.status === 200 && pred(r.json)) return r.json
        } catch { /* shutting down or starting */ }
        await new Promise(r => setTimeout(r, 200))
      }
      throw new Error('Timed out waiting for daemon status')
    }

    cleanups.push(async () => {
      try { execFileSync(process.execPath, [cliPath, 'stop', `--state-dir=${tempState}`], { stdio: 'ignore' }) } catch { /* ignore */ }
      try { child.kill('SIGKILL') } catch { /* ignore */ }
    })

    const first = await waitStatus(j => typeof (j.macHost as { pid?: number } | undefined)?.pid === 'number')
    const pid1 = (first.macHost as { pid: number }).pid
    expect(pid1).toBe(child.pid)

    const trig = await sendHttp({
      port, method: 'POST', path: '/api/im-monitor/system-action',
      headers: { 'x-dsh-human-reveal': '1' }, body: { action: 'restart_service' },
    })
    expect(trig.status).toBe(200)
    expect(trig.json).toMatchObject({ ok: true, restarting: true })

    const second = await waitStatus(j => {
      const p = (j.macHost as { pid?: number } | undefined)?.pid
      return typeof p === 'number' && p !== pid1
    }, 20_000)
    const pid2 = (second.macHost as { pid: number }).pid
    expect(pid2).not.toBe(pid1)
    cleanups.push(async () => { try { process.kill(pid2, 'SIGKILL') } catch { /* ignore */ } })
  }, 30_000)

  it('ConnectorsTab exposes 群聊监控 in primary nav & ImMonitorFdaGuide sends X-DSH-Human-Reveal on zero-terminal actions', async () => {
    const sysCalls: Array<{ action: string; reveal?: string }> = []
    vi.stubGlobal('fetch', vi.fn(async (rawUrl: string, init?: RequestInit) => {
      const u = String(rawUrl)
      if (u.endsWith('/api/connectors')) return jsonResp({ presets: [], items: [] })
      if (u.endsWith('/api/im-monitor/status')) {
        return jsonResp({
          config: {
            enabled: false, minPushPriority: 'P0', digestIntervalMinutes: 30, aiEnabled: false,
            usernoted: { enabled: true, dbPath: '~/Library/Group Containers/group.com.apple.usernoted/db2/db', platforms: ['wechat'], groupsOnly: false, pollIntervalMs: 2500 },
            onebot: { enabled: false, wsUrl: 'ws://127.0.0.1:3001', groupsOnly: true },
            rules: { whitelistChats: [], blacklistChats: [], vipSenders: [], keywordRules: [], burstWindowSeconds: 180, burstThreshold: 15, burstCooldownSeconds: 600 },
            onebotTokenConfigured: false,
          },
          status: { enabled: false, running: false, sources: [], stats: { messages_total: 0, messages_24h: 0, undigested_signal_messages: 0, signals_total: 0, digests_total: 0, by_platform: {} } },
          probe: { ok: false, dbPath: '/Users/demo/usernoted/db', dbExists: true, needsFda: true, error: '缺少完全磁盘访问权限' },
          macHost: { supported: true, installed: false, appName: MAC_DESKTOP_APP_NAME, appPath: `/Users/demo/Applications/${MAC_DESKTOP_APP_NAME}`, bundleId: MAC_DESKTOP_BUNDLE_ID, pid: 100 },
        })
      }
      if (u.endsWith('/api/im-monitor/system-action')) {
        const hdrs = Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]))
        const body = JSON.parse(String(init?.body ?? '{}')) as { action: string }
        sysCalls.push({ action: body.action, reveal: hdrs['x-dsh-human-reveal'] })
        return jsonResp({ ok: true, macHost: { supported: true, installed: true, appName: MAC_DESKTOP_APP_NAME, appPath: `/Users/demo/Applications/${MAC_DESKTOP_APP_NAME}`, bundleId: MAC_DESKTOP_BUNDLE_ID, pid: 100 } })
      }
      return jsonResp({})
    }))

    const { ConnectorsTab } = await loadMod<{ ConnectorsTab: unknown }>('app/src/components/governance/ConnectorsTab.tsx')
    const host = await mount(React.createElement(ConnectorsTab, { onMessage: vi.fn() }))
    await flush()

    const imTab = findBtn(host, '群聊监控')
    expect(imTab).toBeTruthy()
    await React.act(async () => { imTab!.click() })
    await flush()

    expect(host.querySelector('[data-testid="im-monitor-fda-guide"]')).toBeTruthy()
    await React.act(async () => { findBtn(host, '引导添加权限')!.click() })
    await flush()

    expect(sysCalls).toEqual([
      { action: 'open_fda', reveal: '1' },
    ])

    const { ImMonitorFdaGuide } = await loadMod<{ ImMonitorFdaGuide: unknown }>('app/src/components/governance/ImMonitorFdaGuide.tsx')
    const okHost = await mount(React.createElement(ImMonitorFdaGuide, {
      probe: { ok: true, dbPath: '/Users/demo/usernoted/db', dbExists: true, needsFda: false, totalRecords: 42, matchedImApps: [{ identifier: 'com.tencent.xinwechat', count: 5 }] },
      macHost: { supported: true, installed: true, appName: MAC_DESKTOP_APP_NAME, appPath: `/Users/demo/Applications/${MAC_DESKTOP_APP_NAME}`, bundleId: MAC_DESKTOP_BUNDLE_ID, pid: 100 },
      busy: false, onRefresh: vi.fn(async () => undefined), onMessage: vi.fn(),
    }))
    expect(okHost.querySelector('[data-testid="im-monitor-host-controls"]')).toBeTruthy()
    expect(okHost.textContent).toContain('已授权')
    expect(okHost.textContent).toContain('累计 42 条记录（微信 5 条）')
  })
})
