/** 受控工作区文件树、安全读写/媒体预览与移动端 Git 状态/暂存/提交原语。 */
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  closeSync, existsSync, lstatSync, openSync, readdirSync, readFileSync,
  readSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const httpErr = (statusCode: number, msg: string) => Object.assign(new Error(msg), { statusCode })
const SENSITIVE_RE = /(?:^|\/)(?:\.env(?:\..+|rc)?|\.ssh|\.aws|\.dsh|\.pi|id_(?:rsa|ed25519|ecdsa)|vault\.(?:key|enc)|byok-providers\.json)(?=$|\/)/i
const MAX_TREE_ENTRIES = 300
const MAX_TEXT_READ_BYTES = 256 * 1024
const MAX_TEXT_WRITE_BYTES = 512 * 1024
const MAX_RAW_BYTES = 16 * 1024 * 1024
const MAX_IMAGE_DATA_URL_BYTES = 2 * 1024 * 1024
const MAX_MEDIA_B64_BYTES = 8 * 1024 * 1024

const MEDIA_EXT: Readonly<Record<string, { readonly kind: 'image' | 'video' | 'audio'; readonly mimeType: string }>> = {
  '.png': { kind: 'image', mimeType: 'image/png' }, '.jpg': { kind: 'image', mimeType: 'image/jpeg' },
  '.jpeg': { kind: 'image', mimeType: 'image/jpeg' }, '.webp': { kind: 'image', mimeType: 'image/webp' },
  '.gif': { kind: 'image', mimeType: 'image/gif' }, '.svg': { kind: 'image', mimeType: 'image/svg+xml' },
  '.mp4': { kind: 'video', mimeType: 'video/mp4' }, '.webm': { kind: 'video', mimeType: 'video/webm' },
  '.mov': { kind: 'video', mimeType: 'video/quicktime' }, '.mp3': { kind: 'audio', mimeType: 'audio/mpeg' },
  '.wav': { kind: 'audio', mimeType: 'audio/wav' }, '.m4a': { kind: 'audio', mimeType: 'audio/mp4' },
  '.ogg': { kind: 'audio', mimeType: 'audio/ogg' },
}

export interface WorkspaceTreeEntry { readonly name: string; readonly path: string; readonly kind: 'dir' | 'file'; readonly size: number; readonly mtimeMs: number }
export interface WorkspaceFileReadResult {
  readonly path: string; readonly name: string; readonly size: number
  readonly kind: 'text' | 'image' | 'video' | 'audio' | 'binary'
  readonly mimeType: string; readonly content?: string; readonly truncated?: boolean; readonly dataUrl?: string
}
export interface WorkspaceGitFile { readonly path: string; readonly indexStatus: string; readonly worktreeStatus: string; readonly staged: boolean }
export interface WorkspaceGitStatus { readonly isGit: boolean; readonly branch: string | null; readonly ahead: number; readonly behind: number; readonly files: readonly WorkspaceGitFile[] }

function assertRealInside(realRoot: string, target: string): string {
  let real: string
  try { real = realpathSync(target) } catch { throw httpErr(403, '禁止访问无效或越界符号链接') }
  if (real !== realRoot && !real.startsWith(realRoot + sep)) throw httpErr(403, '禁止访问工作区外符号链接目标')
  const rel = relative(realRoot, real).replace(/\\/g, '/')
  if (rel && (rel.split('/').some(s => s.toLowerCase() === '.git') || SENSITIVE_RE.test(rel))) {
    throw httpErr(403, '禁止访问敏感或受保护路径')
  }
  return real
}

