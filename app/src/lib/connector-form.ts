/** 多形态安全卡表单状态初始化与前端预校验 / DTO 构造器（http / ssh / token / tls）。 */
import type {
  ConnectorAuthKind, ConnectorKind, ConnectorPreset, ConnectorPresetId,
  ConnectorPromptMeta, PublicConnectorView, UpsertConnectorPayload,
} from '../types'
import { extractOrigin } from './connector-url'

export interface ConnectorFormState {
  readonly kind: ConnectorKind
  readonly id: string
  readonly name: string
  readonly preset: ConnectorPresetId
  readonly baseUrl: string
  readonly authKind: ConnectorAuthKind
  readonly authHeaderName: string
  readonly authQueryParam: string
  readonly authKeyHeaderName: string
  readonly authSecretHeaderName: string
  readonly probePath: string
  readonly allowPrivateHost: boolean
  readonly readOnly: boolean
  readonly secret: string
  readonly secondarySecret: string
  readonly sshHost: string
  readonly sshPort: string
  readonly sshUser: string
  readonly sshAuthType: 'private_key' | 'password'
  readonly sshProxyJump: string
  readonly envVarName: string
  readonly tokenFormat: 'token' | 'json'
  readonly serviceHint: string
}

export function initialConnectorForm(opts: {
  readonly kind?: ConnectorKind
  readonly preset?: ConnectorPreset
  readonly matchedPreset?: ConnectorPreset
  readonly existing?: PublicConnectorView
  readonly prompt?: ConnectorPromptMeta
}): ConnectorFormState {
  const { kind, preset, matchedPreset, existing, prompt } = opts
  return {
    kind: existing?.kind ?? prompt?.kind ?? kind ?? 'http',
    id: existing?.id ?? prompt?.id ?? (preset?.id === 'custom' ? 'custom-api' : preset?.id) ?? '',
    name: existing?.name ?? prompt?.name ?? preset?.name ?? '',
    preset: existing?.preset ?? prompt?.preset ?? preset?.id ?? 'custom',
    baseUrl: existing?.baseUrl ?? prompt?.baseUrl ?? preset?.baseUrl ?? '',
    authKind: existing?.authKind ?? prompt?.authKind ?? preset?.authKind ?? 'bearer',
    authHeaderName: existing?.authHeaderName ?? 'X-API-Key',
    authQueryParam: existing?.authQueryParam ?? 'token',
    authKeyHeaderName: existing?.authKeyHeaderName ?? matchedPreset?.authKeyHeaderName ?? 'X-API-Key',
    authSecretHeaderName: existing?.authSecretHeaderName ?? matchedPreset?.authSecretHeaderName ?? 'X-API-Secret',
    probePath: existing?.probePath ?? prompt?.probePath ?? preset?.probePath ?? '/',
    allowPrivateHost: existing?.allowPrivateHost ?? prompt?.allowPrivateHost ?? false,
    readOnly: existing ? existing.readOnly : (prompt?.readOnly ?? true),
    secret: '',
    secondarySecret: '',
    sshHost: existing?.sshHost ?? prompt?.sshHost ?? '',
    sshPort: String(existing?.sshPort ?? prompt?.sshPort ?? 22),
    sshUser: existing?.sshUser ?? prompt?.sshUser ?? 'root',
    sshAuthType: existing?.sshAuthType ?? prompt?.sshAuthType ?? 'private_key',
    sshProxyJump: existing?.sshProxyJump ?? prompt?.sshProxyJump ?? '',
    envVarName: existing?.envVarName ?? prompt?.envVarName ?? '',
    tokenFormat: existing?.tokenFormat ?? prompt?.tokenFormat ?? 'token',
    serviceHint: existing?.serviceHint ?? prompt?.serviceHint ?? '',
  }
}

