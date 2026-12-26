/** macOS 置顶悬浮拖入式完全磁盘访问权限助手（零 Electron AppKit NSPanel）与书房定制图标生成。 */
import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { deflateSync } from 'node:zlib'

function crc32(buf: Buffer): number {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i]!
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
  }
  return (c ^ 0xffffffff) >>> 0
}

function pngChunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8)
  head.writeUInt32BE(data.length, 0)
  head.write(type, 4, 4, 'ascii')
  const crcBuf = Buffer.alloc(4)
  crcBuf.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0)
  return Buffer.concat([head, data, crcBuf])
}

function buildAtelierPng256(): Buffer {
  const size = 256, stride = size * 4 + 1
  const raw = Buffer.alloc(size * stride)
  const mid = 127.5
  for (let y = 0; y < size; y++) {
    raw[y * stride] = 0
    for (let x = 0; x < size; x++) {
      const idx = y * stride + 1 + x * 4
      const dx = Math.abs(x - mid), dy = Math.abs(y - mid)
      const qx = Math.max(dx - 76, 0), qy = Math.max(dy - 76, 0)
      const dist = Math.hypot(qx, qy)
      if (dist > 44) { raw[idx] = 0; raw[idx + 1] = 0; raw[idx + 2] = 0; raw[idx + 3] = 0; continue }
      const alpha = dist > 42 ? Math.max(0, Math.round((44 - dist) * 127)) : 255
      let r = 35, g = 32, b = 29
      if (Math.hypot(x - mid, y - mid) < 104 && Math.abs(Math.hypot(x - mid, y - mid) - 74) < 5) {
        r = 232; g = 171; b = 79
      } else if (dx < 52 && dy < 44 && (Math.abs(dx - 38) < 5 || Math.abs(dy - 30) < 5 || (dx < 18 && dy < 16))) {
        r = dx < 18 && dy < 16 ? 232 : 239
        g = dx < 18 && dy < 16 ? 171 : 236
        b = dx < 18 && dy < 16 ? 79 : 230
      } else if (dist > 39.5) { r = 64; g = 58; b = 52 }
      raw[idx] = r; raw[idx + 1] = g; raw[idx + 2] = b; raw[idx + 3] = alpha
    }
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4); ihdr[8] = 8; ihdr[9] = 6
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
  return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', deflateSync(raw)), pngChunk('IEND', Buffer.alloc(0))])
}

