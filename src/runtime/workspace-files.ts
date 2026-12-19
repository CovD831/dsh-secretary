/** 工作区文件模糊检索（供 @ 补全）、安全图片附件存储与受控外部原生应用打开器。 */
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { basename, extname, join, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { redactValue } from '../spine/redact.ts'
import type { WorkspaceDef } from '../workspaces/types.ts'
import type { ThreadAttachmentRef } from './direct-threads/types.ts'

const execFileAsync = promisify(execFile)
const httpErr = (statusCode: number, msg: string) => Object.assign(new Error(msg), { statusCode })
const SENSITIVE_RE = /(?:^|\/)(?:\.env(?:\..+|rc)?|\.ssh|\.aws|\.dsh|\.pi|id_(?:rsa|ed25519|ecdsa))(?=$|\/)/i
const SENSITIVE_BASENAME_RE = /^(?:\.env(?:\..+)?|\.envrc|id_(?:rsa|ed25519|ecdsa))$/i
const IGNORED_DIRS = new Set(['.git', 'node_modules', 'dist', 'build', '.next', '.turbo', '__pycache__', '.venv'])
const MAX_ATTACHMENT_BYTES = 8 * 1024 * 1024
const MAX_TEXT_ATTACHMENT_BYTES = 512 * 1024
const TEXT_EXT_SET = new Set(['.txt', '.md', '.markdown', '.json', '.csv', '.tsv', '.yaml', '.yml', '.xml', '.log', '.ts', '.tsx', '.js', '.jsx', '.py', '.sh', '.sql', '.css', '.html', '.toml', '.ini'])

const IMAGE_MIME_EXT: Readonly<Record<string, string>> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
}

export type ExternalAppTarget = 'cursor' | 'vscode' | 'zed' | 'terminal' | 'ghostty' | 'finder'

const MAC_APP_NAMES: Readonly<Record<ExternalAppTarget, string>> = {
  cursor: 'Cursor',
  vscode: 'Visual Studio Code',
  zed: 'Zed',
  terminal: 'Terminal',
  ghostty: 'Ghostty',
  finder: 'Finder',
}

function fuzzyFileScore(pathStr: string, query: string): number {
  if (!query) return 1
  const p = pathStr.toLowerCase(), q = query.toLowerCase(), base = basename(p)
  if (base === q) return 1000
  if (base.startsWith(q)) return 600 - p.length * 0.1
  if (p.includes(q)) return 300 - p.indexOf(q) * 0.2 - p.length * 0.05
  let qi = 0, score = 0, streak = 0
  for (let i = 0; i < p.length && qi < q.length; i++) {
    if (p[i] === q[qi]) { qi += 1; streak += 1; score += 10 + streak * 4 } else streak = 0
  }
  return qi === q.length ? score - p.length * 0.05 : -1
}

function walkFallback(rootDir: string, limit = 1500): string[] {
  const out: string[] = []
  const stack: string[] = [rootDir]
  while (stack.length > 0 && out.length < limit) {
    const dir = stack.pop()!
    let entries
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { continue }
    for (const ent of entries) {
      if (IGNORED_DIRS.has(ent.name)) continue
      const full = join(dir, ent.name)
      const rel = relative(rootDir, full).replace(/\\/g, '/')
      if (SENSITIVE_RE.test(rel)) continue
      if (ent.isDirectory()) stack.push(full)
      else if (ent.isFile()) out.push(rel)
    }
  }
  return out
}

export async function searchWorkspaceFiles(workDir: string, query = '', limit = 40): Promise<string[]> {
  if (!workDir || !existsSync(workDir)) return []
  let files: string[] = []
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['-c', 'core.quotepath=false', 'ls-files', '--cached', '--others', '--exclude-standard', '-z'],
      { cwd: workDir, timeout: 4000, maxBuffer: 4 * 1024 * 1024 },
    )
    files = stdout.split('\0').filter(p => p && !SENSITIVE_RE.test(p))
  } catch {
    files = walkFallback(workDir)
  }
  const q = query.trim()
  const max = Math.max(1, Math.min(100, limit))
  if (!q) return files.slice(0, max)
  return files
    .map(f => ({ f, score: fuzzyFileScore(f, q) }))
    .filter(x => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, max)
    .map(x => x.f)
}

export interface StoredAttachment {
  readonly id: string
  readonly name: string
  readonly mimeType: string
  readonly size: number
  readonly path: string
  readonly url: string
}

export class AttachmentStore {
  private readonly dir: string

  constructor(stateDir: string) {
    this.dir = join(stateDir, 'attachments')
    mkdirSync(this.dir, { recursive: true, mode: 0o700 })
  }

