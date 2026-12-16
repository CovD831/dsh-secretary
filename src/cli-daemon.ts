/** 本地后台常驻守护管理（secretary start / stop / status / logs）：基于 stateDir/daemon.json + server.log，零外部进程管理器依赖。 */
import { spawn } from 'node:child_process'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { createServer, type AddressInfo } from 'node:net'
import { join, resolve } from 'node:path'

function pickFreePort(): Promise<number> {
  return new Promise((res, rej) => {
    const srv = createServer()
    srv.once('error', rej)
    srv.listen(0, '127.0.0.1', () => {
      const port = (srv.address() as AddressInfo).port
      srv.close(() => res(port))
    })
  })
}

export interface DaemonMeta {
  readonly pid: number
  readonly port: number
  readonly url: string
  readonly stateDir: string
  readonly startedAt: string
  readonly logPath: string
}

export interface DaemonStatus {
  readonly running: boolean
  readonly meta?: DaemonMeta
  readonly health?: Record<string, unknown>
}

const metaFile = (stateDir: string) => join(resolve(stateDir), 'daemon.json')
const logFile = (stateDir: string) => join(resolve(stateDir), 'server.log')

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try { process.kill(pid, 0); return true } catch { return false }
}

function readMeta(stateDir: string): DaemonMeta | undefined {
  const f = metaFile(stateDir)
  if (!existsSync(f)) return undefined
  try { return JSON.parse(readFileSync(f, 'utf8')) as DaemonMeta } catch { return undefined }
}

async function probeHealth(url: string): Promise<Record<string, unknown> | undefined> {
  try {
    const res = await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(1500) })
    if (!res.ok) return undefined
    return await res.json() as Record<string, unknown>
  } catch {
    return undefined
  }
}

export function openBrowserUrl(url: string): void {
  const opener = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open'
  const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url]
  spawn(opener, args, { stdio: 'ignore', detached: true }).unref()
}

export async function getDaemonStatus(stateDir: string): Promise<DaemonStatus> {
  const meta = readMeta(stateDir)
  if (!meta) return { running: false }
  const alive = isPidAlive(meta.pid)
  if (!alive) {
    try { unlinkSync(metaFile(stateDir)) } catch { /* ignore */ }
    return { running: false }
  }
  const health = await probeHealth(meta.url)
  return { running: Boolean(health), meta, ...(health ? { health } : {}) }
}

export async function startDaemon(options: {
  readonly cliScript: string
  readonly stateDir: string
  readonly port: number
  readonly modDirs?: readonly string[]
  readonly open?: boolean
  readonly mobile?: boolean
  readonly relay?: string
  readonly relayKey?: string
  readonly nodeName?: string
  readonly tunnel?: string
}): Promise<{ readonly ok: true; readonly alreadyRunning?: boolean; readonly meta: DaemonMeta; readonly health?: Record<string, unknown> }> {
  const stateDir = resolve(options.stateDir)
  mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  const cur = await getDaemonStatus(stateDir)
  if (cur.running && cur.meta) {
    if (options.open) openBrowserUrl(cur.meta.url)
    return { ok: true, alreadyRunning: true, meta: cur.meta, ...(cur.health ? { health: cur.health } : {}) }
  }

  const port = options.port > 0 ? options.port : await pickFreePort()
  const logPath = logFile(stateDir)
  const outFd = openSync(logPath, 'a', 0o600)
  const args = [
    options.cliScript, 'serve',
    `--port=${port}`,
    `--state-dir=${stateDir}`,
    ...(options.mobile ? ['--mobile'] : []),
    ...(options.relay ? [`--relay=${options.relay}`] : []),
    ...(options.relayKey ? [`--relay-key=${options.relayKey}`] : []),
    ...(options.nodeName ? [`--node-name=${options.nodeName}`] : []),
    ...(options.tunnel ? [`--tunnel=${options.tunnel}`] : []),
    ...(options.modDirs ?? []).map(d => `--modules-dir=${d}`),
  ]
  const child = spawn(process.execPath, args, { detached: true, stdio: ['ignore', outFd, outFd] })
  child.unref()
  closeSync(outFd)

  const expectedUrl = `http://127.0.0.1:${port}`
  let health: Record<string, unknown> | undefined
  for (let i = 0; i < 40; i++) {
    if (!child.pid || !isPidAlive(child.pid)) break
    health = await probeHealth(expectedUrl)
    if (health) break
    await new Promise(r => setTimeout(r, 150))
  }
  if (!health || !child.pid) {
    const tail = readDaemonLogs(stateDir, 12)
    throw new Error(`后台服务启动失败（port=${port}）：${tail || '进程异常退出'}`)
  }

  const meta: DaemonMeta = { pid: child.pid, port, url: expectedUrl, stateDir, startedAt: new Date().toISOString(), logPath }
  writeFileSync(metaFile(stateDir), JSON.stringify(meta, null, 2), { encoding: 'utf8', mode: 0o600 })
  if (options.open) openBrowserUrl(expectedUrl)
  return { ok: true, meta, health }
}

export async function stopDaemon(stateDir: string): Promise<{ readonly ok: boolean; readonly stoppedPid?: number; readonly message: string }> {
  const meta = readMeta(stateDir)
  if (!meta) return { ok: true, message: '后台服务未运行' }
  if (!isPidAlive(meta.pid)) {
    try { unlinkSync(metaFile(stateDir)) } catch { /* ignore */ }
    return { ok: true, message: `已清理过期 PID 记录 (${meta.pid})` }
  }
  try { process.kill(meta.pid, 'SIGTERM') } catch { /* ignore */ }
  for (let i = 0; i < 30; i++) {
    if (!isPidAlive(meta.pid)) break
    await new Promise(r => setTimeout(r, 120))
  }
  if (isPidAlive(meta.pid)) {
    try { process.kill(meta.pid, 'SIGKILL') } catch { /* ignore */ }
  }
  try { unlinkSync(metaFile(stateDir)) } catch { /* ignore */ }
  return { ok: true, stoppedPid: meta.pid, message: `已停止后台服务 (pid=${meta.pid}, port=${meta.port})` }
}

export function readDaemonLogs(stateDir: string, lines = 40): string {
  const f = logFile(stateDir)
  if (!existsSync(f)) return ''
  const raw = readFileSync(f, 'utf8')
  const parts = raw.split(/\r?\n/)
  return parts.slice(-Math.max(1, lines)).join('\n').trim()
}