export async function writeAtelierAppIcns(icnsPath: string, execFileImpl?: typeof execFile): Promise<boolean> {
  if (process.platform !== 'darwin' || !existsSync('/usr/bin/sips')) return false
  const tmpDir = mkdtempSync(join(tmpdir(), 'dsh-icns-'))
  try {
    const pngPath = join(tmpDir, 'atelier.png')
    writeFileSync(pngPath, buildAtelierPng256())
    mkdirSync(dirname(icnsPath), { recursive: true })
    const run = promisify(execFileImpl ?? execFile)
    await run('/usr/bin/sips', ['-s', 'format', 'icns', pngPath, '--out', icnsPath])
    return existsSync(icnsPath)
  } catch {
    return false
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
}

export const FDA_GUIDE_SWIFT = `
import Cocoa
import CoreGraphics

if CommandLine.arguments.contains("--self-test") {
  _ = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
  print("FDA_GUIDE_READY")
  exit(0)
}

let args = CommandLine.arguments
let targetPath = args.count > 1 ? args[1] : (NSHomeDirectory() + "/Applications/总秘工作台.app")
let srvPort = args.count > 2 ? (Int(args[2]) ?? 4330) : 4330

func dynColor(_ dark: NSColor, _ light: NSColor) -> NSColor {
  NSColor(name: nil) { app in app.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua ? dark : light }
}

final class DragCardView: NSView, NSDraggingSource {
  let appURL: URL
  let titleLbl = NSTextField(labelWithString: "")
  let subLbl = NSTextField(labelWithString: "按住此处，直接拖入左侧列表")
  let cueLbl = NSTextField(labelWithString: "← 拖入")
  let iconView = NSImageView()
  init(appURL: URL) {
    self.appURL = appURL
    super.init(frame: .zero)
    wantsLayer = true
    layer?.cornerRadius = 12
    layer?.borderWidth = 1
    titleLbl.stringValue = appURL.lastPathComponent
    titleLbl.font = .systemFont(ofSize: 13.5, weight: .semibold)
    titleLbl.lineBreakMode = .byTruncatingMiddle
    subLbl.font = .systemFont(ofSize: 11.5)
    cueLbl.font = .systemFont(ofSize: 12.5, weight: .semibold)
    let ic = NSWorkspace.shared.icon(forFile: appURL.path)
    ic.size = NSSize(width: 44, height: 44)
    iconView.image = ic
    iconView.unregisterDraggedTypes()
    for v in [iconView, titleLbl, subLbl, cueLbl] as [NSView] { v.translatesAutoresizingMaskIntoConstraints = false; addSubview(v) }
    NSLayoutConstraint.activate([
      heightAnchor.constraint(equalToConstant: 66),
      iconView.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 12),
      iconView.centerYAnchor.constraint(equalTo: centerYAnchor),
      iconView.widthAnchor.constraint(equalToConstant: 44), iconView.heightAnchor.constraint(equalToConstant: 44),
      titleLbl.leadingAnchor.constraint(equalTo: iconView.trailingAnchor, constant: 10),
      titleLbl.topAnchor.constraint(equalTo: topAnchor, constant: 14),
      titleLbl.trailingAnchor.constraint(lessThanOrEqualTo: cueLbl.leadingAnchor, constant: -8),
      subLbl.leadingAnchor.constraint(equalTo: titleLbl.leadingAnchor),
      subLbl.topAnchor.constraint(equalTo: titleLbl.bottomAnchor, constant: 2),
      cueLbl.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -14),
      cueLbl.centerYAnchor.constraint(equalTo: centerYAnchor),
    ])
    refreshTheme()
  }
  required init?(coder: NSCoder) { nil }
  override func viewDidChangeEffectiveAppearance() { super.viewDidChangeEffectiveAppearance(); refreshTheme() }
  func refreshTheme() {
    layer?.backgroundColor = dynColor(NSColor(srgbRed: 0.165, green: 0.153, blue: 0.137, alpha: 1), NSColor(srgbRed: 0.953, green: 0.945, blue: 0.925, alpha: 1)).cgColor
    layer?.borderColor = dynColor(NSColor(white: 1, alpha: 0.14), NSColor(white: 0, alpha: 0.12)).cgColor
    titleLbl.textColor = dynColor(NSColor(srgbRed: 0.937, green: 0.925, blue: 0.902, alpha: 1), NSColor(srgbRed: 0.122, green: 0.118, blue: 0.110, alpha: 1))
    subLbl.textColor = dynColor(NSColor(srgbRed: 0.675, green: 0.651, blue: 0.608, alpha: 1), NSColor(srgbRed: 0.373, green: 0.357, blue: 0.325, alpha: 1))
    cueLbl.textColor = dynColor(NSColor(srgbRed: 0.910, green: 0.671, blue: 0.310, alpha: 1), NSColor(srgbRed: 0.604, green: 0.290, blue: 0.027, alpha: 1))
  }
  override func resetCursorRects() { addCursorRect(bounds, cursor: .openHand) }
  func draggingSession(_ session: NSDraggingSession, sourceOperationMaskFor context: NSDraggingContext) -> NSDragOperation { .copy }
  override func mouseDown(with event: NSEvent) {
    let item = NSDraggingItem(pasteboardWriter: appURL as NSURL)
    let dragIc = NSWorkspace.shared.icon(forFile: appURL.path)
    dragIc.size = NSSize(width: 48, height: 48)
    let pt = convert(event.locationInWindow, from: nil)
    item.setDraggingFrame(NSRect(x: pt.x - 24, y: pt.y - 24, width: 48, height: 48), contents: dragIc)
    beginDraggingSession(with: [item], event: event, source: self)
  }
}

final class GuideAppDelegate: NSObject, NSApplicationDelegate {
  var panel: NSPanel!
  let appURL = URL(fileURLWithPath: targetPath)
  let statusLbl = NSTextField(labelWithString: "等待左侧系统设置完成授权…")
  let restartBtn = NSButton(title: "已开开关，重启生效", target: nil, action: nil)
  var timer: Timer?
  var grantedDone = false

  func applicationDidFinishLaunching(_ notification: Notification) {
    let w: CGFloat = 420, h: CGFloat = 316
    let p = NSPanel(contentRect: NSRect(x: 100, y: 100, width: w, height: h), styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
    p.level = .floating; p.backgroundColor = .clear; p.isOpaque = false; p.hasShadow = true
    p.isMovableByWindowBackground = true; p.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
    let root = NSView(frame: NSRect(x: 0, y: 0, width: w, height: h))
    root.wantsLayer = true; root.layer?.cornerRadius = 16; root.layer?.borderWidth = 1
    root.layer?.backgroundColor = dynColor(NSColor(srgbRed: 0.137, green: 0.125, blue: 0.114, alpha: 0.98), NSColor(srgbRed: 0.980, green: 0.976, blue: 0.965, alpha: 0.98)).cgColor
    root.layer?.borderColor = dynColor(NSColor(white: 1, alpha: 0.13), NSColor(white: 0, alpha: 0.12)).cgColor
    let title = NSTextField(labelWithString: "添加完全磁盘访问权限")
    title.font = .systemFont(ofSize: 15, weight: .semibold)
    title.textColor = dynColor(NSColor(srgbRed: 0.937, green: 0.925, blue: 0.902, alpha: 1), NSColor(srgbRed: 0.122, green: 0.118, blue: 0.110, alpha: 1))
    let closeBtn = NSButton(title: "×", target: self, action: #selector(closeSelf))
    closeBtn.isBordered = false; closeBtn.font = .systemFont(ofSize: 20, weight: .regular)
    let guide = NSTextField(wrappingLabelWithString: "1. 按住下方卡片拖入左侧列表（如已列出直接开开关）。\\n2. 若开关已开仍无效，先点「−」移除后再重新拖入。")
    guide.font = .systemFont(ofSize: 12); guide.maximumNumberOfLines = 3
    guide.textColor = dynColor(NSColor(srgbRed: 0.761, green: 0.737, blue: 0.698, alpha: 1), NSColor(srgbRed: 0.329, green: 0.318, blue: 0.290, alpha: 1))
    let card = DragCardView(appURL: appURL)
    statusLbl.font = .systemFont(ofSize: 12, weight: .medium); statusLbl.lineBreakMode = .byTruncatingTail
    statusLbl.textColor = dynColor(NSColor(srgbRed: 0.675, green: 0.651, blue: 0.608, alpha: 1), NSColor(srgbRed: 0.373, green: 0.357, blue: 0.325, alpha: 1))
    restartBtn.bezelStyle = .rounded; restartBtn.target = self; restartBtn.action = #selector(triggerRestart)
    let hdr = NSStackView(views: [title, closeBtn]); hdr.distribution = .fill; hdr.alignment = .centerY
    let ftr = NSStackView(views: [statusLbl, restartBtn]); ftr.distribution = .fill; ftr.alignment = .centerY
    let col = NSStackView(views: [hdr, guide, card, ftr]); col.orientation = .vertical; col.alignment = .leading; col.spacing = 14
    col.translatesAutoresizingMaskIntoConstraints = false; root.addSubview(col)
    NSLayoutConstraint.activate([
      col.topAnchor.constraint(equalTo: root.topAnchor, constant: 18), col.bottomAnchor.constraint(equalTo: root.bottomAnchor, constant: -18),
      col.leadingAnchor.constraint(equalTo: root.leadingAnchor, constant: 18), col.trailingAnchor.constraint(equalTo: root.trailingAnchor, constant: -18),
      hdr.widthAnchor.constraint(equalTo: col.widthAnchor), card.widthAnchor.constraint(equalTo: col.widthAnchor), ftr.widthAnchor.constraint(equalTo: col.widthAnchor),
    ])
    p.contentView = root; panel = p; dockBesideSettings(); p.orderFrontRegardless()
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.55) { self.dockBesideSettings() }
    timer = Timer.scheduledTimer(withTimeInterval: 1.2, repeats: true) { _ in self.pollStatus() }
    pollStatus()
  }

  func dockBesideSettings() {
    let vis = NSScreen.main?.visibleFrame ?? NSScreen.screens.first?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
    let pw = panel.frame.width, ph = panel.frame.height
    let primaryH = NSScreen.screens.first?.frame.height ?? vis.maxY
    var origin = NSPoint(x: vis.maxX - pw - 24, y: vis.midY - ph / 2)
    if let raw = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] {
      let matches = raw.filter {
        let o = ($0[kCGWindowOwnerName as String] as? String) ?? ""
        return o == "System Settings" || o == "系统设置" || o == "System Preferences" || o == "系统偏好设置"
      }
      if let win = matches.max(by: { (($0[kCGWindowBounds as String] as? [String: Any])?["Height"] as? CGFloat ?? 0) < (($1[kCGWindowBounds as String] as? [String: Any])?["Height"] as? CGFloat ?? 0) }),
         let b = win[kCGWindowBounds as String] as? [String: Any],
         let cx = b["X"] as? CGFloat, let cy = b["Y"] as? CGFloat, let cw = b["Width"] as? CGFloat, let ch = b["Height"] as? CGFloat {
        let ay = primaryH - (cy + ch)
        let cyCenter = max(vis.minY + 12, min(ay + (ch - ph) / 2, vis.maxY - ph - 12))
        if cx + cw + 16 + pw <= vis.maxX { origin = NSPoint(x: cx + cw + 16, y: cyCenter) }
        else if cx - pw - 16 >= vis.minX { origin = NSPoint(x: cx - pw - 16, y: cyCenter) }
      }
    }
    panel.setFrameOrigin(origin)
  }

  func pollStatus() {
    guard !grantedDone, let url = URL(string: "http://127.0.0.1:\\(srvPort)/api/im-monitor/status") else { return }
    URLSession.shared.dataTask(with: url) { data, _, _ in
      guard let data, let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
            let probe = obj["probe"] as? [String: Any], (probe["ok"] as? Bool) == true else { return }
      DispatchQueue.main.async {
        self.grantedDone = true
        self.statusLbl.stringValue = "✓ 权限已生效，可以关闭"
        self.statusLbl.textColor = dynColor(NSColor(srgbRed: 0.322, green: 0.780, blue: 0.608, alpha: 1), NSColor(srgbRed: 0.102, green: 0.408, blue: 0.306, alpha: 1))
        self.restartBtn.isEnabled = false
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.2) { NSApp.terminate(nil) }
      }
    }.resume()
  }

  @objc func triggerRestart() {
    guard let url = URL(string: "http://127.0.0.1:\\(srvPort)/api/im-monitor/system-action") else { return }
    var req = URLRequest(url: url); req.httpMethod = "POST"
    req.setValue("application/json", forHTTPHeaderField: "content-type")
    req.setValue("1", forHTTPHeaderField: "X-DSH-Human-Reveal")
    req.httpBody = Data("{\\"action\\":\\"restart_service\\"}".utf8)
    statusLbl.stringValue = "正在重启后台并重新检测…"
    restartBtn.isEnabled = false
    URLSession.shared.dataTask(with: req) { _, _, _ in
      DispatchQueue.main.asyncAfter(deadline: .now() + 1.8) {
        self.restartBtn.isEnabled = true
        if !self.grantedDone { self.statusLbl.stringValue = "请先在左侧开启开关后点重启"; self.pollStatus() }
      }
    }.resume()
  }

  @objc func closeSelf() { NSApp.terminate(nil) }
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let del = GuideAppDelegate()
app.delegate = del
app.run()
`

export function resolveFdaGuideBinaryPath(cacheDir: string): string {
  const hash = createHash('sha256').update(FDA_GUIDE_SWIFT).digest('hex').slice(0, 12)
  return join(resolve(cacheDir), `dsh-fda-guide-${hash}`)
}

export async function ensureFdaGuideBinary(opts?: {
  readonly cacheDir?: string
  readonly execFileImpl?: typeof execFile
}): Promise<string> {
  if (process.platform !== 'darwin') throw new Error('macOS FDA guide requires darwin')
  const cacheDir = resolve(opts?.cacheDir ?? join(tmpdir(), 'dsh-fda-guide-bin'))
  const binPath = resolveFdaGuideBinaryPath(cacheDir)
  if (existsSync(binPath)) return binPath

  mkdirSync(cacheDir, { recursive: true })
  const stageDir = mkdtempSync(join(cacheDir, '.build-'))
  try {
    const swiftPath = join(stageDir, 'guide.swift')
    const stageBin = join(stageDir, 'dsh-fda-guide')
    writeFileSync(swiftPath, FDA_GUIDE_SWIFT, 'utf8')
    const run = promisify(opts?.execFileImpl ?? execFile)
    await run('/usr/bin/swiftc', ['-Onone', swiftPath, '-o', stageBin])
    chmodSync(stageBin, 0o755)
    renameSync(stageBin, binPath)
    return binPath
  } finally {
    rmSync(stageDir, { recursive: true, force: true })
  }
}

export async function launchMacFdaDragGuide(opts: {
  readonly appPath: string
  readonly port: number
  readonly stateDir: string
  readonly execFileImpl?: typeof execFile
  readonly spawnImpl?: typeof spawn
}): Promise<boolean> {
  if (process.platform !== 'darwin') return false
  try {
    const pidFile = join(resolve(opts.stateDir), 'fda-guide.pid')
    if (existsSync(pidFile)) {
      const oldPid = Number(readFileSync(pidFile, 'utf8').trim())
      if (Number.isInteger(oldPid) && oldPid > 1 && oldPid !== process.pid) {
        try { process.kill(oldPid, 'SIGTERM') } catch { /* exited */ }
      }
    }
    const binPath = await ensureFdaGuideBinary({
      cacheDir: join(resolve(opts.stateDir), 'bin'),
      execFileImpl: opts.execFileImpl,
    })
    const sp = opts.spawnImpl ?? spawn
    const child = sp(binPath, [resolve(opts.appPath), String(opts.port)], { detached: true, stdio: 'ignore' })
    child.unref()
    if (child.pid) {
      mkdirSync(resolve(opts.stateDir), { recursive: true })
      writeFileSync(pidFile, String(child.pid), 'utf8')
    }
    return true
  } catch {
    return false
  }
}
