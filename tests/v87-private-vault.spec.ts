import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  buildConnectorSecretaryTools, ConnectorGateway, scrubSecretsFromText, type SpawnLike,
} from '../src/runtime/connectors/index.ts'
import { generateTotpCode, normalizeTotpSecret } from '../src/runtime/connectors/totp.ts'
import { KV_VAULT_ITEMS, PrivateVaultStore } from '../src/runtime/connectors/vault-items.ts'
import { RuntimeEventBus } from '../src/runtime/event-bus.ts'
import { RulingManager } from '../src/runtime/rulings.ts'
import { createConnectorRoutes } from '../src/server/connector-routes.ts'
import { readJsonBody, writeJson } from '../src/server/http-helpers.ts'
import type { ExtraRouteHandler } from '../src/server/http-server.ts'
import { isLoopbackOnlyPath } from '../src/server/mobile-net.ts'
import { createVaultRoutes } from '../src/server/vault-routes.ts'
import { createSpineAppender, ensureSpineSchema } from '../src/spine/index.ts'
import { StateStore } from '../src/storage/state-store.ts'

const temps: string[] = []
const mkTmp = (p: string) => { const d = mkdtempSync(join(tmpdir(), p)); temps.push(d); return d }
afterEach(() => { while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true }) })

function makeCore(now = () => new Date('2026-12-25T00:00:00.000Z')) {
  const dir = mkTmp('v87-vault-')
  const store = new StateStore(join(dir, 'state.sqlite'))
  ensureSpineSchema(store.db)
  const bus = new RuntimeEventBus()
  const appender = createSpineAppender(store, { kick: () => {} })
  const rulings = new RulingManager(store, appender, bus, now)
  const gateway = new ConnectorGateway({ stateDir: dir, store, appender, bus, rulings, now })
  const items = new PrivateVaultStore(store, gateway.vault, { now })
  return { dir, store, bus, appender, rulings, gateway, items }
}

async function startRouteServer(handlers: readonly ExtraRouteHandler[]) {
  const srv = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`)
      const readJson = <T = Record<string, unknown>>() => readJsonBody<T>(req)
      const sendJson = (status: number, body: unknown) => writeJson(res, status, body)
      for (const h of handlers) {
        if (await h(req, res, url, readJson, sendJson)) return
      }
      sendJson(404, { error: 'Not found' })
    })()
  })
  await new Promise<void>(r => srv.listen(0, '127.0.0.1', () => r()))
  const port = (srv.address() as { port: number }).port
  return { base: `http://127.0.0.1:${port}`, close: () => new Promise<void>(r => srv.close(() => r())) }
}

function makeMockSpawn(): { spawnImpl: SpawnLike; keysSeen: string[] } {
  const keysSeen: string[] = []
  const spawnImpl = ((cmd: string, args: string[]) => {
    const idx = args.indexOf('-i')
    if (cmd === 'ssh' && idx >= 0 && args[idx + 1]) keysSeen.push(readFileSync(args[idx + 1]!, 'utf8'))
    const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; kill: () => boolean }
    child.stdout = new EventEmitter()
    child.stderr = new EventEmitter()
    child.kill = () => true
    queueMicrotask(() => {
      child.stdout.emit('data', Buffer.from('Linux test-host\n'))
      child.emit('close', 0)
    })
    return child
  }) as unknown as SpawnLike
  return { spawnImpl, keysSeen }
}

