// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const req = createRequire(join(process.cwd(), 'app', 'package.json'))
const React = req('react') as {
  createElement: (...args: unknown[]) => unknown
  act: (fn: () => void | Promise<void>) => Promise<void>
}
const ReactDOMClient = req('react-dom/client') as {
  createRoot: (el: Element) => { render: (node: unknown) => void; unmount: () => void }
}
const loadMod = <T = Record<string, unknown>>(rel: string): Promise<T> =>
  import(/* @vite-ignore */ join(process.cwd(), rel)) as Promise<T>

const cleanups: Array<() => void | Promise<void>> = []

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})

afterEach(async () => {
  vi.restoreAllMocks()
  while (cleanups.length) await cleanups.pop()!()
})

async function mountEl(el: unknown) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = ReactDOMClient.createRoot(host)
  await React.act(async () => { root.render(el) })
  cleanups.push(async () => { await React.act(async () => { root.unmount() }); host.remove() })
  return { host, root }
}

async function clickEl(el: Element | null) {
  expect(el).not.toBeNull()
  await React.act(async () => {
    el!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
  })
}

const FORBIDDEN = ['总秘频道已就绪', 'Guard / Playbook', 'M1–M6', 'empty-ws-card', '进度在右侧工坊可见']

describe('v8.1 Mira EmptyStageCards & TimelineList', () => {
  it('renders secretary mode cards, preserves empty-stage copy, and separates send vs edit clicks', async () => {
    const { TimelineList } = await loadMod<{ TimelineList: unknown }>('app/src/components/timeline/TimelineList.tsx')
    const onStarterPick = vi.fn()
    const onStarterSend = vi.fn()
    const { host } = await mountEl(React.createElement(TimelineList, {
      mode: 'secretary', items: [], feed: [], secretaryStreamText: '', secretaryTools: [],
      onStarterPick, onStarterSend,
    }))

    expect(host.querySelector('.empty-stage h2')?.textContent).toBe('有什么想推进的？')
    expect(host.querySelector('.empty-stage p')?.textContent).toBe('直接说目标，总秘自动派发工位，完工主动向你汇报。')
    for (const s of FORBIDDEN) expect(host.textContent).not.toContain(s)

    const list = host.querySelector('.starter-grid.starter-card-list')
    expect(list).not.toBeNull()
    expect(list!.querySelectorAll('.starter-card').length).toBe(3)
    expect(host.querySelectorAll('button button').length).toBe(0)

    expect(host.querySelector('[data-testid="starter-run-repo-map"] .starter-card-ico.is-sage')).not.toBeNull()
    expect(host.querySelector('[data-testid="starter-run-recent-audit"] .starter-card-ico.is-brass')).not.toBeNull()
    expect(host.querySelector('[data-testid="starter-run-parallel-dispatch"] .starter-card-ico.is-slate')).not.toBeNull()
    expect(host.querySelector('[data-testid="starter-run-parallel-dispatch"] .starter-card-mode')?.textContent).toBe('先编辑')
    expect(host.querySelector('[data-testid="starter-edit-parallel-dispatch"]')).toBeNull()

    await clickEl(host.querySelector('[data-testid="starter-run-repo-map"]'))
    expect(onStarterSend).toHaveBeenCalledTimes(1)
    expect(onStarterSend).toHaveBeenCalledWith('先只读梳理当前项目的核心目录、入口与数据流，用简洁要点汇报。')
    expect(onStarterPick).not.toHaveBeenCalled()

    await clickEl(host.querySelector('[data-testid="starter-edit-repo-map"]'))
    expect(onStarterPick).toHaveBeenCalledTimes(1)
    expect(onStarterPick).toHaveBeenCalledWith('先只读梳理当前项目的核心目录、入口与数据流，用简洁要点汇报。')
    expect(onStarterSend).toHaveBeenCalledTimes(1)

    await clickEl(host.querySelector('[data-testid="starter-run-parallel-dispatch"]'))
    expect(onStarterPick).toHaveBeenCalledTimes(2)
    expect(onStarterPick).toHaveBeenLastCalledWith('帮我拆解并派发以下开发任务，完工并跑通验证后再汇报：')
    expect(onStarterSend).toHaveBeenCalledTimes(1)
  })

  it('renders thread mode cards and falls back to onStarterPick when onStarterSend is omitted', async () => {
    const { TimelineList } = await loadMod<{ TimelineList: unknown }>('app/src/components/timeline/TimelineList.tsx')
    const onStarterPick = vi.fn()
    const { host } = await mountEl(React.createElement(TimelineList, {
      mode: 'thread', items: [], feed: [], secretaryStreamText: '', secretaryTools: [],
      onStarterPick,
    }))

    expect(host.querySelector('.empty-stage h2')?.textContent).toBe('开始这段对话')
    expect(host.querySelector('.empty-stage p')?.textContent).toBe('首条消息自动命名会话，支持 @ 引用文件、贴图与 / 命令。')
    expect(host.querySelectorAll('.starter-card').length).toBe(3)
    expect(host.querySelectorAll('button button').length).toBe(0)

    expect(host.querySelector('[data-testid="starter-run-plan-first"] .starter-card-ico.is-sage')).not.toBeNull()
    expect(host.querySelector('[data-testid="starter-run-fix-error"] .starter-card-ico.is-brass')).not.toBeNull()
    expect(host.querySelector('[data-testid="starter-run-self-review"] .starter-card-ico.is-slate')).not.toBeNull()
    expect(host.querySelector('[data-testid="starter-edit-plan-first"]')).toBeNull()
    expect(host.querySelector('[data-testid="starter-edit-fix-error"]')).toBeNull()
    expect(host.querySelector('[data-testid="starter-edit-self-review"]')).not.toBeNull()

    await clickEl(host.querySelector('[data-testid="starter-run-self-review"]'))
    expect(onStarterPick).toHaveBeenCalledWith('只读检查当前工作区的未提交改动，核对边界条件、潜在回归与守卫项。')

    await clickEl(host.querySelector('[data-testid="starter-run-fix-error"]'))
    expect(onStarterPick).toHaveBeenLastCalledWith('定位下面这个报错的根因，先补可复现单测再做最小修复：\n')
  })

  it('enforces line caps, comment ratio, zero inline styles, and CSS hygiene', () => {
    const checkTsx = (rel: string, cap: number) => {
      const src = readFileSync(join(process.cwd(), rel), 'utf8')
      const nonEmpty = src.split(/\r?\n/).filter(l => l.trim().length > 0)
      expect(nonEmpty.length, `${rel} non-empty lines`).toBeLessThanOrEqual(cap)
      const comments = nonEmpty.filter(l => /^\s*(\/\/|\/\*|\*)/.test(l)).length
      expect(comments / nonEmpty.length, `${rel} comment ratio`).toBeLessThanOrEqual(0.15)
      expect(src, `${rel} inline style`).not.toMatch(/style\s*=|style=\{\{|cssText/)
      expect(src, `${rel} hex color`).not.toMatch(/#[0-9a-fA-F]{3,8}\b/)
    }
    checkTsx('app/src/components/timeline/EmptyStageCards.tsx', 165)
    checkTsx('app/src/components/timeline/TimelineList.tsx', 235)

    const css = readFileSync(join(process.cwd(), 'app/src/styles/orca-parity.css'), 'utf8')
    expect(css).toContain('.starter-grid.starter-card-list')
    expect(css).toContain('@media (max-width: 639px)')
    expect(css).not.toMatch(/#[0-9a-fA-F]{3,8}\b/)
    expect(css).not.toMatch(/transition\s*:\s*all\b/i)
    expect(css).not.toMatch(/text-shadow\s*:/i)
  })
})