  saveBase64(input: { readonly name?: string; readonly mimeType: string; readonly dataBase64: string }): StoredAttachment {
    const mimeType = input.mimeType.trim().toLowerCase()
    const rawName = input.name?.trim() ?? ''
    const extByName = extname(rawName).toLowerCase()
    if (mimeType === 'image/svg+xml' || extByName === '.svg') throw httpErr(400, '不支持 SVG 附件')
    const imgExt = IMAGE_MIME_EXT[mimeType]
    const isText = !imgExt && (TEXT_EXT_SET.has(extByName) || mimeType.startsWith('text/') || mimeType === 'application/json' || mimeType === 'application/xml')
    if (!imgExt && !isText) {
      throw httpErr(400, `仅支持图片 (png/jpeg/webp/gif) 与常见文本/代码文件，收到：${mimeType}`)
    }
    if (isText && SENSITIVE_BASENAME_RE.test(basename(rawName))) {
      throw httpErr(400, '安全拦截：禁止上传敏感凭据文件 (.env / 私钥)')
    }
    const cleanB64 = input.dataBase64.replace(/^data:[^;]+;base64,/, '').trim()
    const buf = Buffer.from(cleanB64, 'base64')
    if (buf.length === 0) throw httpErr(400, '附件内容为空')
    if (imgExt && buf.length > MAX_ATTACHMENT_BYTES) throw httpErr(413, '单张图片附件不能超过 8MB')
    if (isText && buf.length > MAX_TEXT_ATTACHMENT_BYTES) throw httpErr(413, '单个文本附件不能超过 512KB')
    if (isText && buf.includes(0)) throw httpErr(400, '暂不支持二进制文件（仅支持图片与常见 UTF-8 文本/代码文件）')

    const ext = imgExt ?? '.txt'
    const storedMime = imgExt ? mimeType : 'text/plain; charset=utf-8'
    const id = `att-${randomUUID().slice(0, 12)}`
    const safeName = (rawName.replace(/[^A-Za-z0-9._\-\u4e00-\u9fa5]/g, '_') || (imgExt ? `image${ext}` : 'note.txt')).slice(0, 80)
    const filePath = join(this.dir, `${id}${ext}`)
    const metaPath = join(this.dir, `${id}.json`)
    writeFileSync(filePath, buf, { mode: 0o600 })
    const meta: StoredAttachment = { id, name: safeName, mimeType: storedMime, size: buf.length, path: filePath, url: `/api/attachments/${id}` }
    writeFileSync(metaPath, JSON.stringify(meta), { mode: 0o600 })
    try { chmodSync(filePath, 0o600) } catch { /* ignore */ }
    return meta
  }

  get(id: string): StoredAttachment | undefined {
    if (!/^att-[a-f0-9-]+$/i.test(id)) return undefined
    const metaPath = join(this.dir, `${id}.json`)
    if (!existsSync(metaPath)) return undefined
    try {
      const meta = JSON.parse(readFileSync(metaPath, 'utf8')) as StoredAttachment
      if (!meta.path || !existsSync(meta.path)) return undefined
      return meta
    } catch { return undefined }
  }

  toRef(att: StoredAttachment): ThreadAttachmentRef {
    return { id: att.id, name: att.name, mimeType: att.mimeType, size: att.size, url: att.url }
  }

  readBytes(id: string): { readonly data: Buffer; readonly mimeType: string; readonly name: string } | undefined {
    const meta = this.get(id)
    if (!meta) return undefined
    const ext = extname(meta.path).toLowerCase()
    if (ext !== '.txt' && !Object.values(IMAGE_MIME_EXT).includes(ext)) return undefined
    return { data: readFileSync(meta.path), mimeType: meta.mimeType, name: meta.name }
  }
}

export function formatTextAttachmentsExcerpt(
  attachments: readonly { readonly path: string; readonly mimeType: string; readonly name: string }[],
  perFileChars = 12_000,
  totalChars = 24_000,
): string {
  const parts: string[] = []
  let remaining = totalChars
  for (const att of attachments) {
    if (att.mimeType.startsWith('image/') || remaining <= 0) continue
    try {
      const safe = String(redactValue(readFileSync(att.path, 'utf8')).value).trim()
      if (!safe) continue
      const cap = Math.min(perFileChars, remaining)
      const clipped = safe.length > cap ? `${safe.slice(0, cap)}\n…(已截断，原文共 ${safe.length} 字符)` : safe
      parts.push(`--- ${att.name} ---\n${clipped}`)
      remaining -= clipped.length
    } catch { /* ignore unreadable attachment */ }
  }
  return parts.length > 0 ? `[附带文本文件内容]\n${parts.join('\n\n')}` : ''
}

export function assertAllowedOpenPath(targetPath: string, workspaces: readonly WorkspaceDef[], stateDir: string): string {
  const abs = resolve(targetPath)
  if (!existsSync(abs) || !statSync(abs).isDirectory()) throw httpErr(400, `目标目录不存在：${targetPath}`)
  const realTarget = realpathSync(abs)
  const allowedRoots: string[] = [join(stateDir, 'worktrees')]
  for (const ws of workspaces) {
    if (existsSync(ws.repository)) allowedRoots.push(ws.repository)
  }
  for (const root of allowedRoots) {
    if (!existsSync(root)) continue
    const realRoot = realpathSync(root)
    if (realTarget === realRoot || realTarget.startsWith(realRoot + sep)) return realTarget
  }
  throw httpErr(403, '安全拦截：仅允许在外部应用中打开已注册工作区或其下属 Worktree 目录')
}

export async function openInExternalApp(input: {
  readonly app: ExternalAppTarget
  readonly targetPath: string
  readonly workspaces: readonly WorkspaceDef[]
  readonly stateDir: string
}): Promise<{ readonly ok: true; readonly app: ExternalAppTarget; readonly path: string }> {
  if (!(input.app in MAC_APP_NAMES)) throw httpErr(400, `不支持的外部应用目标：${String(input.app)}`)
  const safePath = assertAllowedOpenPath(input.targetPath, input.workspaces, input.stateDir)
  if (process.platform === 'darwin') {
    const args = input.app === 'finder' ? [safePath] : ['-a', MAC_APP_NAMES[input.app], safePath]
    await execFileAsync('open', args, { timeout: 5000 })
    return { ok: true, app: input.app, path: safePath }
  }
  const linuxBin: Record<ExternalAppTarget, string> = {
    cursor: 'cursor', vscode: 'code', zed: 'zed', terminal: 'x-terminal-emulator', ghostty: 'ghostty', finder: 'xdg-open',
  }
  await execFileAsync(linuxBin[input.app], [safePath], { timeout: 5000 })
  return { ok: true, app: input.app, path: safePath }
}
