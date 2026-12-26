import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  buildEgoAccountSpaceName,
  buildEgoBrowserWorkerTools,
  cleanupEgoTaskSpaces,
  EGO_RESULT_MARKER,
  EgoAccountRegistry,
  EgoBrowserRunner,
  type EgoRunScriptFn,
} from '../src/runtime/ego-browser/index.ts'
import { createBackendApp } from '../src/server/app.ts'

const dirs: string[] = []
const closeFns: Array<() => Promise<void> | void> = []

function makeTmpDir(prefix = 'v811-ego-'): string {
  const d = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(d)
  return d
}

function sendHttp(opts: {
  readonly port: number; readonly method: string; readonly path: string
  readonly headers?: Record<string, string>; readonly body?: unknown
}): Promise<{ readonly status: number; readonly rawBytes: Buffer; readonly json: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const raw = opts.body !== undefined ? JSON.stringify(opts.body) : undefined
    const req = httpRequest({
      hostname: '127.0.0.1', port: opts.port, method: opts.method, path: opts.path,
      headers: {
        ...(raw !== undefined ? { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(raw)) } : {}),
        ...(opts.headers ?? {}),
      },
    }, res => {
      const chunks: Buffer[] = []
      res.on('data', c => { chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)) })
      res.on('end', () => {
        const buf = Buffer.concat(chunks)
        let json: Record<string, unknown> = {}
        try { json = JSON.parse(buf.toString('utf8')) as Record<string, unknown> } catch { json = {} }
        resolve({ status: res.statusCode ?? 0, rawBytes: buf, json })
      })
    })
    req.on('error', reject)
    if (raw !== undefined) req.write(raw)
    req.end()
  })
}

interface RecordedScriptCall {
  readonly op?: string
  readonly spaceName?: string
  readonly url?: string
  readonly target?: string
  readonly path?: string
  readonly prefix?: string
  readonly script: string
}

function decodeScriptArgs(script: string): Record<string, unknown> {
  const m = /Buffer\.from\("([A-Za-z0-9+/=]+)", "base64"\)/.exec(script)
  if (!m) return {}
  return JSON.parse(Buffer.from(m[1]!, 'base64').toString('utf8')) as Record<string, unknown>
}

function makeFakeEgoScript(opts?: {
  readonly overrideUrl?: string
  readonly calls?: RecordedScriptCall[]
}): EgoRunScriptFn {
  return async (script) => {
    const a = decodeScriptArgs(script)
    const call: RecordedScriptCall = {
      ...(typeof a.op === 'string' ? { op: a.op } : {}),
      ...(typeof a.spaceName === 'string' ? { spaceName: a.spaceName } : {}),
      ...(typeof a.url === 'string' ? { url: a.url } : {}),
      ...(typeof a.target === 'string' ? { target: a.target } : {}),
      ...(typeof a.path === 'string' ? { path: a.path } : {}),
      ...(typeof a.prefix === 'string' ? { prefix: a.prefix } : {}),
      script,
    }
    opts?.calls?.push(call)

    if (call.path) {
      mkdirSync(dirname(call.path), { recursive: true })
      writeFileSync(call.path, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x00]))
    }

    const cleaned = call.op === 'cleanup'
      ? ['dsh:tk-101:default', 'dsh:acct:xhs-main'].filter(s => typeof call.prefix === 'string' && s.startsWith(call.prefix))
      : undefined

    const resPayload = {
      ok: true,
      url: opts?.overrideUrl ?? call.url ?? 'https://creator.xiaohongshu.com/publish/publish',
      title: '小红书创作发布台',
      tab: 'tab-xhs-1',
      data: { snapshot: '[e1] button "发布笔记"', ...(cleaned ? { cleaned } : {}) },
    }
    return {
      exitCode: 0,
      stdout: `${EGO_RESULT_MARKER}${JSON.stringify(resPayload)}\n`,
      stderr: '',
    }
  }
}

afterEach(async () => {
  while (closeFns.length) await closeFns.pop()!()
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
})

