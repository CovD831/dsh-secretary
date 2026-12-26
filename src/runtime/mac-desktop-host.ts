/** macOS 零终端桌面宿主管理（总秘工作台.app 构建、系统完全磁盘访问权限直达、访达定位与后台免中断自重启）。 */
import { execFile, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { launchMacFdaDragGuide, writeAtelierAppIcns } from './mac-fda-guide.ts'

export const MAC_DESKTOP_APP_NAME = '总秘工作台.app'
export const MAC_DESKTOP_BUNDLE_ID = 'com.dsh.secretary'
export const MAC_FDA_DEEP_LINK = 'x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles'

export interface MacDesktopHostStatus {
  readonly supported: boolean
  readonly installed: boolean
  readonly appName: string
  readonly appPath: string
  readonly bundleId: string
  readonly pid: number
}

const httpErr = (statusCode: number, msg: string) => Object.assign(new Error(msg), { statusCode })
const shQuote = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`

function resolveCliScriptPath(explicit?: string): string {
  const selfDir = dirname(fileURLToPath(import.meta.url))
  const candidates = [
    explicit,
    resolve(selfDir, 'cli.js'),
    resolve(selfDir, '..', '..', 'lib', 'cli.js'),
    resolve(process.cwd(), 'lib', 'cli.js'),
  ].filter((x): x is string => Boolean(x && x.trim()))
  return candidates.find(p => existsSync(p)) ?? candidates[candidates.length - 1]!
}

function buildLauncherShellScript(input: {
  readonly nodePath: string
  readonly cliScriptPath: string
  readonly stateDir: string
  readonly port: number
}): string {
  const nodeQ = shQuote(input.nodePath)
  const cliQ = shQuote(input.cliScriptPath)
  const dirQ = shQuote(input.stateDir)
  const port = Number.isFinite(input.port) && input.port > 0 ? Math.floor(input.port) : 4330
  const skipFlag = shQuote(join(input.stateDir, '.skip-open-once'))
  const daemonJson = shQuote(join(input.stateDir, 'daemon.json'))
  const url = shQuote(`http://127.0.0.1:${port}`)

  return [
    '#!/bin/sh',
    'set -u',
    'ACTION="${1:-run}"',
    'case "$ACTION" in',
    '  run)',
    `    ${nodeQ} ${cliQ} start --port=${port} --state-dir=${dirQ} >/dev/null 2>&1 || true`,
    `    if [ -f ${skipFlag} ]; then rm -f ${skipFlag}; else /usr/bin/open ${url} >/dev/null 2>&1 || true; fi`,
    '    ;;',
    '  reopen)',
    `    ${nodeQ} ${cliQ} start --port=${port} --state-dir=${dirQ} >/dev/null 2>&1 || true`,
    `    /usr/bin/open ${url} >/dev/null 2>&1 || true`,
    '    ;;',
    '  alive)',
    `    ${nodeQ} -e ${shQuote(`const fs=require('fs');try{const m=JSON.parse(fs.readFileSync(process.argv[1],'utf8'));process.kill(m.pid,0);process.stdout.write('1')}catch{process.stdout.write('0')}`)} ${daemonJson}`,
    '    ;;',
    '  stop)',
    `    ${nodeQ} ${cliQ} stop --state-dir=${dirQ} >/dev/null 2>&1 || true`,
    '    ;;',
    'esac',
    '',
  ].join('\n')
}

function buildStayOpenAppleScript(): string {
  return [
    'on run',
    '  do shell script (quoted form of (POSIX path of (path to me) & "Contents/Resources/launch-dsh.sh") & " run")',
    'end run',
    'on reopen',
    '  do shell script (quoted form of (POSIX path of (path to me) & "Contents/Resources/launch-dsh.sh") & " reopen")',
    'end reopen',
    'on idle',
    '  try',
    '    set aliveFlag to do shell script (quoted form of (POSIX path of (path to me) & "Contents/Resources/launch-dsh.sh") & " alive")',
    '    if aliveFlag is not "1" then quit',
    '  on error',
    '    quit',
    '  end try',
    '  return 15',
    'end idle',
    'on quit',
    '  try',
    '    do shell script (quoted form of (POSIX path of (path to me) & "Contents/Resources/launch-dsh.sh") & " stop")',
    '  end try',
    '  continue quit',
    'end quit',
    '',
  ].join('\n')
}