export function resolveSafeWorkspacePath(
  workDir: string,
  relPath: string,
  opts?: { readonly allowRoot?: boolean; readonly forWrite?: boolean; readonly allowMissing?: boolean },
): { readonly realRoot: string; readonly candidate: string; readonly relPath: string } {
  if (!workDir || !existsSync(workDir)) throw httpErr(404, '工作区目录不存在')
  const realRoot = realpathSync(workDir)
  if (relPath.includes('\0') || isAbsolute(relPath) || /^[A-Za-z]:/.test(relPath) || relPath.startsWith('/')) {
    throw httpErr(403, '禁止访问非法或绝对路径')
  }
  const rawSegs = relPath.replace(/\\/g, '/').split('/')
  if (rawSegs.some(s => s === '..' || s.startsWith('-') || s.toLowerCase() === '.git')) {
    throw httpErr(403, '禁止路径穿越、参数注入或访问 .git 目录')
  }
  const segs = rawSegs.filter(s => s !== '' && s !== '.')
  if (segs.length === 0) {
    if (opts?.allowRoot) return { realRoot, candidate: realRoot, relPath: '' }
    throw httpErr(400, '缺少文件路径')
  }
  const cleanRel = segs.join('/')
  if (SENSITIVE_RE.test(cleanRel)) throw httpErr(403, '禁止访问敏感凭据或配置路径')
  const candidate = resolve(realRoot, cleanRel)
  if (candidate !== realRoot && !candidate.startsWith(realRoot + sep)) throw httpErr(403, '禁止路径穿越出工作区')

  if (opts?.forWrite) {
    const parent = dirname(candidate)
    if (!existsSync(parent)) throw httpErr(400, '目标父目录不存在')
    assertRealInside(realRoot, parent)
    try {
      if (lstatSync(candidate).isSymbolicLink()) throw httpErr(403, '禁止通过符号链接写入文件')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    }
    return { realRoot, candidate, relPath: cleanRel }
  }

  if (opts?.allowMissing) {
    let probe = candidate
    while (probe !== realRoot && !existsSync(probe)) probe = dirname(probe)
    assertRealInside(realRoot, probe)
    try {
      lstatSync(candidate)
      assertRealInside(realRoot, candidate)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    }
    return { realRoot, candidate, relPath: cleanRel }
  }

  try { lstatSync(candidate) } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') throw httpErr(404, `文件或目录不存在: ${cleanRel}`)
    throw err
  }
  return { realRoot, candidate: assertRealInside(realRoot, candidate), relPath: cleanRel }
}

export function listWorkspaceTree(workDir: string, relDir = ''): { readonly dir: string; readonly entries: readonly WorkspaceTreeEntry[]; readonly truncated: boolean } {
  const { realRoot, candidate, relPath } = resolveSafeWorkspacePath(workDir, relDir, { allowRoot: true })
  if (!statSync(candidate).isDirectory()) throw httpErr(400, '目标路径不是目录')
  const raw = readdirSync(candidate, { withFileTypes: true })
  const out: WorkspaceTreeEntry[] = []
  for (const ent of raw) {
    if (ent.name.toLowerCase() === '.git') continue
    const entryRel = relPath ? `${relPath}/${ent.name}` : ent.name
    if (SENSITIVE_RE.test(entryRel)) continue
    const full = join(candidate, ent.name)
    try {
      const real = assertRealInside(realRoot, full)
      const st = statSync(real)
      if (!st.isDirectory() && !st.isFile()) continue
      out.push({ name: ent.name, path: entryRel, kind: st.isDirectory() ? 'dir' : 'file', size: st.isDirectory() ? 0 : st.size, mtimeMs: st.mtimeMs })
    } catch { /* 跳过失效或越界符号链接 */ }
  }
  out.sort((a, b) => (a.kind !== b.kind ? (a.kind === 'dir' ? -1 : 1) : a.name.localeCompare(b.name)))
  return { dir: relPath, entries: out.slice(0, MAX_TREE_ENTRIES), truncated: out.length > MAX_TREE_ENTRIES }
}

function readHeadBytes(filePath: string, maxBytes: number): Buffer {
  const fd = openSync(filePath, 'r')
  try {
    const buf = Buffer.allocUnsafe(maxBytes)
    const n = readSync(fd, buf, 0, maxBytes, 0)
    return buf.subarray(0, n)
  } finally { closeSync(fd) }
}

