/** 统一凭据库擦除与正则脱敏辅助（先全量擦除再切片，Vault 读取失败时 fail-closed）。 */
import { redactValue } from '../spine/redact.ts'
import { scrubSecretsFromText } from './connectors/vault.ts'

export const VAULT_UNAVAILABLE_REDACTED = '[REDACTED:VAULT_UNAVAILABLE]'
const MIN_VAULT_SECRET_LEN = 4

export function scrubVaultAndRedact(raw: string, getVaultSecrets?: () => readonly string[]): string {
  if (!getVaultSecrets) return String(redactValue(raw).value)
  let secrets: readonly string[]
  try {
    secrets = getVaultSecrets()
  } catch {
    return VAULT_UNAVAILABLE_REDACTED
  }
  const sorted = [...new Set(secrets.map(s => s.trim()).filter(s => s.length >= MIN_VAULT_SECRET_LEN))]
    .sort((a, b) => b.length - a.length)
  if (!sorted.length) return String(redactValue(raw).value)
  let out = scrubSecretsFromText(raw, sorted)
  for (const s of sorted) {
    if (s.length >= 6) continue
    for (const v of new Set([s, encodeURIComponent(s), Buffer.from(s, 'utf8').toString('base64')])) {
      if (v.length >= MIN_VAULT_SECRET_LEN && out.includes(v)) out = out.split(v).join('[REDACTED_SECRET]')
    }
  }
  return String(redactValue(out).value)
}
