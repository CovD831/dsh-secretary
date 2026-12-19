/** 总秘同轮先声夺人（Preamble）检测纯函数：判断工具调用前是否已输出有效安抚短句。 */

interface SessionTextBlock {
  readonly type?: unknown
  readonly text?: unknown
}

interface SessionBranchEntry {
  readonly type?: unknown
  readonly message?: {
    readonly role?: unknown
    readonly content?: unknown
  }
}

/**
 * 检查当前分支最近一条 assistant 消息中是否已包含足够长度的非空白文本。
 * 用于在后台派发工具返回时决定是否附带 `terminate: true` 同轮收口。
 */
export function hasAssistantPreamble(ctx: unknown, minNonSpaceChars = 4): boolean {
  try {
    const branch = (ctx as { sessionManager?: { getBranch?: () => unknown } })?.sessionManager?.getBranch?.()
    if (!Array.isArray(branch)) return false
    for (let i = branch.length - 1; i >= 0; i--) {
      const entry = branch[i] as SessionBranchEntry | undefined
      if (entry?.type !== 'message' || entry.message?.role !== 'assistant') continue
      const content = entry.message.content
      if (!Array.isArray(content)) return false
      const text = content
        .map(b => (b && typeof b === 'object' && (b as SessionTextBlock).type === 'text' ? String((b as SessionTextBlock).text ?? '') : ''))
        .join('')
      return text.replace(/\s+/g, '').length >= minNonSpaceChars
    }
    return false
  } catch {
    return false
  }
}