describe('v87 Private Vault, Zero-Dep TOTP, Loopback /reveal & SSH Ref Reuse', () => {
  it('1. computes exact RFC 6238 TOTP vectors, parses otpauth:// URIs & rejects invalid Base32 with 400', () => {
    const rfcSha1 = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'
    expect(generateTotpCode(rfcSha1, 59_000)).toEqual({ code: '287082', periodSec: 30, remainingSec: 1 })
    expect(generateTotpCode(rfcSha1, 1_111_111_109_000)).toEqual({ code: '081804', periodSec: 30, remainingSec: 1 })
    expect(generateTotpCode(rfcSha1, 1_234_567_890_000)).toEqual({ code: '005924', periodSec: 30, remainingSec: 30 })

    expect(normalizeTotpSecret('jbsw-y3dp ehp k3pxp==')).toBe('JBSWY3DPEHPK3PXP')
    const uriDefault = 'otpauth://totp/GitHub:alice?secret=gezdgnbvgy3tqojqgezdgnbvgy3tqojq&issuer=GitHub'
    expect(normalizeTotpSecret(uriDefault)).toBe(rfcSha1)
    expect(generateTotpCode(uriDefault, 59_000).code).toBe('287082')

    const uriCustom = normalizeTotpSecret(`otpauth://totp/Corp:ops?secret=${rfcSha1}&period=60&digits=8`)
    expect(uriCustom).toContain('period=60')
    expect(uriCustom).toContain('digits=8')
    expect(generateTotpCode(uriCustom, 60_000)).toEqual({ code: '94287082', periodSec: 60, remainingSec: 60 })
    expect(generateTotpCode(uriCustom, 59_000)).toEqual({ code: '84755224', periodSec: 60, remainingSec: 1 })

    const sha256Uri = 'otpauth://totp/Test?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZA&digits=8&algorithm=SHA256'
    expect(generateTotpCode(sha256Uri, 59_000).code).toBe('46119246')

    for (const bad of ['', '   ', 'NOT!BASE32!', '1890ABCD', 'otpauth://hotp/Test?secret=JBSWY3DPEHPK3PXP']) {
      expect(() => normalizeTotpSecret(bad)).toThrowError()
      try { normalizeTotpSecret(bad) } catch (err) {
        expect((err as { statusCode?: number }).statusCode).toBe(400)
      }
    }
  })

  it('2. login/note CRUD keeps disk zero-plaintext, scrubs secrets globally & isolates from connectors/tools', async () => {
    const c = makeCore()
    const pw = 'SuperSecret-Login-Pass-98765!'
    const totp = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'
    const noteBody = 'Recovery codes: alpha-bravo-charlie-2026'
    const loginNotes = 'Backup PIN is 778899-private'
    try {
      const created = c.items.upsert({
        kind: 'login', name: 'GitHub Personal', url: 'https://github.com/login',
        username: 'alice', secret: pw, totpSecret: totp, notes: loginNotes,
      })
      expect(created.id).toBe('github-personal')
      expect(created.domain).toBe('github.com')
      expect(created.matchRule).toBe('base_domain')
      expect(created.agentPolicy).toBe('human_only')
      expect(created.secretConfigured).toBe(true)
      expect(created.totpConfigured).toBe(true)
      expect(created.notesConfigured).toBe(true)
      expect(JSON.stringify(created)).not.toContain(pw)
      expect(JSON.stringify(created)).not.toContain(totp)
      expect(JSON.stringify(created)).not.toContain(loginNotes)

      const dup = c.items.upsert({ kind: 'login', name: 'GitHub Personal', url: 'https://github.com/settings', secret: 'another-secret-111' })
      expect(dup.id).toBe('github-personal-2')

      const note = c.items.upsert({ kind: 'note', name: 'Seed Recovery', secret: noteBody })
      expect(note.agentPolicy).toBe('human_only')
      expect(note.secretMasked).toBe(`NOTE · ${noteBody.length} chars`)
      expect(JSON.stringify(note)).not.toContain('alpha-bravo')

      expect(() => c.items.upsert({ id: 'bad-totp', kind: 'login', name: 'Bad', secret: 'should-not-save', totpSecret: 'INVALID!' })).toThrow()
      expect(c.items.getPublic('bad-totp')).toBeUndefined()
      expect(c.gateway.vault.has('vault_item:bad-totp:secret')).toBe(false)

      const rawKv = JSON.stringify(c.store.getRaw(KV_VAULT_ITEMS))
      const rawEnc = readFileSync(c.gateway.vault.dataPath, 'utf8')
      for (const s of [pw, totp, noteBody, loginNotes]) {
        expect(rawKv).not.toContain(s)
        expect(rawEnc).not.toContain(s)
      }

      const leaked = `err pw=${pw} enc=${encodeURIComponent(pw)} b64=${Buffer.from(pw).toString('base64')} note=${noteBody} ln=${loginNotes} seed=${totp}`
      const scrubbed = scrubSecretsFromText(leaked, c.gateway.vault.allValues())
      for (const s of [pw, encodeURIComponent(pw), Buffer.from(pw).toString('base64'), noteBody, loginNotes, totp]) {
        expect(scrubbed).not.toContain(s)
      }

      expect(c.gateway.listPublic()).toEqual([])
      const listTool = buildConnectorSecretaryTools(() => c.gateway).find(t => t.name === 'connector_list')!
      const listRes = await listTool.execute('call-1', {}, undefined, undefined, {} as never)
      const listText = JSON.stringify(listRes)
      expect(listText).not.toContain('GitHub Personal')
      expect(listText).not.toContain('Seed Recovery')
      await expect(c.gateway.call({ connectorId: created.id, method: 'GET', path: '/' })).rejects.toThrow(/未找到连接器/)

      expect(c.items.remove(created.id)).toBe(true)
      expect(c.gateway.vault.has(`vault_item:${created.id}:secret`)).toBe(false)
      expect(c.gateway.vault.has(`vault_item:${created.id}:totp`)).toBe(false)
      expect(c.gateway.vault.has(`vault_item:${created.id}:notes`)).toBe(false)
    } finally {
      c.store.close()
    }
  })

  it('3. enforces loopback-only + X-DSH-Human-Reveal + zero-plaintext M0 audit & populates vault overview', async () => {
    const fixedNow = () => new Date(59_000)
    const c = makeCore(fixedNow)
    const pw = 'Loopback-Only-Pass-5544'
    const totpSeed = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'
    const loginNotes = 'Sensitive-Login-Note-8899'
    const vaultHandler = createVaultRoutes({ items: c.items, appender: c.appender, now: fixedNow })
    const connHandler = createConnectorRoutes(c.gateway, { vaultItems: c.items })
    const srv = await startRouteServer([vaultHandler, connHandler])
    try {
      expect(isLoopbackOnlyPath('/api/vault/items/my-item/reveal')).toBe(true)
      expect(isLoopbackOnlyPath('/api/vault/items/my-item')).toBe(false)

      const postRes = await fetch(`${srv.base}/api/vault/items`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ kind: 'login', name: 'Prod Console', url: 'https://console.example.com', username: 'root', secret: pw, totpSecret: totpSeed, notes: loginNotes }),
      })
      expect(postRes.status).toBe(201)
      const { item } = await postRes.json() as { item: { id: string } }

      const noHdr = await fetch(`${srv.base}/api/vault/items/${item.id}/reveal`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ field: 'secret' }),
      })
      expect(noHdr.status).toBe(403)

      const proxied = await fetch(`${srv.base}/api/vault/items/${item.id}/reveal`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-dsh-human-reveal': '1', 'x-forwarded-for': '203.0.113.10' },
        body: JSON.stringify({ field: 'secret' }),
      })
      expect(proxied.status).toBe(403)

      let directStatus = 0
      const fakeReq = {
        method: 'POST',
        headers: { host: '127.0.0.1:4330', 'x-dsh-human-reveal': '1' },
        socket: { remoteAddress: '203.0.113.77' },
      } as unknown as IncomingMessage
      await vaultHandler(fakeReq, {} as ServerResponse, new URL(`http://127.0.0.1:4330/api/vault/items/${item.id}/reveal`), async () => ({ field: 'secret' }) as never, s => { directStatus = s })
      expect(directStatus).toBe(403)

      const revSecret = await fetch(`${srv.base}/api/vault/items/${item.id}/reveal`, {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-dsh-human-reveal': '1' },
        body: JSON.stringify({ field: 'secret' }),
      })
      expect(revSecret.status).toBe(200)
      expect(await revSecret.json()).toEqual({ ok: true, value: pw })

      const revTotp = await fetch(`${srv.base}/api/vault/items/${item.id}/reveal`, {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-dsh-human-reveal': '1' },
        body: JSON.stringify({ field: 'totp' }),
      })
      expect(revTotp.status).toBe(200)
      expect(await revTotp.json()).toEqual({ ok: true, totpCode: '287082', periodSec: 30, remainingSec: 1 })

      const revNotes = await fetch(`${srv.base}/api/vault/items/${item.id}/reveal`, {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-dsh-human-reveal': '1' },
        body: JSON.stringify({ field: 'notes' }),
      })
      expect(revNotes.status).toBe(200)
      expect(await revNotes.json()).toEqual({ ok: true, value: loginNotes })

      const events = c.store.db.prepare("SELECT value FROM event_spine WHERE json_extract(value, '$.type') = 'vault.item_revealed'").all() as Array<{ value: string }>
      expect(events).toHaveLength(3)
      const joined = events.map(e => e.value).join('\n')
      expect(joined).toContain(`"itemId":"${item.id}"`)
      expect(joined).toContain('"kind":"login"')
      for (const secretVal of [pw, totpSeed, '287082', loginNotes]) {
        expect(joined).not.toContain(secretVal)
      }

      const ovRes = await fetch(`${srv.base}/api/vault/overview`)
      expect(ovRes.status).toBe(200)
      const { entries } = await ovRes.json() as { entries: Array<{ domain: string; ownerId: string; ownerName: string; slot: string; masked: string }> }
      const vaultEntries = entries.filter(e => e.domain === 'vault' && e.ownerId === item.id)
      expect(vaultEntries.map(e => e.slot).sort()).toEqual(['notes', 'secret', 'totp'])
      expect(vaultEntries.every(e => e.ownerName === 'Prod Console')).toBe(true)
      const ovText = JSON.stringify(vaultEntries)
      for (const secretVal of [pw, totpSeed, loginNotes]) expect(ovText).not.toContain(secretVal)
      expect(vaultEntries.find(e => e.slot === 'totp')?.masked).toBe('TOTP · ***')

      const delRes = await fetch(`${srv.base}/api/vault/items/${item.id}`, { method: 'DELETE' })
      expect(delRes.status).toBe(200)
      expect((await delRes.json() as { items: unknown[] }).items).toEqual([])
    } finally {
      await srv.close()
      c.store.close()
    }
  })

  it('4. allows single-hop SSH secretRefId reuse across hosts and enforces 409 delete guard', async () => {
    const c = makeCore()
    const { spawnImpl, keysSeen } = makeMockSpawn()
    const gw = new ConnectorGateway({ stateDir: c.dir, store: c.store, appender: c.appender, bus: c.bus, rulings: c.rulings, spawnImpl })
    const sshKey = '-----BEGIN OPENSSH PRIVATE KEY-----\nshared-ssh-key-body-v87\n-----END OPENSSH PRIVATE KEY-----'
    const expectedFp = `SSH-KEY · sha256:${createHash('sha256').update(sshKey).digest('hex').slice(0, 8)}`
    try {
      gw.upsert({ id: 'bastion', kind: 'ssh', name: 'Bastion', sshHost: '10.0.0.1', sshAuthType: 'private_key', secret: sshKey })
      const nodeB = gw.upsert({ id: 'web-b', kind: 'ssh', name: 'Web B', sshHost: '10.0.0.2', sshAuthType: 'private_key', secretRefId: 'bastion' })
      expect(nodeB.secretConfigured).toBe(true)
      expect(nodeB.secretMasked).toBe(`${expectedFp} (ref:bastion)`)

      expect(() => gw.upsert({ id: 'web-c', kind: 'ssh', sshHost: '10.0.0.3', secretRefId: 'web-b' })).toThrow(/单跳/)
      expect(() => gw.upsert({ id: 'bastion', kind: 'ssh', sshHost: '10.0.0.1', secretRefId: 'bastion' })).toThrow(/自引用/)

      const execRes = await gw.execSsh({ connectorId: 'web-b', command: 'uname -a' })
      expect(execRes.ok).toBe(true)
      expect(keysSeen).toHaveLength(1)
      expect(keysSeen[0]?.trim()).toBe(sshKey)

      let removeStatus = 0
      try { gw.remove('bastion') } catch (err) { removeStatus = (err as { statusCode?: number }).statusCode ?? 0 }
      expect(removeStatus).toBe(409)

      gw.upsert({ id: 'web-b', secretRefId: '' })
      expect(gw.remove('bastion')).toBe(true)
    } finally {
      c.store.close()
    }
  })
})