export function getMacDesktopHostStatus(opts?: { readonly appsDir?: string; readonly platform?: NodeJS.Platform }): MacDesktopHostStatus {
  const platform = opts?.platform ?? process.platform
  const envApps = process.env['DSH_MAC_APPS_DIR']?.trim()
  const appsDir = resolve(opts?.appsDir ?? (envApps || join(homedir(), 'Applications')))
  const appPath = join(appsDir, MAC_DESKTOP_APP_NAME)
  const installed = platform === 'darwin' && existsSync(join(appPath, 'Contents', 'Info.plist'))
  return { supported: platform === 'darwin', installed, appName: MAC_DESKTOP_APP_NAME, appPath, bundleId: MAC_DESKTOP_BUNDLE_ID, pid: process.pid }
}

async function patchPlistKey(runExec: (file: string, args: readonly string[]) => Promise<unknown>, plistPath: string, key: string, type: 'string' | 'bool', value: string): Promise<void> {
  try {
    await runExec('/usr/libexec/PlistBuddy', ['-c', `Set :${key} ${value}`, plistPath])
  } catch {
    await runExec('/usr/libexec/PlistBuddy', ['-c', `Add :${key} ${type} ${value}`, plistPath])
  }
}

export async function installMacDesktopApp(opts: {
  readonly stateDir: string
  readonly port: number
  readonly appsDir?: string
  readonly nodePath?: string
  readonly cliScriptPath?: string
  readonly revealAfterInstall?: boolean
  readonly execFileImpl?: typeof execFile
}): Promise<MacDesktopHostStatus> {
  if (process.platform !== 'darwin') throw httpErr(400, '桌面启动器生成目前仅支持 macOS 平台')
  const execFn = promisify(opts.execFileImpl ?? execFile)
  const runExec = (file: string, args: readonly string[]) => execFn(file, [...args])

  const appsDir = resolve(opts.appsDir ?? join(homedir(), 'Applications'))
  mkdirSync(appsDir, { recursive: true })
  const appPath = join(appsDir, MAC_DESKTOP_APP_NAME)
  const stagePath = join(appsDir, `.tmp-${randomBytes(5).toString('hex')}-${MAC_DESKTOP_APP_NAME}`)

  try {
    await runExec('/usr/bin/osacompile', ['-s', '-e', buildStayOpenAppleScript(), '-o', stagePath])
    const resDir = join(stagePath, 'Contents', 'Resources')
    mkdirSync(resDir, { recursive: true })
    const launcherPath = join(resDir, 'launch-dsh.sh')
    writeFileSync(launcherPath, buildLauncherShellScript({
      nodePath: opts.nodePath ?? process.execPath,
      cliScriptPath: resolveCliScriptPath(opts.cliScriptPath),
      stateDir: resolve(opts.stateDir),
      port: opts.port,
    }), { encoding: 'utf8', mode: 0o755 })
    chmodSync(launcherPath, 0o755)

    const plistPath = join(stagePath, 'Contents', 'Info.plist')
    await patchPlistKey(runExec, plistPath, 'CFBundleIdentifier', 'string', MAC_DESKTOP_BUNDLE_ID)
    await patchPlistKey(runExec, plistPath, 'CFBundleName', 'string', '总秘工作台')
    await patchPlistKey(runExec, plistPath, 'CFBundleDisplayName', 'string', '总秘工作台')
    await patchPlistKey(runExec, plistPath, 'LSUIElement', 'bool', 'true')
    if (!opts.execFileImpl) await writeAtelierAppIcns(join(resDir, 'applet.icns'))
    await runExec('/usr/bin/codesign', ['--force', '--deep', '--sign', '-', stagePath])

    rmSync(appPath, { recursive: true, force: true })
    renameSync(stagePath, appPath)
  } finally {
    if (existsSync(stagePath)) rmSync(stagePath, { recursive: true, force: true })
  }

  if (opts.revealAfterInstall !== false) {
    await runExec('/usr/bin/open', ['-R', appPath]).catch(() => undefined)
  }
  return getMacDesktopHostStatus({ appsDir })
}

