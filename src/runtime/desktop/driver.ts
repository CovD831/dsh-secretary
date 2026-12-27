/** 原生 macOS AX+CoreGraphics 轻量桌面驱动与 DeskDive 跨平台检测（非 macOS 诚实返回 unmeasured）。 */
import { execFile } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import type { DesktopActionInput, DesktopPoint, DesktopWindowContext } from './safety.ts'

export interface DesktopElement {
  readonly role: string
  readonly title: string
  readonly value?: string
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

export interface DesktopProbeStatus {
  readonly platform: NodeJS.Platform
  readonly supported: boolean
  readonly accessibilityGranted: boolean
  readonly screenCaptureAvailable: boolean
  readonly deskdiveDetected: boolean
  readonly deskdiveMcpPreset: { readonly command: 'deskdive'; readonly args: readonly string[] }
  readonly status: 'ready' | 'unmeasured'
  readonly reason?: string
}

export interface DesktopObserveOutput {
  readonly ok: boolean
  readonly status: 'ready' | 'unmeasured'
  readonly context: DesktopWindowContext
  readonly elements: readonly DesktopElement[]
  readonly screenshotBase64?: string
  readonly reason?: string
}

export interface DesktopActOutput {
  readonly ok: boolean
  readonly status?: 'ready' | 'unmeasured'
  readonly cursor?: DesktopPoint
  readonly reason?: string
}

export interface DesktopDriver {
  probe(): Promise<DesktopProbeStatus>
  getContext(signal?: AbortSignal): Promise<DesktopWindowContext>
  observe(opts?: { readonly includeScreenshot?: boolean; readonly maxElements?: number; readonly maxWidth?: number; readonly signal?: AbortSignal }): Promise<DesktopObserveOutput>
  act(action: DesktopActionInput, signal?: AbortSignal): Promise<DesktopActOutput>
}

const JXA_SCRIPT = `
ObjC.import('stdlib'); ObjC.import('CoreGraphics');
var p = JSON.parse($.getenv('DSH_DESKTOP_PAYLOAD') || '{}');
var se = Application('System Events');
function cursorPos() {
  var ev = $.CGEventCreate(null); var pt = $.CGEventGetLocation(ev);
  return { x: Math.round(pt.x), y: Math.round(pt.y) };
}
function ctxInfo() {
  var procs = se.processes.whose({ frontmost: true });
  if (!procs.length) return { cursor: cursorPos() };
  var app = procs[0], name = '', bid = '', title = '', bounds;
  try { name = app.name(); } catch(e) {}
  try { bid = app.bundleIdentifier(); } catch(e) {}
  try {
    var wins = app.windows();
    if (wins.length) {
      title = wins[0].name() || '';
      var pos = wins[0].position(), sz = wins[0].size();
      bounds = { x: pos[0], y: pos[1], width: sz[0], height: sz[1] };
    }
  } catch(e) {}
  return { frontmostApp: name, bundleId: bid, windowTitle: title, windowBounds: bounds, cursor: cursorPos() };
}
function collectElems(limit) {
  var procs = se.processes.whose({ frontmost: true });
  if (!procs.length) return [];
  var app = procs[0], wins = app.windows();
  if (!wins.length) return [];
  var out = [], w = wins[0];
  function scan(el, depth) {
    if (out.length >= limit || depth > 4) return;
    try {
      var role = el.role ? el.role() : '';
      if (/^(AXButton|AXTextField|AXTextArea|AXMenuItem|AXPopUpButton|AXCheckBox|AXLink)$/.test(role)) {
        var pos = el.position(), sz = el.size();
        if (sz && sz[0] > 0 && sz[1] > 0) {
          var t = ''; try { t = el.title() || el.description() || ''; } catch(e) {}
          var v = ''; try { var rawV = el.value(); if (rawV !== undefined && rawV !== null) v = String(rawV).slice(0, 60); } catch(e) {}
          out.push({ role: role, title: String(t).slice(0, 80), value: v, x: Math.round(pos[0] + sz[0]/2), y: Math.round(pos[1] + sz[1]/2), width: Math.round(sz[0]), height: Math.round(sz[1]) });
        }
      }
      var kids = el.uiElements();
      for (var i = 0; i < kids.length && out.length < limit; i++) scan(kids[i], depth + 1);
    } catch(e) {}
  }
  scan(w, 0);
  return out;
}
function postMouse(type, x, y, btn) {
  var ev = $.CGEventCreateMouseEvent(null, type, { x: x, y: y }, btn || 0);
  $.CGEventPost($.kCGHIDEventTap, ev);
}
var res = { ok: true };
if (p.op === 'context') { res.context = ctxInfo(); }
else if (p.op === 'observe') { res.context = ctxInfo(); res.elements = collectElems(p.maxElements || 48); }
else if (p.op === 'act') {
  var a = p.action || {};
  if (a.kind === 'move') postMouse($.kCGEventMouseMoved, a.x, a.y, 0);
  else if (a.kind === 'click' || a.kind === 'double_click') {
    postMouse($.kCGEventMouseMoved, a.x, a.y, 0);
    postMouse($.kCGEventLeftMouseDown, a.x, a.y, 0);
    postMouse($.kCGEventLeftMouseUp, a.x, a.y, 0);
    if (a.kind === 'double_click') {
      postMouse($.kCGEventLeftMouseDown, a.x, a.y, 0);
      postMouse($.kCGEventLeftMouseUp, a.x, a.y, 0);
    }
  } else if (a.kind === 'scroll') {
    var ev = $.CGEventCreateScrollWheelEvent(null, $.kCGScrollEventUnitPixel, 1, a.deltaY || -120);
    $.CGEventPost($.kCGHIDEventTap, ev);
  } else if (a.kind === 'type') {
    se.keystroke(String(a.text || ''));
  } else if (a.kind === 'hotkey') {
    var ks = (a.keys || []).map(function(k){ return String(k).toLowerCase(); });
    var mods = [];
    if (ks.indexOf('cmd') >= 0 || ks.indexOf('command') >= 0) mods.push('command down');
    if (ks.indexOf('shift') >= 0) mods.push('shift down');
    if (ks.indexOf('alt') >= 0 || ks.indexOf('option') >= 0) mods.push('option down');
    if (ks.indexOf('ctrl') >= 0 || ks.indexOf('control') >= 0) mods.push('control down');
    var key = ks.filter(function(k){ return ['cmd','command','shift','alt','option','ctrl','control'].indexOf(k) < 0; })[0] || '';
    if (key) se.keystroke(key, { using: mods });
  }
  res.cursor = cursorPos();
}
JSON.stringify(res);
`

function detectDeskDiveBin(): boolean {
  const inPath = (process.env['PATH'] ?? '').split(delimiter).some(d => d && existsSync(join(d, 'deskdive')))
  return inPath || existsSync(join(homedir(), '.local', 'bin', 'deskdive'))
}

function runExec(impl: typeof execFile, file: string, args: readonly string[], envExtra?: Record<string, string>, signal?: AbortSignal): Promise<string> {
  return new Promise((resolveOut, rejectOut) => {
    impl(file, [...args], { timeout: 6000, maxBuffer: 2 * 1024 * 1024, ...(envExtra ? { env: { ...process.env, ...envExtra } } : {}), ...(signal ? { signal } : {}) }, (err, stdout, stderr) => {
      if (err) rejectOut(new Error(String(stderr || err.message || err)))
      else resolveOut(String(stdout ?? ''))
    })
  })
}

async function defaultMacScreenshot(execImpl: typeof execFile, maxWidth: number, signal?: AbortSignal): Promise<string | undefined> {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-desk-'))
  const file = join(dir, 'frame.jpg')
  try {
    await runExec(execImpl, '/usr/sbin/screencapture', ['-x', '-t', 'jpg', '-C', file], undefined, signal)
    await runExec(execImpl, '/usr/bin/sips', ['-Z', String(maxWidth), file], undefined, signal).catch(() => undefined)
    const buf = readFileSync(file)
    return buf.length > 0 ? buf.toString('base64') : undefined
  } catch { return undefined }
  finally { rmSync(dir, { recursive: true, force: true }) }
}

export function createNativeDesktopDriver(opts?: {
  readonly platform?: NodeJS.Platform
  readonly execFileImpl?: typeof execFile
  readonly captureScreenshot?: (maxWidth: number, signal?: AbortSignal) => Promise<string | undefined>
}): DesktopDriver {
  const platform = opts?.platform ?? process.platform, execImpl = opts?.execFileImpl ?? execFile
  const unsupportedMsg = '当前主机平台暂未内置原生桌面驱动；可在 MCP 设置中挂载跨平台 DeskDive 服务 (deskdive mcp)'
  const preset = { command: 'deskdive' as const, args: ['mcp'] }
  const runJxa = async (payload: Record<string, unknown>, signal?: AbortSignal): Promise<Record<string, unknown>> => {
    const out = await runExec(execImpl, '/usr/bin/osascript', ['-l', 'JavaScript', '-e', JXA_SCRIPT], { DSH_DESKTOP_PAYLOAD: JSON.stringify(payload) }, signal)
    return JSON.parse(out.trim() || '{}') as Record<string, unknown>
  }

  return {
    async probe() {
      const deskdiveDetected = detectDeskDiveBin()
      if (platform !== 'darwin') return { platform, supported: false, accessibilityGranted: false, screenCaptureAvailable: false, deskdiveDetected, deskdiveMcpPreset: preset, status: 'unmeasured', reason: unsupportedMsg }
      try {
        const res = await runJxa({ op: 'context' })
        const ctx = (res.context ?? {}) as DesktopWindowContext
        const axOk = Boolean(ctx.frontmostApp)
        return { platform, supported: true, accessibilityGranted: axOk, screenCaptureAvailable: true, deskdiveDetected, deskdiveMcpPreset: preset, status: axOk ? 'ready' : 'unmeasured', ...(axOk ? {} : { reason: '缺少 macOS「辅助功能」权限，无法读取前台窗口与控件树' }) }
      } catch (err) {
        return { platform, supported: true, accessibilityGranted: false, screenCaptureAvailable: false, deskdiveDetected, deskdiveMcpPreset: preset, status: 'unmeasured', reason: `桌面探测失败（请检查辅助功能权限）: ${err instanceof Error ? err.message : String(err)}` }
      }
    },
    async getContext(signal) {
      if (platform !== 'darwin') return {}
      try { return ((await runJxa({ op: 'context' }, signal)).context ?? {}) as DesktopWindowContext } catch { return {} }
    },
    async observe(req) {
      if (platform !== 'darwin') return { ok: false, status: 'unmeasured', context: {}, elements: [], reason: unsupportedMsg }
      try {
        const res = await runJxa({ op: 'observe', maxElements: req?.maxElements ?? 48 }, req?.signal)
        const context = (res.context ?? {}) as DesktopWindowContext
        const elements = Array.isArray(res.elements) ? (res.elements as DesktopElement[]) : []
        if (!context.frontmostApp) return { ok: false, status: 'unmeasured', context, elements: [], reason: '无法读取前台应用与控件树（请授予 macOS 辅助功能权限）' }
        const shot = req?.includeScreenshot ? (opts?.captureScreenshot ? await opts.captureScreenshot(req.maxWidth ?? 1280, req.signal) : await defaultMacScreenshot(execImpl, req.maxWidth ?? 1280, req.signal)) : undefined
        return { ok: true, status: 'ready', context, elements, ...(shot ? { screenshotBase64: shot } : {}) }
      } catch (err) {
        return { ok: false, status: 'unmeasured', context: {}, elements: [], reason: `读取桌面控件树失败: ${err instanceof Error ? err.message : String(err)}` }
      }
    },
    async act(action, signal) {
      if (platform !== 'darwin') return { ok: false, status: 'unmeasured', reason: unsupportedMsg }
      try {
        const res = await runJxa({ op: 'act', action }, signal)
        return { ok: true, status: 'ready', ...(res.cursor ? { cursor: res.cursor as DesktopPoint } : {}) }
      } catch (err) {
        return { ok: false, status: 'unmeasured', reason: `执行桌面动作失败: ${err instanceof Error ? err.message : String(err)}` }
      }
    },
  }
}