export function readWorkspaceFile(workDir: string, relPath: string, opts?: { readonly includeBase64?: boolean }): WorkspaceFileReadResult {
  const { candidate, relPath: cleanRel } = resolveSafeWorkspacePath(workDir, relPath)
  const st = statSync(candidate)
  if (!st.isFile()) throw httpErr(400, '目标路径不是文件')
  const name = basename(cleanRel), media = MEDIA_EXT[extname(cleanRel).toLowerCase()]
  if (media) {
    const allowB64 = (media.kind === 'image' && st.size <= MAX_IMAGE_DATA_URL_BYTES)
      || ((media.kind === 'audio' || media.kind === 'video') && Boolean(opts?.includeBase64) && st.size <= MAX_MEDIA_B64_BYTES)
    const dataUrl = allowB64 ? `data:${media.mimeType};base64,${readFileSync(candidate).toString('base64')}` : undefined
    return { path: cleanRel, name, size: st.size, kind: media.kind, mimeType: media.mimeType, ...(dataUrl ? { dataUrl } : {}) }
  }
  const head = readHeadBytes(candidate, Math.min(st.size, MAX_TEXT_READ_BYTES))
  if (head.subarray(0, 8192).includes(0)) return { path: cleanRel, name, size: st.size, kind: 'binary', mimeType: 'application/octet-stream' }
  return { path: cleanRel, name, size: st.size, kind: 'text', mimeType: 'text/plain', content: head.toString('utf8'), truncated: st.size > MAX_TEXT_READ_BYTES }
}

export function readWorkspaceFileRaw(workDir: string, relPath: string): { readonly data: Buffer; readonly mimeType: string; readonly size: number; readonly name: string } {
  const { candidate, relPath: cleanRel } = resolveSafeWorkspacePath(workDir, relPath)
  const st = statSync(candidate)
  if (!st.isFile()) throw httpErr(400, '目标路径不是文件')
  if (st.size > MAX_RAW_BYTES) throw httpErr(413, '文件超过 16MB 直传限制')
  const data = readFileSync(candidate), media = MEDIA_EXT[extname(cleanRel).toLowerCase()]
  const mimeType = media?.mimeType ?? (data.subarray(0, 8192).includes(0) ? 'application/octet-stream' : 'text/plain; charset=utf-8')
  return { data, mimeType, size: st.size, name: basename(cleanRel) }
}

export function writeWorkspaceTextFile(workDir: string, relPath: string, content: string): { readonly ok: true; readonly path: string; readonly size: number } {
  const size = Buffer.byteLength(content, 'utf8')
  if (size > MAX_TEXT_WRITE_BYTES) throw httpErr(413, '文本保存内容超出 512KB 限制')
  const { candidate, relPath: cleanRel } = resolveSafeWorkspacePath(workDir, relPath, { forWrite: true })
  if (existsSync(candidate) && statSync(candidate).isDirectory()) throw httpErr(400, '不能覆盖写入目录')
  const tmp = join(dirname(candidate), `.dsh-tmp-${randomUUID().slice(0, 8)}`)
  try {
    writeFileSync(tmp, content, 'utf8')
    renameSync(tmp, candidate)
  } catch (err) {
    try { unlinkSync(tmp) } catch { /* ignore */ }
    throw err
  }
  return { ok: true, path: cleanRel, size }
}

async function runGit(workDir: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', [...args], {
    cwd: workDir, encoding: 'utf8', timeout: 10_000, maxBuffer: 4 * 1024 * 1024, env: { ...process.env, GIT_LITERAL_PATHSPECS: '1' },
  })
  return stdout
}

function parseBranchHeader(line: string): { readonly branch: string | null; readonly ahead: number; readonly behind: number } {
  const raw = line.slice(3).trim()
  if (!raw || raw.startsWith('HEAD (no branch)')) return { branch: 'HEAD', ahead: 0, behind: 0 }
  if (raw.startsWith('No commits yet on ')) return { branch: raw.slice('No commits yet on '.length).trim() || null, ahead: 0, behind: 0 }
  const ahead = Number(/ahead (\d+)/.exec(raw)?.[1] ?? 0)
  const behind = Number(/behind (\d+)/.exec(raw)?.[1] ?? 0)
  const branch = raw.split('...')[0]?.replace(/\s+\[.*\]$/, '').trim() || null
  return { branch, ahead, behind }
}

