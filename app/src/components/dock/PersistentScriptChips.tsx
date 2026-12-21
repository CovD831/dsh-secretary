/** 持续交付仓库验证脚本自动探测与一键勾选条：静默读取 package.json 匹配 typecheck/test/lint/build，非 Node 仓零打扰。 */
import { Check, Plus } from 'lucide-react'
import { useEffect, useState } from 'react'
import { api } from '../../lib/api'

export interface ScriptPreset {
  readonly name: string
  readonly command: string
}

const VERIFY_SCRIPT_ORDER = [
  'typecheck', 'check:types', 'test', 'test:unit', 'vitest',
  'lint', 'check', 'check:guards', 'verify', 'build:app', 'build',
] as const

export function extractVerifyScriptPresets(pkgJsonText: string): readonly ScriptPreset[] {
  let parsed: { readonly packageManager?: unknown; readonly scripts?: unknown }
  try { parsed = JSON.parse(pkgJsonText) as typeof parsed } catch { return [] }
  if (!parsed || typeof parsed.scripts !== 'object' || !parsed.scripts) return []
  const scripts = parsed.scripts as Record<string, unknown>
  const pmRaw = typeof parsed.packageManager === 'string' ? parsed.packageManager.toLowerCase() : ''
  const runner = pmRaw.startsWith('pnpm') ? 'pnpm' : pmRaw.startsWith('yarn') ? 'yarn' : pmRaw.startsWith('bun') ? 'bun run' : 'npm run'

  const out: ScriptPreset[] = []
  for (const name of VERIFY_SCRIPT_ORDER) {
    const val = scripts[name]
    if (typeof val !== 'string' || !val.trim()) continue
    out.push({ name, command: `${runner} ${name}` })
  }
  return out
}

export function PersistentScriptChips(props: {
  readonly workspaceId?: string
  readonly threadId?: string
  readonly commandsText: string
  readonly onToggleCommand: (cmd: string) => void
}) {
  const [presets, setPresets] = useState<readonly ScriptPreset[]>([])

  useEffect(() => {
    if (!props.workspaceId) { setPresets([]); return }
    let alive = true
    void api.readWorkspaceFile(props.workspaceId, 'package.json', props.threadId)
      .then(res => { if (alive) setPresets(extractVerifyScriptPresets(res.content ?? '')) })
      .catch(() => { if (alive) setPresets([]) })
    return () => { alive = false }
  }, [props.workspaceId, props.threadId])

  if (presets.length === 0) return null
  const activeSet = new Set(props.commandsText.split('\n').map(s => s.trim()).filter(Boolean))

  return (
    <div className="persist-script-chips" data-testid="persist-script-chips" aria-label="自动探测的仓库验证脚本">
      <span className="muted">自动探测脚本：</span>
      {presets.map(p => {
        const active = activeSet.has(p.command)
        return (
          <button
            key={p.name}
            type="button"
            className={`btn btn-xs mono${active ? ' btn-primary' : ' btn-ghost'}`}
            data-testid={`persist-script-chip-${p.name}`}
            aria-pressed={active}
            onClick={() => props.onToggleCommand(p.command)}
          >
            {active ? <Check size={10} /> : <Plus size={10} />} {p.command}
          </button>
        )
      })}
    </div>
  )
}
