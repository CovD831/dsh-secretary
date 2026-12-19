import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { useTimelineScrollController } from '../app/src/hooks/useDisclosureHold.ts'
import { renderSafeMarkdown } from '../app/src/lib/streaming-markdown.ts'
import { extractL1Conclusion } from '../app/src/lib/summary-cleaner.ts'
import type { TaskRecord } from '../app/src/types.ts'

interface HookState {
  slots: unknown[]
  cursor: number
  pendingLayoutEffects: Array<{ fn: () => void | (() => void); deps?: readonly unknown[] }>
  pendingEffects: Array<{ fn: () => void | (() => void); deps?: readonly unknown[] }>
  cleanups: Array<(() => void) | undefined>
}

const hookState: HookState = {
  slots: [],
  cursor: 0,
  pendingLayoutEffects: [],
  pendingEffects: [],
  cleanups: [],
}

function resetHooks() {
  for (const c of hookState.cleanups) c?.()
  hookState.slots = []
  hookState.cursor = 0
  hookState.pendingLayoutEffects = []
  hookState.pendingEffects = []
  hookState.cleanups = []
}

function depsChanged(prev?: readonly unknown[], next?: readonly unknown[]): boolean {
  if (!prev || !next) return true
  if (prev.length !== next.length) return true
  return next.some((v, i) => !Object.is(v, prev[i]))
}

const require = createRequire(import.meta.url)
const ReactMod = require('../app/node_modules/react') as {
  __CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE: { H: unknown }
}

const testDispatcher = {
  useRef: <T,>(init: T) => {
    const idx = hookState.cursor++
    if (!(idx in hookState.slots)) hookState.slots[idx] = { current: init }
    return hookState.slots[idx] as { current: T }
  },
  useState: <T,>(init: T | (() => T)) => {
    const idx = hookState.cursor++
    if (!(idx in hookState.slots)) {
      hookState.slots[idx] = typeof init === 'function' ? (init as () => T)() : init
    }
    const setState = (val: T | ((prev: T) => T)) => {
      const prev = hookState.slots[idx] as T
      hookState.slots[idx] = typeof val === 'function' ? (val as (p: T) => T)(prev) : val
    }
    return [hookState.slots[idx] as T, setState] as const
  },
  useCallback: <T extends (...args: never[]) => unknown>(fn: T, deps: readonly unknown[]) => {
    const idx = hookState.cursor++
    const prev = hookState.slots[idx] as { fn: T; deps: readonly unknown[] } | undefined
    if (!prev || depsChanged(prev.deps, deps)) {
      hookState.slots[idx] = { fn, deps }
    }
    return (hookState.slots[idx] as { fn: T }).fn
  },
  useLayoutEffect: (fn: () => void | (() => void), deps?: readonly unknown[]) => {
    const idx = hookState.cursor++
    const prev = hookState.slots[idx] as { deps?: readonly unknown[] } | undefined
    if (!prev || depsChanged(prev.deps, deps)) {
      hookState.slots[idx] = { deps }
      hookState.pendingLayoutEffects.push({ fn, deps })
    }
  },
  useEffect: (fn: () => void | (() => void), deps?: readonly unknown[]) => {
    const idx = hookState.cursor++
    const prev = hookState.slots[idx] as { deps?: readonly unknown[] } | undefined
    if (!prev || depsChanged(prev.deps, deps)) {
      hookState.slots[idx] = { deps }
      hookState.pendingEffects.push({ fn, deps })
    }
  },
  useContext: <T,>(ctx: { _currentValue: T }) => ctx._currentValue,
}

function createMockScroller(scrollHeight: number, clientHeight: number) {
  let top = 0
  let sh = scrollHeight
  let ch = clientHeight
  const el = {
    get scrollHeight() { return sh },
    set scrollHeight(v: number) { sh = v; if (top > Math.max(0, sh - ch)) top = Math.max(0, sh - ch) },
    get clientHeight() { return ch },
    set clientHeight(v: number) { ch = v },
    get scrollTop() { return top },
    set scrollTop(v: number) { top = Math.max(0, Math.min(v, Math.max(0, sh - ch))) },
    firstElementChild: null,
  }
  return el
}

function renderHook<T>(fn: () => T): T {
  const internals = ReactMod.__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE
  const prevH = internals.H
  internals.H = testDispatcher
  hookState.cursor = 0
  hookState.pendingLayoutEffects = []
  hookState.pendingEffects = []
  try {
    const res = fn()
    for (const eff of hookState.pendingLayoutEffects) {
      const cleanup = eff.fn()
      if (typeof cleanup === 'function') hookState.cleanups.push(cleanup)
    }
    for (const eff of hookState.pendingEffects) {
      const cleanup = eff.fn()
      if (typeof cleanup === 'function') hookState.cleanups.push(cleanup)
    }
    return res
  } finally {
    internals.H = prevH
  }
}

function extractCssRule(css: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const re = new RegExp(`(?:^|\\n)\\s*${escaped}\\s*\\{([^}]*)\\}`, 'm')
  return re.exec(css)?.[1] ?? ''
}

