/** Pi 直连驱动的参数摘要、输出预览与附件上下文格式纯函数（拆分自 pi-driver.ts）。 */
import { formatTextAttachmentsExcerpt } from '../workspace-files.ts'
import type { DirectTurnInput } from './types.ts'

export const isRec = (v: unknown): v is Record<string, unknown> => Boolean(v && typeof v === 'object' && !Array.isArray(v))

export function summarizeToolArgs(args: unknown): string | undefined {
  if (!isRec(args)) return undefined
  for (const k of ['command', 'cmd', 'path', 'file_path', 'pattern', 'query', 'url']) {
    if (typeof args[k] === 'string' && args[k].trim()) return args[k].trim().slice(0, 140)
  }
  return undefined
}

export function previewText(val: unknown, max = 600): string | undefined {
  if (typeof val === 'string') return val.trim().slice(0, max) || undefined
  if (!isRec(val)) return undefined
  if (Array.isArray(val.content)) {
    const joined = val.content.map(c => (isRec(c) && typeof c.text === 'string' ? c.text : '')).filter(Boolean).join('\n').trim()
    if (joined) return joined.slice(0, max)
  }
  try { return JSON.stringify(val).slice(0, max) } catch { return undefined }
}

export function formatPromptWithFiles(input: DirectTurnInput): string {
  const head = input.files?.length ? `相关文件上下文：\n${input.files.map(f => `- ${f}`).join('\n')}\n\n` : ''
  const excerpt = formatTextAttachmentsExcerpt(input.attachments ?? [])
  return `${head}${excerpt ? `${excerpt}\n\n` : ''}${input.prompt}`
}