export async function openMacFullDiskAccessSettings(opts?: {
  readonly stateDir?: string
  readonly port?: number
  readonly appsDir?: string
  readonly launchGuide?: boolean
  readonly execFileImpl?: typeof execFile
}): Promise<{ readonly guideLaunched: boolean; readonly macHost: MacDesktopHostStatus }> {
  if (process.platform !== 'darwin') throw httpErr(400, '系统完全磁盘访问权限跳转仅支持 macOS')
  const appsOpt = opts?.appsDir ? { appsDir: opts.appsDir } : undefined
  let macHost = getMacDesktopHostStatus(appsOpt)
  if (!macHost.installed && opts?.stateDir && !opts?.execFileImpl) {
    macHost = await installMacDesktopApp({
      stateDir: opts.stateDir,
      port: opts.port ?? 4330,
      ...(opts.appsDir ? { appsDir: opts.appsDir } : {}),
      revealAfterInstall: false,
    })
  }
  const execFn = promisify(opts?.execFileImpl ?? execFile)
  await execFn('/usr/bin/open', [MAC_FDA_DEEP_LINK])
  let guideLaunched = false
  if (!opts?.execFileImpl && opts?.launchGuide !== false && opts?.stateDir && macHost.installed) {
    guideLaunched = await launchMacFdaDragGuide({
      appPath: macHost.appPath,
      port: opts.port ?? 4330,
      stateDir: opts.stateDir,
    })
  }
  return { guideLaunched, macHost }
}

export async function revealMacDesktopHost(opts?: { readonly appsDir?: string; readonly execFileImpl?: typeof execFile }): Promise<string> {
  if (process.platform !== 'darwin') throw httpErr(400, '访达定位仅支持 macOS')
  const st = getMacDesktopHostStatus(opts)
  const target = st.installed ? st.appPath : process.execPath
  const execFn = promisify(opts?.execFileImpl ?? execFile)
  await execFn('/usr/bin/open', ['-R', target])
  return target
}

export function scheduleServiceSelfRestart(opts: {
  readonly stateDir: string
  readonly port: number
  readonly appsDir?: string
  readonly cliScriptPath?: string
  readonly spawnImpl?: typeof spawn
  readonly triggerExit?: () => void
}): void {
  const st = getMacDesktopHostStatus({ ...(opts.appsDir ? { appsDir: opts.appsDir } : {}) })
  const stateDir = resolve(opts.stateDir)
  const port = Number.isFinite(opts.port) && opts.port > 0 ? Math.floor(opts.port) : 4330
  const cliPath = resolveCliScriptPath(opts.cliScriptPath)
  if (st.installed) {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 })
    writeFileSync(join(stateDir, '.skip-open-once'), '1', 'utf8')
  }

  // Bootstrap watches targetPid exit via child node process so HTTP response flushes before SIGTERM
  const cfg = JSON.stringify({ targetPid: process.pid, useMacApp: st.installed, appPath: st.appPath, cliPath, stateDir, port })
  const bootstrapJs = [
    'const { spawn, execFileSync } = require("node:child_process");',
    'const cfg = JSON.parse(process.argv[1]);',
    'const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };',
    'if (cfg.useMacApp) { try { execFileSync("/usr/bin/pkill", ["-f", cfg.appPath + "/Contents/MacOS/applet"], { stdio: "ignore" }); } catch {} }',
    'const t = setInterval(() => {',
    '  if (alive(cfg.targetPid)) return;',
    '  clearInterval(t);',
    '  if (cfg.useMacApp) {',
    '    spawn("/usr/bin/open", ["-g", "-a", cfg.appPath], { detached: true, stdio: "ignore" }).unref();',
    '  } else {',
    '    spawn(process.execPath, [cfg.cliPath, "start", "--port=" + cfg.port, "--state-dir=" + cfg.stateDir], { detached: true, stdio: "ignore" }).unref();',
    '  }',
    '}, 100);',
    'setTimeout(() => { clearInterval(t); }, 12000);',
  ].join('\n')

  const sp = opts.spawnImpl ?? spawn
  sp(process.execPath, ['-e', bootstrapJs, cfg], { detached: true, stdio: 'ignore' }).unref()
  setTimeout(() => { (opts.triggerExit ?? (() => process.kill(process.pid, 'SIGTERM')))() }, 120).unref()
}