describe('w1 frontend fixes: timeline scroll, CJK bold, mobile 44px targets, cancelled conclusion', () => {
  beforeEach(() => {
    resetHooks()
  })

  afterEach(() => {
    resetHooks()
  })

  it('re-pins and scrolls to bottom when switching sessionKey or incrementing scrollNonce', () => {
    const scroller = createMockScroller(2000, 500)
    const callCtrl = (fp: string, sessionKey?: string, scrollNonce?: number) => {
      const fn = useTimelineScrollController as unknown as (
        f: string,
        k?: string,
        n?: number,
      ) => ReturnType<typeof useTimelineScrollController>
      return fn(fp, sessionKey, scrollNonce)
    }

    let ctrl = renderHook(() => {
      const c = callCtrl('t:5:m5:10', 'th-1', 0)
      c.containerRef.current = scroller as unknown as HTMLDivElement
      return c
    })
    ctrl = renderHook(() => callCtrl('t:5:m5:10', 'th-1', 0))
    expect(ctrl.containerRef.current).not.toBeNull()
    expect(ctrl.isPinnedBottom).toBe(true)
    expect(scroller.scrollTop).toBe(1500)

    // User scrolls up in th-1 -> unpins
    scroller.scrollTop = 200
    ctrl.handleScroll()
    ctrl = renderHook(() => callCtrl('t:5:m5:10', 'th-1', 0))
    expect(ctrl.isPinnedBottom).toBe(false)

    // Switch into a long thread th-2 -> must reset pin & scroll to bottom on layout
    scroller.scrollHeight = 5000
    ctrl = renderHook(() => callCtrl('t:50:m50:200', 'th-2', 0))
    ctrl = renderHook(() => callCtrl('t:50:m50:200', 'th-2', 0))
    expect(ctrl.isPinnedBottom).toBe(true)
    expect(scroller.scrollTop).toBe(4500)

    // Switch into th-3 which starts empty while loading, fires scroll, then loads 80 items
    scroller.scrollHeight = 500
    ctrl = renderHook(() => callCtrl('t:0::', 'th-3', 0))
    ctrl.handleScroll()
    scroller.scrollHeight = 4000
    ctrl = renderHook(() => callCtrl('t:80:m80:300', 'th-3', 0))
    ctrl = renderHook(() => callCtrl('t:80:m80:300', 'th-3', 0))
    expect(ctrl.isPinnedBottom).toBe(true)
    expect(scroller.scrollTop).toBe(3500)

    // User scrolls up, then sends/steers (scrollNonce 0 -> 1) -> must snap back to bottom
    scroller.scrollTop = 600
    ctrl.handleScroll()
    ctrl = renderHook(() => callCtrl('t:80:m80:300', 'th-3', 0))
    expect(ctrl.isPinnedBottom).toBe(false)

    ctrl = renderHook(() => callCtrl('t:80:m80:300', 'th-3', 1))
    ctrl = renderHook(() => callCtrl('t:80:m80:300', 'th-3', 1))
    expect(ctrl.isPinnedBottom).toBe(true)
    expect(scroller.scrollTop).toBe(3500)

    // Streaming delta after send stays pinned
    scroller.scrollHeight = 4300
    ctrl = renderHook(() => callCtrl('t:81:m81:120', 'th-3', 1))
    expect(scroller.scrollTop).toBe(3800)

    // Component wiring checks
    const timelineSrc = readFileSync(join(process.cwd(), 'app/src/components/timeline/TimelineList.tsx'), 'utf8')
    const desktopSrc = readFileSync(join(process.cwd(), 'app/src/components/DesktopSessionStage.tsx'), 'utf8')
    const mobileSrc = readFileSync(join(process.cwd(), 'app/src/components/mobile/MobileSessionScreen.tsx'), 'utf8')
    expect(timelineSrc).toContain('sessionKey')
    expect(timelineSrc).toContain('scrollNonce')
    expect(desktopSrc).toContain("sessionKey={th ? th.id : 'secretary'}")
    expect(desktopSrc).toContain('scrollNonce={scrollNonce}')
    expect(mobileSrc).toContain("sessionKey={th ? th.id : 'secretary'}")
    expect(mobileSrc).toContain('scrollNonce={scrollNonce}')
  })

  it('renders CJK punctuation adjacent bold cleanly while keeping code, URLs, and XSS sanitization intact', () => {
    expect(renderSafeMarkdown('**句号。**M0')).toContain('<strong>句号。</strong>M0')
    expect(renderSafeMarkdown('**建议下一步：**若')).toContain('<strong>建议下一步：</strong>若')
    expect(renderSafeMarkdown('**并发写串行化……替换旧事实。**这里的锁')).toContain('<strong>并发写串行化……替换旧事实。</strong>这里的锁')
    expect(renderSafeMarkdown('前文**（括号内）**后文')).toContain('前文<strong>（括号内）</strong>后文')
    expect(renderSafeMarkdown('**“引号”**后文')).toContain('<strong>“引号”</strong>后文')
    expect(renderSafeMarkdown('**100%**达成')).toContain('<strong>100%</strong>达成')
    expect(renderSafeMarkdown('**a：**b 和 **c。**d')).toContain('<strong>a：</strong>b 和 <strong>c。</strong>d')
    expect(renderSafeMarkdown('**[链接](https://example.com)**后')).toContain('<strong><a href="https://example.com"')
    expect(renderSafeMarkdown('**[链接](https://example.com)**后')).toContain('>链接</a></strong>后')
    expect(renderSafeMarkdown('**`code`：**后')).toContain('<strong><code>code</code>：</strong>后')
    expect(renderSafeMarkdown('**这是 *重点*。**M0')).toContain('<strong>这是 <em>重点</em>。</strong>M0')

    // Code blocks, inline code, bare URLs, math, globs, and XSS must stay safe/untouched
    expect(renderSafeMarkdown('`**句号。**M0`')).toBe('<p><code>**句号。**M0</code></p>\n')
    const fenced = renderSafeMarkdown('```ts\n**句号。**M0\n```')
    expect(fenced).toContain('**句号。**M0')
    expect(fenced).not.toContain('<strong>')

    const bareUrl = renderSafeMarkdown('https://example.com/**句号。**M0')
    expect(bareUrl).not.toContain('<strong>')
    expect(bareUrl).toContain('href="https://example.com/')

    const urlInsideBold = renderSafeMarkdown('**请看 https://example.com/**foo**/bar 测试。**结束')
    expect(urlInsideBold).toContain('<strong>请看 ')
    expect(urlInsideBold).toContain('测试。</strong>结束')

    expect(renderSafeMarkdown('2 * 3 * 4')).toBe('<p>2 * 3 * 4</p>\n')
    expect(renderSafeMarkdown('glob **/*.ts and **/*.tsx')).toBe('<p>glob **/*.ts and **/*.tsx</p>\n')

    const xss = renderSafeMarkdown('<script>alert(1)</script>\n\n**[bad](javascript:alert(2))。**后\n\n**<img src=x onerror=alert(1)>。**后')
    expect(xss).not.toContain('<script>')
    expect(xss).not.toContain('<img ')
    expect(xss).not.toContain('javascript:')
    expect(xss).toContain('href="#"')
  })

  it('enforces >= 44px touch targets on mobile segmented tabs and composer pills without overflow', () => {
    const css = readFileSync(join(process.cwd(), 'app/src/styles/mobile.css'), 'utf8')
    const segBtn = extractCssRule(css, '.mob-seg-btn')
    const podPill = extractCssRule(css, '.mob-pod-pill')
    const podToolbar = extractCssRule(css, '.mob-pod-toolbar')
    const podTools = extractCssRule(css, '.mob-pod-tools')

    expect(segBtn).toMatch(/min-height:\s*44px/)
    expect(podPill).toMatch(/min-height:\s*44px/)
    expect(podPill).not.toMatch(/\bheight:\s*30px/)
    expect(podToolbar).toMatch(/min-height:\s*44px/)
    expect(podTools).toMatch(/overflow-x:\s*auto/)
    expect(css).not.toMatch(/transition\s*:\s*all\b/i)
  })

  it('returns interrupted/cancelled conclusion instead of completed fallback in extractL1Conclusion', () => {
    const cancelledNoSummary: TaskRecord = {
      id: 'tk-cancel-1',
      title: '重启中断任务',
      mode: 'coding',
      status: 'cancelled',
      workDir: '/tmp',
      createdAt: '2026-12-18T00:00:00Z',
    }
    expect(extractL1Conclusion(cancelledNoSummary)).toBe('任务已中断或取消')
    expect(extractL1Conclusion(cancelledNoSummary)).not.toContain('任务已完成')

    const abortedNoSummary: TaskRecord = {
      id: 'tk-abort-1',
      title: '手动终止任务',
      mode: 'readonly',
      status: 'aborted',
      workDir: '/tmp',
      createdAt: '2026-12-18T00:00:00Z',
      delivery: { changedFiles: ['src/index.ts'] },
    }
    expect(extractL1Conclusion(abortedNoSummary)).toBe('任务已中断或取消')

    const cancelledWithErr: TaskRecord = {
      id: 'tk-cancel-2',
      title: '服务重启中断',
      mode: 'coding',
      status: 'cancelled',
      error: '服务重启导致后台任务中断 (502): {"message":"连接已断开"}',
      workDir: '/tmp',
      createdAt: '2026-12-18T00:00:00Z',
    }
    expect(extractL1Conclusion(cancelledWithErr)).toBe('上游接口异常 (502)：连接已断开')

    const completedEmpty: TaskRecord = {
      id: 'tk-done-1',
      title: '正常完成任务',
      mode: 'readonly',
      status: 'completed',
      workDir: '/tmp',
      createdAt: '2026-12-18T00:00:00Z',
    }
    expect(extractL1Conclusion(completedEmpty)).toBe('任务已完成，点击查看执行轨迹')
  })
})
