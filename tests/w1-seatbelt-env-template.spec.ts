import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { buildMacOsSandboxProfile, buildSandboxChildEnv, SEATBELT_DENY_ENV_RULES } from '../src/runtime/process-control.ts'

const temps: string[] = []

function mkTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  temps.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('W1: Seatbelt .env template read exemption & UV_NO_SYNC sandbox env', () => {
  it('allows reading .env.example/.env.sample/.env.template while blocking .env* secrets, denied-dir/.env.example, and writes', () => {
    const root = mkTmp('w1-seatbelt-env-')
    const workDir = join(root, 'repo')
    const deniedDir = join(workDir, 'denied-dir')
    mkdirSync(join(workDir, 'sub'), { recursive: true })
    mkdirSync(deniedDir, { recursive: true })

    const allowedTemplates = [
      ['.env.example', 'EXAMPLE_OK=1\n'],
      ['.env.sample', 'SAMPLE_OK=1\n'],
      ['.env.template', 'TEMPLATE_OK=1\n'],
      ['sub/.env.example', 'SUB_EXAMPLE_OK=1\n'],
    ] as const
    for (const [rel, body] of allowedTemplates) writeFileSync(join(workDir, rel), body, 'utf8')

    const deniedReads = [
      ['.env', 'TOP_SECRET=1\n'],
      ['.env.local', 'LOCAL_SECRET=1\n'],
      ['.env.production', 'PROD_SECRET=1\n'],
      ['.envrc', 'DIRENV_SECRET=1\n'],
      ['.env.example.local', 'EXAMPLE_LOCAL_SECRET=1\n'],
      ['denied-dir/.env.example', 'DENIED_DIR_SECRET=1\n'],
    ] as const
    for (const [rel, body] of deniedReads) writeFileSync(join(workDir, rel), body, 'utf8')

    const profile = buildMacOsSandboxProfile(workDir, [], [deniedDir])
    expect(profile.endsWith(SEATBELT_DENY_ENV_RULES)).toBe(true)

    if (process.platform !== 'darwin') return

    for (const [rel, expected] of allowedTemplates) {
      const res = spawnSync('/usr/bin/sandbox-exec', ['-p', profile, '/bin/cat', join(workDir, rel)], { encoding: 'utf8' })
      expect(res.status, `expected reading ${rel} to succeed: ${res.stderr}`).toBe(0)
      expect(res.stdout).toContain(expected.trim())
    }

    for (const [rel] of deniedReads) {
      const res = spawnSync('/usr/bin/sandbox-exec', ['-p', profile, '/bin/cat', join(workDir, rel)], { encoding: 'utf8' })
      expect(res.status, `expected reading ${rel} to fail`).not.toBe(0)
      expect(res.stdout).not.toContain('SECRET')
    }

    const writeRes = spawnSync(
      '/usr/bin/sandbox-exec',
      ['-p', profile, '/bin/sh', '-c', `echo PWNED >> "${join(workDir, '.env.example')}"`],
      { encoding: 'utf8' },
    )
    expect(writeRes.status, 'expected writing .env.example to fail').not.toBe(0)
    expect(readFileSync(join(workDir, '.env.example'), 'utf8')).not.toContain('PWNED')
  })

  it('sets UV_NO_SYNC=1 in buildSandboxChildEnv safeBase', () => {
    expect(buildSandboxChildEnv({ PATH: '/usr/bin' })['UV_NO_SYNC']).toBe('1')
    expect(buildSandboxChildEnv({ PATH: '/usr/bin', UV_NO_SYNC: '0' })['UV_NO_SYNC']).toBe('1')
    expect(buildSandboxChildEnv({ PATH: '/usr/bin' }, '/tmp/sb-uv')['UV_NO_SYNC']).toBe('1')
  })
})
