/** 秘书任务查询脱敏、活跃主题读取与有界 JSON 负载格式化辅助。 */
import { listMemoryPages } from '../memory/index.ts'
import { redactValue } from '../spine/redact.ts'
import type { TaskRecord } from './worker-guard.ts'

const MAX_TASK_STATUS_BYTES = 4096
const MAX_FULL_PATCH_CHARS = 24_000

export function countPatchLines(patch: string): { addedLines: number; removedLines: number } {
  let addedLines = 0
  let removedLines = 0
  for (const line of patch.split(/\r?\n/)) {
    if (line.startsWith('+') && !line.startsWith('+++')) addedLines += 1
    else if (line.startsWith('-') && !line.startsWith('---')) removedLines += 1
  }
  return { addedLines, removedLines }
}

export const clipStr = (s: string | undefined, max: number): string | undefined =>
  !s || s.length <= max ? s : `${s.slice(0, max)}…[truncated]`

export const clipHeadTailStr = (s: string, max: number): string => {
  if (s.length <= max) return s
  const head = Math.floor(max * 0.45)
  const tail = Math.max(200, max - head - 48)
  return `${s.slice(0, head)}\n…[omitted ${s.length - head - tail} chars]…\n${s.slice(-tail)}`
}

export const scrubStr = (s: string | undefined): string | undefined =>
  s === undefined ? undefined : String(redactValue(s).value)

export function scrubFullTaskRecord(rec: TaskRecord): TaskRecord {
  return {
    ...rec,
    prompt: scrubStr(rec.prompt) ?? '',
    ...(rec.prepareOutput !== undefined ? { prepareOutput: scrubStr(rec.prepareOutput) } : {}),
    ...(rec.error !== undefined ? { error: scrubStr(rec.error) } : {}),
    ...(rec.delivery ? {
      delivery: {
        ...rec.delivery,
        summary: scrubStr(rec.delivery.summary) ?? '',
        patches: rec.delivery.patches.map(p => ({ ...p, patch: scrubStr(p.patch) ?? '' })),
        verifyResults: rec.delivery.verifyResults.map(v => ({ ...v, outputTail: scrubStr(v.outputTail) ?? '' })),
      },
    } : {}),
  }
}

export function formatTaskDetailPayload(
  rec: TaskRecord | undefined,
  includeFullPatch?: boolean,
): { text: string; details: readonly unknown[] } {
  if (!rec) return { text: '[]', details: [] }
  const scrubbed = scrubFullTaskRecord(rec)
  if (includeFullPatch) {
    let candidate = scrubbed
    let json = JSON.stringify([candidate])
    if (json.length > MAX_FULL_PATCH_CHARS && candidate.delivery) {
      const perPatchBudget = Math.max(1000, Math.floor((MAX_FULL_PATCH_CHARS - 4000) / Math.max(1, candidate.delivery.patches.length)))
      candidate = {
        ...candidate,
        ...(candidate.prepareOutput !== undefined ? { prepareOutput: clipStr(candidate.prepareOutput, 2000) } : {}),
        delivery: {
          ...candidate.delivery,
          summary: clipStr(candidate.delivery.summary, 2000) ?? '',
          patches: candidate.delivery.patches.map(p => ({ ...p, patch: clipHeadTailStr(p.patch, perPatchBudget) })),
        },
      }
      json = JSON.stringify([candidate])
    }
    if (json.length > MAX_FULL_PATCH_CHARS) json = `${json.slice(0, MAX_FULL_PATCH_CHARS - 20)}…[truncated]`
    return { text: json, details: [candidate] }
  }
  const fullJson = JSON.stringify([scrubbed])
  if (Buffer.byteLength(fullJson, 'utf8') <= MAX_TASK_STATUS_BYTES) return { text: fullJson, details: [scrubbed] }
  const patches = rec.delivery?.patches ?? []
  const files = patches.map(p => ({ path: p.path, bytes: Buffer.byteLength(p.patch, 'utf8'), ...countPatchLines(p.patch) }))
  const totals = {
    fileCount: patches.length,
    addedLines: files.reduce((s, f) => s + f.addedLines, 0),
    removedLines: files.reduce((s, f) => s + f.removedLines, 0),
    hint: '补丁已折叠；传 includeFullPatch=true 查看完整补丁',
  }
  for (const [sumMax, fieldMax, tailMax, maxFiles, maxVerify] of [[900, 350, 180, 12, 8], [250, 140, 80, 6, 4], [100, 80, 40, 3, 2]] as const) {
    const slimDelivery = rec.delivery ? {
      ...rec.delivery,
      patches: [],
      patchStats: { ...totals, files: files.slice(0, maxFiles) },
      changedFiles: rec.delivery.changedFiles.slice(0, maxFiles),
      summary: clipStr(rec.delivery.summary, sumMax) ?? '',
      verifyResults: rec.delivery.verifyResults.slice(0, maxVerify).map(v => ({
        ...v,
        outputTail: clipStr(scrubStr(v.outputTail), tailMax) ?? '',
      })),
    } : undefined
    const candidate = {
      ...scrubbed,
      prompt: clipStr(rec.prompt, fieldMax) ?? '',
      ...(scrubbed.prepareOutput !== undefined ? { prepareOutput: clipStr(scrubbed.prepareOutput, fieldMax) } : {}),
      ...(scrubbed.error !== undefined ? { error: clipStr(scrubbed.error, fieldMax) } : {}),
      ...(slimDelivery ? { delivery: slimDelivery } : {}),
    }
    const json = JSON.stringify([candidate])
    if (Buffer.byteLength(json, 'utf8') <= MAX_TASK_STATUS_BYTES) return { text: json, details: [candidate] }
  }
  const minimal = {
    id: rec.id,
    title: clipStr(rec.title, 120),
    mode: rec.mode,
    status: rec.status,
    workDir: rec.workDir,
    editMode: rec.editMode,
    createdAt: rec.createdAt,
    truncated: true,
  }
  return { text: JSON.stringify([minimal]), details: [minimal] }
}

export async function collectActiveTopics(memoryDir: string, layer: 'm2' | 'm3', wsKey?: string): Promise<Array<{ topicKey: string; statement: string }>> {
  const pages = await listMemoryPages(memoryDir, [layer]).catch(() => [])
  const seen = new Set<string>(), out: Array<{ topicKey: string; statement: string }> = []
  for (const p of pages) {
    if (p.page.layer !== layer) continue
    for (const e of p.page.entries) {
      const tk = e.topicKey?.trim()
      if (e.invalidatedBy || !tk || (layer === 'm3' && wsKey && e.scope !== `workspace:${wsKey}`)) continue
      const sig = `${tk}\0${e.statement}`
      if (seen.has(sig)) continue
      seen.add(sig)
      out.push({ topicKey: tk, statement: e.statement })
    }
  }
  return out
}
