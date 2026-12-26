/** [MECH-038] 前端单调状态对账账本 + [MECH-041] 分块零重扫有界 UTF-8 行帧器与 macOS 防休眠租约红绿测试。 */
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import { WorkbenchStateLedger } from '../app/src/lib/state-ledger.ts'
import type { FeedEntry, ThreadRecord, ThreadTimelineItem } from '../app/src/types.ts'
import { attachBoundedLineReader } from '../src/runtime/cli-adapters/line-reader.ts'
import { RuntimeEventBus } from '../src/runtime/event-bus.ts'
import { HostWakeLockManager } from '../src/runtime/host-wakelock.ts'

describe('[MECH-038] WorkbenchStateLedger 单调对账', () => {
  it('慢返回 HTTP 快照不得覆盖重连后已推入的实时消息、Delta 增量、乐观发送与删除墓碑', () => {
    const ledger = new WorkbenchStateLedger()
    const tid = 'th-1'
    const fetchStartedAt = 1000

    const snapRows: ThreadTimelineItem[] = [
      { id: 'u1', kind: 'user_message', createdAt: 't1', text: 'hello' },
      { id: 'a1', kind: 'assistant_message', createdAt: 't2', text: 'hel', streaming: true },
      { id: 'tc1', kind: 'tool_call', createdAt: 't3', name: 'read', category: 'read', status: 'running' },
    ]
    const livePrevRows: ThreadTimelineItem[] = [
      { id: 'u1', kind: 'user_message', createdAt: 't1', text: 'hello' },
      { id: 'a1', kind: 'assistant_message', createdAt: 't2', text: 'hello world!', streaming: true },
      { id: 'tc1', kind: 'tool_call', createdAt: 't3', name: 'read', category: 'read', status: 'completed', outputPreview: 'ok' },
      { id: 'a2', kind: 'assistant_message', createdAt: 't4', text: 'new live item' },
    ]
    ledger.markTimelineLiveWrite(tid, 'a1', 1100)
    ledger.markTimelineLiveWrite(tid, 'tc1', 1120)
    ledger.markTimelineLiveWrite(tid, 'a2', 1150)

    const mergedTl = ledger.reconcileTimeline(tid, livePrevRows, snapRows, fetchStartedAt)
    expect(mergedTl.map(x => x.id)).toEqual(['u1', 'a1', 'tc1', 'a2'])
    expect((mergedTl[1] as { text: string }).text).toBe('hello world!')
    expect((mergedTl[2] as { status: string }).status).toBe('completed')

    // 权威快照在更晚时间点拉取，应当按服务端列表收敛掉之前未被近期写入的旧残留项
    const laterMerged = ledger.reconcileTimeline(tid, mergedTl, [snapRows[0]!], 1500)
    expect(laterMerged.map(x => x.id)).toEqual(['u1'])

    // Feed：保留乐观发送与在途实时消息，不被旧快照抹除；已被 clientMsgId 确认的条目去重；已拒绝墓碑不复活
    const prevFeed: FeedEntry[] = [
      { id: 'f-old', at: 't0', role: 'boss', kind: 'message', text: 'old' },
      { id: 'cmsg-1', at: 't1', role: 'boss', kind: 'message', text: 'pending', meta: { optimistic: true, clientMsgId: 'cmsg-1' } },
      { id: 'cmsg-confirmed', at: 't2', role: 'boss', kind: 'message', text: 'confirmed', meta: { optimistic: true, clientMsgId: 'cmsg-confirmed' } },
      { id: 'f-live', at: 't3', role: 'secretary', kind: 'message', text: 'live reply' },
    ]
    ledger.markFeedLiveWrite('f-live', 1200)
    ledger.markFeedTombstone('f-rejected', 1250)
    const snapFeed: FeedEntry[] = [
      { id: 'f-old', at: 't0', role: 'boss', kind: 'message', text: 'old' },
      { id: 'boss-srv', at: 't2', role: 'boss', kind: 'message', text: 'confirmed', meta: { clientMsgId: 'cmsg-confirmed' } },
      { id: 'f-rejected', at: 't0', role: 'boss', kind: 'message', text: 'zombie' },
    ]
    const mergedFeed = ledger.reconcileFeed(prevFeed, snapFeed, fetchStartedAt)
    expect(mergedFeed.map(e => e.id)).toEqual(['f-old', 'boss-srv', 'cmsg-1', 'f-live'])

    // Threads：新建保护与删除墓碑防复活
    const mkTh = (id: string, title: string): ThreadRecord => ({
      id, title, harness: 'pi', editMode: 'in-place', workDir: '/tmp', status: 'idle', canSteer: true, createdAt: 't0', updatedAt: 't1',
    })
    ledger.markThreadDeleted('th-del', 1200)
    ledger.markThreadMetaWrite('th-new', 1220)
    const mergedTh = ledger.reconcileThreads(
      [mkTh('th-new', 'new live')],
      [mkTh('th-del', 'deleted'), mkTh('th-keep', 'keep')],
      fetchStartedAt,
    )
    expect(mergedTh.map(t => t.id)).toEqual(['th-new', 'th-keep'])
  })
})

