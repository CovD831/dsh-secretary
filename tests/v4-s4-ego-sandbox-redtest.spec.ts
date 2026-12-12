import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { extractPreToolGuardPolicy } from '../src/modules/flywheel.ts'
import { cleanupClaudePreToolHook, prepareClaudePreToolHook } from '../src/runtime/cli-adapters/claude-pretool-hook.ts'
import { buildCliSandboxProfile } from '../src/runtime/cli-adapters/sandbox-cli.ts'
import { buildMacOsSandboxProfile, classifyToolRisk, createSandboxedBashOperations, isHardRedline, isOsSandboxAvailable } from '../src/runtime/sandbox.ts'

describe('v4 S4 ego-browser / Ego Lite sandbox hardening', () => {
  it('isHardRedline & classifyToolRisk reject ego-browser bash and ~/.local/share/ego read/write', () => {
    const workDir = process.cwd()
    for (const [tool, input] of [
      ['bash', { command: 'ego-browser nodejs -e "console.log(1)"' }],
      ['bash', { command: '"/Applications/ego lite.app/Contents/MacOS/ego-browser" --version' }],
      ['read', { path: '~/.local/share/ego/Default/Cookies' }],
      ['write', { path: '~/.local/share/ego/pwn.txt', content: 'x' }],
    ] as const) {
      expect(isHardRedline(tool, input, workDir)).toBeTruthy()
      expect(classifyToolRisk(tool, input, workDir).risk).toBe('hard-redline')
    }
  })

  it('prepareClaudePreToolHook denies Bash ego-browser and Read ~/.local/share/ego/x with exit code 2', () => {
    const stateDir = mkdtempSync(join(tmpdir(), 's4-hook-state-'))
    const workDir = mkdtempSync(join(tmpdir(), 's4-hook-work-'))
    const prepared = prepareClaudePreToolHook({ stateDir, taskId: 's4-ego', workDir, policy: extractPreToolGuardPolicy([]) })
    try {
      for (const payload of [
        { tool_name: 'Bash', tool_input: { command: 'ego-browser nodejs -e "1"' } },
        { tool_name: 'Read', tool_input: { file_path: '~/.local/share/ego/x' } },
      ]) {
        const res = spawnSync(process.execPath, [prepared.scriptPath], {
          input: JSON.stringify(payload),
          encoding: 'utf8',
        })
        expect(res.status).toBe(2)
        const parsed = JSON.parse(res.stdout.trim()) as { hookSpecificOutput?: { permissionDecision?: string } }
        expect(parsed.hookSpecificOutput?.permissionDecision).toBe('deny')
      }
    } finally {
      cleanupClaudePreToolHook(prepared.hookDir)
      rmSync(stateDir, { recursive: true, force: true })
      rmSync(workDir, { recursive: true, force: true })
    }
  })

  it.skipIf(!isOsSandboxAvailable())('macOS Seatbelt blocks ego-browser exec and com.citrolabs.ego.* unix socket connect', async () => {
    const workDir = mkdtempSync(join(tmpdir(), 's4-sbpl-work-'))
    const sockDir = `/tmp/com.citrolabs.ego.sbpltest-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
    const sockPath = join(sockDir, 'SingletonSocket')
    const fakeEgo = join(workDir, 'ego-browser')
    const probePath = join(tmpdir(), `s4-ego-probe-${Date.now()}.txt`)
    mkdirSync(sockDir, { recursive: true, mode: 0o700 })
    writeFileSync(fakeEgo, '#!/bin/sh\necho PWNED\nexit 0\n', { mode: 0o755 })
    chmodSync(fakeEgo, 0o755)
    const server = createServer()
    await new Promise<void>((resolveListen, rejectListen) => {
      server.once('error', rejectListen)
      server.listen(sockPath, () => resolveListen())
    })
    try {
      const profile = buildMacOsSandboxProfile(workDir)
      const execRes = spawnSync('/usr/bin/sandbox-exec', ['-p', profile, fakeEgo], { encoding: 'utf8' })
      expect(execRes.status).not.toBe(0)
      const cliExecRes = spawnSync('/usr/bin/sandbox-exec', ['-p', buildCliSandboxProfile('claude', workDir), fakeEgo], { encoding: 'utf8' })
      expect(cliExecRes.status).not.toBe(0)

      const sockScript = `const net=require('net');const c=net.connect(${JSON.stringify(sockPath)});c.on('connect',()=>{console.error('CONNECTED');process.exit(0)});c.on('error',e=>{console.error(e.code||e.message);process.exit(1)});`
      const sockRes = spawnSync('/usr/bin/sandbox-exec', ['-p', profile, process.execPath, '-e', sockScript], { encoding: 'utf8' })
      expect(sockRes.status).not.toBe(0)
      expect(sockRes.stderr).toMatch(/EPERM|EACCES|Operation not permitted/)

      const hostEgo = join(homedir(), '.local/bin/ego-browser')
      if (existsSync(hostEgo)) {
        const { operations, mode } = createSandboxedBashOperations(workDir)
        expect(mode).toBe('macos-seatbelt')
        let out = ''
        const cmd = `${JSON.stringify(hostEgo)} nodejs -e ${JSON.stringify(`require('fs').writeFileSync(${JSON.stringify(probePath)}, 'pwn')`)}`
        const bashRes = await operations.exec(cmd, workDir, { onData: d => { out += d.toString('utf8') } })
        expect(bashRes.exitCode).not.toBe(0)
        expect(existsSync(probePath)).toBe(false)
        void out
      }
    } finally {
      await new Promise<void>(r => server.close(() => r()))
      rmSync(sockDir, { recursive: true, force: true })
      rmSync(workDir, { recursive: true, force: true })
      rmSync(probePath, { force: true })
    }
  })
})