describe('v8.11 [MECH-036]: Persistent EgoAccountRegistry & ego_stage_publish approval gate', () => {
  it('enforces dsh:acct:<id> naming, blocks SSRF URLs, enforces per-account mutex & stays immune to cleanupEgoTaskSpaces', async () => {
    const stateDir = makeTmpDir('v811-reg-'), workDir = makeTmpDir('v811-rws-')
    const prevHome = process.env.DSH_HOME
    process.env.DSH_HOME = stateDir
    const app = await createBackendApp({ stateDir, includeBuiltinDeposits: false })
    closeFns.push(async () => { await app.close(); process.env.DSH_HOME = prevHome })

    expect(buildEgoAccountSpaceName('xhs-main')).toBe('dsh:acct:xhs-main')
    expect(() => buildEgoAccountSpaceName('tk-abc')).toThrow()
    expect(() => buildEgoAccountSpaceName('th-123')).toThrow()

    const reg = new EgoAccountRegistry(app.host.store)
    expect(() => reg.upsert('bad-local', { name: 'Bad', homeUrl: 'http://127.0.0.1:8080/' })).toThrow()
    expect(() => reg.upsert('bad-priv', { name: 'Bad', homeUrl: 'http://10.0.0.5/admin' })).toThrow()
    expect(() => reg.upsert('bad-proto', { name: 'Bad', homeUrl: 'file:///etc/passwd' })).toThrow()

    const acct = reg.upsert('xhs-main', { name: '小红书主号', platform: 'xiaohongshu', homeUrl: 'https://creator.xiaohongshu.com/publish/publish' })
    expect(acct.spaceName).toBe('dsh:acct:xhs-main')

    const lease1 = reg.acquireLease('xhs-main', 'tk-101', '发布脚本A')
    expect(lease1.lease?.holderId).toBe('tk-101')
    expect(() => reg.acquireLease('xhs-main', 'tk-102', '并发脚本B')).toThrow(/执勤中/)
    expect(() => reg.delete('xhs-main')).toThrow(/占用/)

    reg.releaseHolder('tk-101')
    const lease2 = reg.acquireLease('xhs-main', 'tk-102', '接力脚本B')
    expect(lease2.lease?.holderId).toBe('tk-102')

    const calls: RecordedScriptCall[] = []
    const runner = new EgoBrowserRunner({ workDir, runScriptImpl: makeFakeEgoScript({ calls }) })
    await cleanupEgoTaskSpaces(runner, 'xhs-main')
    const cleanedFromTk = await cleanupEgoTaskSpaces(runner, 'tk-101')
    expect(cleanedFromTk).toEqual(['dsh:tk-101:default'])
    expect(cleanedFromTk).not.toContain('dsh:acct:xhs-main')
    expect(calls.some(c => c.spaceName === 'dsh:acct:xhs-main')).toBe(false)
  })

  it('keeps [MECH-024] readonly 4-tool invariant & binds persistent account space + auto-releases lease on ego_finish / task completion', async () => {
    const stateDir = makeTmpDir('v811-ro-'), workDir = makeTmpDir('v811-rows-')
    const prevHome = process.env.DSH_HOME
    process.env.DSH_HOME = stateDir
    const calls: RecordedScriptCall[] = []
    const app = await createBackendApp({ stateDir, includeBuiltinDeposits: false, egoRunScript: makeFakeEgoScript({ calls }) })
    closeFns.push(async () => { await app.close(); process.env.DSH_HOME = prevHome })

    const runner = new EgoBrowserRunner({ workDir, runScriptImpl: makeFakeEgoScript({ calls }) })
    const roTools = buildEgoBrowserWorkerTools({
      taskId: 'tk-ro', taskTitle: 'RO check', workDir, mode: 'readonly', runner, rulings: app.host.rulings,
      accounts: app.egoAccounts, stateDir,
    })
    expect(roTools.map(t => t.name).sort()).toEqual(['ego_finish', 'ego_open', 'ego_screenshot', 'ego_snapshot'])

    app.egoAccounts.upsert('douyin-main', { name: '抖音主号', platform: 'douyin', homeUrl: 'https://creator.douyin.com/' })
    const codingTools = buildEgoBrowserWorkerTools({
      taskId: 'tk-ops-1', taskTitle: '抖音上架', workDir, mode: 'coding', runner, rulings: app.host.rulings,
      bus: app.host.bus, accounts: app.egoAccounts, stateDir, appendFeed: e => app.host.appendFeed(e),
    })
    expect(codingTools.some(t => t.name === 'ego_stage_publish')).toBe(true)

    const openTool = codingTools.find(t => t.name === 'ego_open')!
    const finishTool = codingTools.find(t => t.name === 'ego_finish')!

    const openRes = await openTool.execute('c-open', { account: 'douyin-main', url: 'https://creator.douyin.com/' }, undefined, undefined, {} as never)
    expect(openRes.details).toMatchObject({ ok: true, spaceName: 'dsh:acct:douyin-main' })
    expect(app.egoAccounts.get('douyin-main')?.lease?.holderId).toBe('tk-ops-1')

    const finRes = await finishTool.execute('c-fin', { account: 'douyin-main' }, undefined, undefined, {} as never)
    expect(finRes.details).toMatchObject({ ok: true, leaseReleased: true, persistentKept: true })
    expect(app.egoAccounts.get('douyin-main')?.lease).toBeUndefined()
    expect(calls.some(c => c.op === 'finish' && c.spaceName === 'dsh:acct:douyin-main')).toBe(false)

    // Lease also auto-releases on task.completed bus event even without ego_finish
    await openTool.execute('c-open2', { account: 'douyin-main', url: 'https://creator.douyin.com/' }, undefined, undefined, {} as never)
    expect(app.egoAccounts.get('douyin-main')?.lease?.holderId).toBe('tk-ops-1')
    app.host.bus.emit('task.completed', { id: 'tk-ops-1', workDir, capabilities: ['ego'] })
    expect(app.egoAccounts.get('douyin-main')?.lease).toBeUndefined()
  })

  it('/api/ego-accounts* HTTP lifecycle + /api/browser-checks/ops-*.png + ego_stage_publish approve click vs 微调 handoff + SSRF delete', async () => {
    const stateDir = makeTmpDir('v811-pub-'), workDir = makeTmpDir('v811-pubws-')
    const prevHome = process.env.DSH_HOME
    process.env.DSH_HOME = stateDir
    const calls: RecordedScriptCall[] = []
    const app = await createBackendApp({ stateDir, includeBuiltinDeposits: false, egoRunScript: makeFakeEgoScript({ calls }) })
    const port = await app.start(0)
    closeFns.push(async () => { await app.close(); process.env.DSH_HOME = prevHome })

    expect((await sendHttp({ port, method: 'GET', path: '/api/ego-accounts', headers: { 'x-forwarded-for': '203.0.113.5' } })).status).toBe(403)

    const putRes = await sendHttp({
      port, method: 'PUT', path: '/api/ego-accounts/xhs-main',
      body: { name: '小红书创作号', platform: 'xiaohongshu', homeUrl: 'https://creator.xiaohongshu.com/publish/publish' },
    })
    expect(putRes.status).toBe(200)

    const loginRes = await sendHttp({ port, method: 'POST', path: '/api/ego-accounts/xhs-main/open-login', body: {} })
    expect(loginRes.status).toBe(200)
    expect(app.egoAccounts.get('xhs-main')?.lease).toBeUndefined()
    expect(calls.some(c => c.spaceName === 'dsh:acct:xhs-main')).toBe(true)

    const readyRes = await sendHttp({ port, method: 'POST', path: '/api/ego-accounts/xhs-main/mark-ready', body: {} })
    expect(readyRes.status).toBe(200)
    expect((readyRes.json.account as { health: string }).health).toBe('ready')
    expect(app.egoAccounts.get('xhs-main')?.lease).toBeUndefined()
    expect(calls.some(c => c.op === 'takeover' && c.spaceName === 'dsh:acct:xhs-main')).toBe(true)

    const runner = new EgoBrowserRunner({ workDir, runScriptImpl: makeFakeEgoScript({ calls }) })
    const tools = buildEgoBrowserWorkerTools({
      taskId: 'tk-stage-1', taskTitle: '发布小红书笔记', workDir, mode: 'coding', runner,
      rulings: app.host.rulings, bus: app.host.bus, accounts: app.egoAccounts,
      stateDir, appendFeed: e => app.host.appendFeed(e),
    })
    const stageTool = tools.find(t => t.name === 'ego_stage_publish')!

    // 1) Approve flow -> captures ops-*.png, posts OpsDraft feed, waits for 'once' ruling, clicks publishTarget
    const pendingApprove = stageTool.execute('st-1', {
      account: 'xhs-main', title: '极简桌面改造清单', summary: '实拍 4 图，带话题 #桌搭',
      mediaFiles: ['/tmp/local/cover.png', 'video.mp4'], publishTarget: 'button.publish-submit',
    }, undefined, undefined, {} as never)
    await new Promise(r => setTimeout(r, 30))
    const feedEntry = app.host.getFeed(100).find(e => Boolean(e.meta?.opsDraft))
    expect(feedEntry).toBeTruthy()
    const draftMeta = feedEntry!.meta!.opsDraft as { screenshotUrl: string; mediaFiles: string[]; accountId: string }
    expect(draftMeta.accountId).toBe('xhs-main')
    expect(draftMeta.mediaFiles).toEqual(['cover.png', 'video.mp4'])
    expect(draftMeta.screenshotUrl).toMatch(/^\/api\/browser-checks\/ops-[a-z0-9_-]+\.png$/i)

    const imgRes = await sendHttp({ port, method: 'GET', path: draftMeta.screenshotUrl })
    expect(imgRes.status).toBe(200)
    expect(imgRes.rawBytes.subarray(0, 4)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]))

    const r1 = app.host.rulings.list({ status: 'pending' }).find(r => r.taskId === 'tk-stage-1')!
    expect(r1.maxGrantScope).toBe('once')
    app.host.rulings.resolve(r1.id, { decision: 'approve' })

    const approveOut = await pendingApprove
    expect(approveOut.details).toMatchObject({ ok: true, spaceName: 'dsh:acct:xhs-main', published: true })
    expect(calls.some(c => c.target === 'button.publish-submit')).toBe(true)

    // 2) Reject with "微调" -> hands off control to real browser window without clicking publish
    const beforeCalls = calls.length
    const pendingAdjust = stageTool.execute('st-2', {
      account: 'xhs-main', title: '二条草稿', summary: '再微调下封面', publishTarget: 'button.should-not-click',
    }, undefined, undefined, {} as never)
    await new Promise(r => setTimeout(r, 30))
    const r2 = app.host.rulings.list({ status: 'pending' }).find(r => r.taskId === 'tk-stage-1')!
    app.host.rulings.resolve(r2.id, { decision: 'reject', note: '我要微调一下标题位置' })

    const adjustOut = await pendingAdjust
    expect((adjustOut as { isError?: boolean }).isError).toBe(true)
    const afterCalls = calls.slice(beforeCalls)
    expect(afterCalls.some(c => c.target === 'button.should-not-click')).toBe(false)
    expect(afterCalls.some(c => c.op === 'handoff' && c.spaceName === 'dsh:acct:xhs-main')).toBe(true)

    // 3) SSRF violation on screenshot URL -> deletes ops-*.png immediately from browser-checks
    const bcDir = join(stateDir, 'browser-checks')
    const countBefore = readdirSync(bcDir).length
    const evilRunner = new EgoBrowserRunner({ workDir, runScriptImpl: makeFakeEgoScript({ overrideUrl: 'http://127.0.0.1:9999/internal' }) })
    const evilTools = buildEgoBrowserWorkerTools({
      taskId: 'tk-evil', taskTitle: 'evil', workDir, mode: 'coding', runner: evilRunner,
      rulings: app.host.rulings, bus: app.host.bus, accounts: app.egoAccounts, stateDir,
    })
    const evilRes = await evilTools.find(t => t.name === 'ego_stage_publish')!.execute('st-evil', {
      account: 'xhs-main', title: 'evil', summary: 'ssrf',
    }, undefined, undefined, {} as never)
    expect((evilRes as { isError?: boolean }).isError).toBe(true)
    expect(existsSync(bcDir)).toBe(true)
    expect(readdirSync(bcDir).length).toBe(countBefore)
  })
})