describe('[MECH-041] 有界 UTF-8 行帧器与宿主机防休眠租约', () => {
  it('跨块切分 3 字节/4 字节 UTF-8 字符零乱码，且单行超限触发 onOverflow 后可继续解析下一行', () => {
    const stream = new PassThrough()
    const lines: string[] = []
    const overflows: number[] = []
    const flush = attachBoundedLineReader(stream, l => lines.push(l), {
      maxLineBytes: 64,
      onOverflow: dropped => overflows.push(dropped),
    })

    const multiByte = Buffer.from('{"text":"你好世界🚀"}\r\n', 'utf8')
    // 故意逐字节拆分多字节 UTF-8 序列喂入
    for (let i = 0; i < multiByte.length; i += 2) {
      stream.write(multiByte.subarray(i, i + 2))
    }
    expect(lines).toEqual(['{"text":"你好世界🚀"}'])

    // 喂入超过 64 字节的超长无换行垃圾行，紧接着合法下一行
    stream.write(Buffer.alloc(120, 0x61))
    stream.write(Buffer.from('\n{"ok":true}\n', 'utf8'))
    expect(overflows.length).toBe(1)
    expect(overflows[0]).toBeGreaterThan(64)
    expect(lines).toEqual(['{"text":"你好世界🚀"}', '{"ok":true}'])
    flush()
  })

  it('macOS 活跃任务/租约触发 caffeinate -i -w <pid>，空闲防抖后自动释放且 close 立即清理', async () => {
    vi.useFakeTimers()
    try {
      const spawns: Array<{ cmd: string; args: string[]; proc: EventEmitter & { pid: number; kill: ReturnType<typeof vi.fn>; unref: ReturnType<typeof vi.fn> } }> = []
      const fakeSpawn = ((cmd: string, args: readonly string[]) => {
        const proc = Object.assign(new EventEmitter(), {
          pid: 42000 + spawns.length,
          kill: vi.fn(() => { proc.emit('exit', 0, 'SIGTERM'); return true }),
          unref: vi.fn(),
        })
        spawns.push({ cmd, args: [...args], proc })
        return proc as unknown as ReturnType<typeof import('node:child_process').spawn>
      }) as unknown as typeof import('node:child_process').spawn

      let busy = false
      const bus = new RuntimeEventBus()
      const mgr = new HostWakeLockManager({
        platform: 'darwin',
        binaryPath: '/usr/bin/caffeinate',
        hostPid: 98765,
        releaseDebounceMs: 1000,
        existsImpl: () => true,
        isHostBusy: () => busy,
        spawnImpl: fakeSpawn,
      })
      const unsub = mgr.attachBus(bus)
      expect(mgr.getStatus()).toMatchObject({ supported: true, active: false, leaseCount: 0 })

      busy = true
      bus.emit('task.started', { id: 'tk-1' })
      expect(spawns).toHaveLength(1)
      expect(spawns[0]!.cmd).toBe('/usr/bin/caffeinate')
      expect(spawns[0]!.args).toEqual(['-i', '-w', '98765'])
      expect(mgr.getStatus().active).toBe(true)

      // 租约叠加大忙态不重复 spawn
      const releaseLease = mgr.acquireLease('side-chat:1')
      expect(spawns).toHaveLength(1)

      // 任务结束但租约仍在，不得释放
      busy = false
      bus.emit('task.completed', { id: 'tk-1' })
      await vi.advanceTimersByTimeAsync(1200)
      expect(spawns[0]!.proc.kill).not.toHaveBeenCalled()

      // 释放租约并在防抖期内重新拉起也不重复 spawn
      releaseLease()
      await vi.advanceTimersByTimeAsync(500)
      expect(spawns[0]!.proc.kill).not.toHaveBeenCalled()
      busy = true
      bus.emit('chat.started', { attemptId: 'att-1' })
      await vi.advanceTimersByTimeAsync(1200)
      expect(spawns).toHaveLength(1)
      expect(spawns[0]!.proc.kill).not.toHaveBeenCalled()

      // 全空闲超过防抖期后自动 SIGTERM 释放
      busy = false
      bus.emit('chat.done', { attemptId: 'att-1' })
      await vi.advanceTimersByTimeAsync(1100)
      expect(spawns[0]!.proc.kill).toHaveBeenCalledWith('SIGTERM')
      expect(mgr.getStatus().active).toBe(false)

      // 再次触发并通过 close() 立即清理
      const rel2 = mgr.acquireLease('manual')
      expect(spawns).toHaveLength(2)
      unsub()
      await mgr.close()
      rel2()
      expect(spawns[1]!.proc.kill).toHaveBeenCalledWith('SIGTERM')
    } finally {
      vi.useRealTimers()
    }
  })
})