export function validateConnectorForm(
  form: ConnectorFormState,
  existing?: PublicConnectorView,
  overridePrivate?: boolean,
): UpsertConnectorPayload | string {
  const cleanId = form.id.trim().toLowerCase()
  const cleanSec = form.secret.trim()
  const cleanSec2 = form.secondarySecret.trim()
  const isDual = form.authKind === 'key_secret_headers' || form.authKind === 'basic'
  if (!cleanId) return form.kind === 'http' ? '请先填写连接器 ID 或有效 Base URL' : '请先填写安全卡名称或 ID'
  if (form.kind === 'http') {
    if (!extractOrigin(form.baseUrl)) return '请输入合法的 http(s):// Base URL'
    return {
      kind: 'http', name: form.name.trim() || cleanId, preset: form.preset, baseUrl: form.baseUrl.trim(),
      authKind: form.authKind,
      ...(form.authKind === 'header' ? { authHeaderName: form.authHeaderName.trim() || 'X-API-Key' } : {}),
      ...(form.authKind === 'query' ? { authQueryParam: form.authQueryParam.trim() || 'token' } : {}),
      ...(form.authKind === 'key_secret_headers' ? {
        authKeyHeaderName: form.authKeyHeaderName.trim() || 'X-API-Key',
        authSecretHeaderName: form.authSecretHeaderName.trim() || 'X-API-Secret',
      } : {}),
      probePath: form.probePath.trim() || '/',
      allowPrivateHost: overridePrivate ?? form.allowPrivateHost,
      readOnly: form.readOnly,
      ...(cleanSec ? { secret: cleanSec } : {}),
      ...(isDual && cleanSec2 ? { secondarySecret: cleanSec2 } : {}),
    }
  }
  if (form.kind === 'ssh') {
    if (!form.sshHost.trim()) return '请填写 SSH 主机 IP 或域名'
    const portNum = Number(form.sshPort.trim() || '22')
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) return 'SSH 端口需为 1–65535 整数'
    if (!existing && !cleanSec) return form.sshAuthType === 'password' ? '请填写 SSH 登录密码' : '请粘贴或读取 SSH 私钥 PEM'
    return {
      kind: 'ssh', name: form.name.trim() || cleanId, preset: 'custom', readOnly: form.readOnly,
      sshHost: form.sshHost.trim(), sshPort: portNum, sshUser: form.sshUser.trim() || 'root', sshAuthType: form.sshAuthType,
      ...(form.sshProxyJump.trim() ? { sshProxyJump: form.sshProxyJump.trim() } : {}),
      ...(cleanSec ? { secret: cleanSec } : {}),
      ...(form.sshAuthType === 'private_key' && cleanSec2 ? { secondarySecret: cleanSec2 } : {}),
    }
  }
  if (form.kind === 'token') {
    if (!existing && !cleanSec) return '请粘贴或从本地文件导入凭据内容'
    if (form.tokenFormat === 'json' && cleanSec) { try { JSON.parse(cleanSec) } catch { return 'JSON 格式非法，请检查后重试' } }
    if (form.envVarName.trim() && !/^[A-Z_][A-Z0-9_]{1,63}$/.test(form.envVarName.trim())) {
      return '环境变量名需为大写字母/数字/下划线（如 OPENROUTER_API_KEY）'
    }
    return {
      kind: 'token', name: form.name.trim() || cleanId, preset: 'custom', readOnly: form.readOnly, tokenFormat: form.tokenFormat,
      ...(form.baseUrl.trim() ? { baseUrl: form.baseUrl.trim() } : {}),
      ...(form.envVarName.trim() ? { envVarName: form.envVarName.trim() } : {}),
      ...(form.serviceHint.trim() ? { serviceHint: form.serviceHint.trim() } : {}),
      ...(cleanSec ? { secret: cleanSec } : {}),
    }
  }
  if (!existing && (!cleanSec2 || !cleanSec)) return '请同时填入或读取 cert.pem 公钥和 key.pem 私钥'
  return {
    kind: 'tls', name: form.name.trim() || cleanId, preset: 'custom', readOnly: form.readOnly,
    ...(form.serviceHint.trim() ? { serviceHint: form.serviceHint.trim() } : {}),
    ...(cleanSec ? { secret: cleanSec } : {}),
    ...(cleanSec2 ? { secondarySecret: cleanSec2 } : {}),
  }
}