export async function getWorkspaceGitStatus(workDir: string): Promise<WorkspaceGitStatus> {
  if (!workDir || !existsSync(workDir)) return { isGit: false, branch: null, ahead: 0, behind: 0, files: [] }
  let stdout: string
  try { stdout = await runGit(workDir, ['-c', 'core.quotepath=false', 'status', '--porcelain=v1', '-b']) } catch {
    return { isGit: false, branch: null, ahead: 0, behind: 0, files: [] }
  }
  const lines = stdout.split(/\r?\n/).filter(Boolean)
  const head = lines[0]?.startsWith('## ') ? parseBranchHeader(lines[0]) : { branch: null, ahead: 0, behind: 0 }
  const files: WorkspaceGitFile[] = []
  for (const line of lines.slice(lines[0]?.startsWith('## ') ? 1 : 0)) {
    if (line.length < 4) continue
    const indexStatus = line[0]!, worktreeStatus = line[1]!
    const rawPath = line.slice(3)
    const path = (rawPath.includes(' -> ') ? rawPath.split(' -> ').pop()! : rawPath).replace(/^"(.*)"$/, '$1')
    if (!path || SENSITIVE_RE.test(path)) continue
    files.push({ path, indexStatus, worktreeStatus, staged: indexStatus !== ' ' && indexStatus !== '?' })
  }
  return { isGit: true, ...head, files }
}

export async function stageWorkspaceGitFiles(
  workDir: string,
  input: { readonly paths?: readonly string[]; readonly all?: boolean; readonly action: 'stage' | 'unstage' },
): Promise<WorkspaceGitStatus> {
  if (input.action !== 'stage' && input.action !== 'unstage') throw httpErr(400, 'action 仅支持 stage 或 unstage')
  const safePaths = (input.paths ?? []).map(p => resolveSafeWorkspacePath(workDir, p, { allowMissing: true }).relPath)
  if (!input.all && safePaths.length === 0) throw httpErr(400, '请选择要暂存或取消暂存的文件')
  if (input.action === 'stage') {
    await runGit(workDir, input.all ? ['add', '-A'] : ['add', '--', ...safePaths])
  } else {
    const hasHead = await runGit(workDir, ['rev-parse', '--verify', 'HEAD']).then(() => true, () => false)
    if (hasHead) await runGit(workDir, input.all ? ['reset', 'HEAD'] : ['reset', 'HEAD', '--', ...safePaths])
    else await runGit(workDir, input.all ? ['rm', '--cached', '-r', '-f', '--ignore-unmatch', '.'] : ['rm', '--cached', '--ignore-unmatch', '--', ...safePaths])
  }
  return getWorkspaceGitStatus(workDir)
}

export async function commitWorkspaceGit(
  workDir: string,
  input: { readonly message: string; readonly stageAll?: boolean },
): Promise<{ readonly ok: true; readonly commitHash: string; readonly branch: string | null; readonly status: WorkspaceGitStatus }> {
  const msg = typeof input.message === 'string' ? input.message.trim() : ''
  if (!msg || msg.length > 500) throw httpErr(400, 'Commit 说明需为 1–500 个字符')
  if (input.stageAll) await runGit(workDir, ['add', '-A'])
  try { await runGit(workDir, ['commit', '-m', msg]) } catch (err) {
    const rec = err as { message?: string; stdout?: string; stderr?: string }
    const detail = `${rec.stderr ?? ''}\n${rec.stdout ?? ''}\n${rec.message ?? String(err)}`.trim()
    if (/nothing to commit|no changes added/i.test(detail)) throw httpErr(400, '当前没有已暂存的变更可提交')
    throw httpErr(400, `Git 提交失败：${detail.split(/\r?\n/)[0]}`)
  }
  const commitHash = (await runGit(workDir, ['rev-parse', '--short', 'HEAD'])).trim()
  const status = await getWorkspaceGitStatus(workDir)
  return { ok: true, commitHash, branch: status.branch, status }
}
