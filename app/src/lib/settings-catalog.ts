import type { GovTabId } from '../components/governance/GovernanceModal'
import type { GovSectionId } from './gov-deep-link'

export type SettingsGroupId = 'prefs' | 'engine' | 'workspace' | 'governance'

export interface SettingsSectionDef {
  readonly id: GovSectionId
  readonly group: SettingsGroupId
  readonly label: string
  readonly desc: string
  readonly conditional?: boolean
}

export interface SettingsGroupDef {
  readonly id: SettingsGroupId
  readonly label: string
  readonly sections: readonly SettingsSectionDef[]
}

export interface SettingsSearchEntry {
  readonly id: string
  readonly sectionId: GovSectionId
  readonly groupLabel: string
  readonly sectionLabel: string
  readonly title: string
  readonly desc: string
  readonly keywords: readonly string[]
  readonly pinyinInitials: string
}

export interface SettingsSearchHit extends SettingsSearchEntry {
  readonly score: number
}

export const SETTINGS_GROUPS: readonly SettingsGroupDef[] = [
  {
    id: 'prefs', label: '常用偏好',
    sections: [
      { id: 'appearance', group: 'prefs', label: '外观与排版', desc: '主题模式、精选主题包、强调色、字号、密度与列宽。' },
      { id: 'interaction', group: 'prefs', label: '对话与输入', desc: '发送快捷键、运行中跟进策略、工具折叠、水位胶囊与完工汇报。' },
      { id: 'personalization', group: 'prefs', label: '个性化与规则', desc: '关于你、全局 Agent 规则与代码审查准则。' },
    ],
  },
  {
    id: 'engine', label: '模型与执行',
    sections: [
      { id: 'routing', group: 'engine', label: '模型与审批', desc: '审批档位、五角色模型与思考深度、BYOK 多密钥与路由池。' },
      { id: 'harnesses', group: 'engine', label: '执行器与预设', desc: '本机 CLI 执行器测通、场景默认引擎、高级覆盖与角色预设。' },
      { id: 'compaction', group: 'engine', label: '上下文与复核', desc: 'Pi 自动压缩阈值、缓存预热、独立审查与顾问介入。' },
    ],
  },
  {
    id: 'workspace', label: '工作区与扩展',
    sections: [
      { id: 'workspaces', group: 'workspace', label: '工作区', desc: '仓库管理、并发上限、Worktree 清理与单仓高级配置。' },
      { id: 'connectors', group: 'workspace', label: '连接器与 MCP', desc: 'API 接口、SSH 远端主机与外部软件 MCP 连接管理。' },
      { id: 'vault', group: 'workspace', label: '安全存储', desc: '本地 AES-256-GCM 零明文凭据保险箱、TLS 证书对与托管密钥总览。' },
      { id: 'skills', group: 'workspace', label: '技能', desc: '本机与工作区 Skills 启停管理。' },
      { id: 'recipes', group: 'workspace', label: '工作流配方', desc: '多步骤自动化配方草稿审阅与启停管理。', conditional: true },
    ],
  },
  {
    id: 'governance', label: '记忆与治理',
    sections: [
      { id: 'permissions', group: 'governance', label: '权限', desc: '全局审批默认策略、四执行面细粒度授权管理与一键恢复默认。' },
      { id: 'memory', group: 'governance', label: '长期记忆', desc: '分层记忆治理、自动巩固、Git 回滚与召回验证。' },
      { id: 'modules', group: 'governance', label: '护栏与沉淀', desc: '四阶段生命周期轨道、Hook 规则与配对回放。' },
      { id: 'ops', group: 'governance', label: '运维与通知', desc: '系统体检、联网检索、零 Token 巡检、温度校准与推送渠道。' },
    ],
  },
]

const SECTION_MAP = new Map<GovSectionId, SettingsSectionDef>(
  SETTINGS_GROUPS.flatMap(g => g.sections).map(s => [s.id, s]),
)

export function findSettingsSection(id: GovSectionId): SettingsSectionDef {
  return SECTION_MAP.get(id) ?? SETTINGS_GROUPS[0]!.sections[0]!
}

function item(
  id: string,
  sectionId: GovSectionId,
  title: string,
  desc: string,
  keywords: readonly string[],
  pinyinInitials: string,
): SettingsSearchEntry {
  const sec = findSettingsSection(sectionId)
  const grp = SETTINGS_GROUPS.find(g => g.id === sec.group)!
  return { id, sectionId, groupLabel: grp.label, sectionLabel: sec.label, title, desc, keywords, pinyinInitials }
}

const CATALOG: readonly SettingsSearchEntry[] = [
  item('appearance-theme', 'appearance', '明暗模式', '切换深夜胡桃暗色、日光宣纸浅色或跟随系统', ['theme', 'dark', 'light', 'system', '主题', '暗色', '亮色', '夜间'], 'mmms zt ah wgypp'),
  item('appearance-palette', 'appearance', '精选主题包', '静谧书房、石墨灰或暖陶配色方案', ['palette', 'atelier', 'graphite', 'terracotta', '色板', '主题包', '外观'], 'jxztb ztb wgypp'),
  item('appearance-accent', 'appearance', '强调色', '主按钮与焦点强调色（墨色/松针绿/静墨蓝/暖琥珀/陶土红）', ['accent', 'color', 'sage', 'slate', 'brass', 'rust', '颜色', '按钮色'], 'qds ys'),
  item('appearance-font', 'appearance', '界面与代码字号', '独立调节对话正文和代码/工具输出的字号比例', ['font', 'size', 'code', '字体', '字号', '排版'], 'jmdmzh zh zt pb'),
  item('appearance-layout', 'appearance', '界面密度与列宽', '控制按钮行高密度及对话居中最大列宽', ['density', 'width', 'compact', 'comfortable', 'wide', '密度', '列宽', '布局'], 'jmmdylk md lk bj'),
  item('interaction-sendkey', 'interaction', '发送快捷键', '按 Enter 发送、多行时 ⌘Enter 或总是 ⌘Enter 发送', ['send', 'enter', 'hotkey', 'shortcut', '回车', '发送'], 'fskjj kj kjj hc'),
  item('interaction-followup', 'interaction', '运行中跟进策略', '默认立即插队（Steer）或排入下一轮队列（Queue）', ['steer', 'queue', 'followup', '插队', '排队', '队列'], 'yxzgjcl gj cd pd dl'),
  item('interaction-tools', 'interaction', '工具与思考过程展开', '控制回合工具调用与思考明细是否默认展开', ['tools', 'expand', 'collapse', '工具', '折叠', '展开', '思考'], 'gjyskzk gjzd sk'),
  item('interaction-telemetry', 'interaction', '上下文水位胶囊', '在输入台显示当前工位 Token 与缓存命中水位', ['telemetry', 'context', 'token', 'cache', '水位', '缓存'], 'sxwswjn sw token'),
  item('interaction-briefing', 'interaction', '子任务完工汇报方式', '选择总秘主动大白话汇报或仅展示回执', ['briefing', 'report', 'receipt', '汇报', '完工', '回执'], 'zrwgwgb wghb hb'),
  item('personalization-about', 'personalization', '关于你（用户画像）', '设置称呼、职业角色与沟通偏好背景', ['profile', 'nickname', 'occupation', 'about', '个性化', '称呼', '画像'], 'gyn gxh yhnc'),
  item('personalization-rules', 'personalization', '全局 Agent 规则', '填写对总秘和工位生效的全局协作约束（16 KB）', ['rules', 'instructions', 'global', '规则', '约束', '提示词'], 'qjgz gz agent'),
  item('personalization-review-rules', 'personalization', '代码审查准则', '补充独立审查员复核 Diff 时的红线与检查清单（8 KB）', ['review', 'rules', 'diff', '审查', '准则', '代码审查'], 'dmsczz sczz review'),
  item('routing-approval', 'routing', '全局审批档位与 Token 熔断', '配置 always-ask / smart-auto / full-trust 与单任务上限', ['approval', 'budget', 'token', '审批', '档位', '熔断'], 'qjspdw spdw sp'),
  item('routing-thinking', 'routing', '角色模型、思考深度与 BYOK 池', '配置五角色主备模型、thinkingLevel 与多密钥轮换池', ['model', 'thinking', 'byok', 'provider', 'pool', '路由', '密钥', '模型'], 'jsmxsksd sksd byok ly'),
  item('harnesses-advanced', 'harnesses', '本机 CLI 执行器测通与覆盖', '探测并测通 Pi/Claude/Codex/ACP，配置命令路径与默认引擎', ['harness', 'cli', 'probe', 'override', '执行器', '测通', '预设'], 'zxq zxqct cli ct'),
  item('compaction-auto', 'compaction', '上下文自动压缩', '设置 Pi 引擎自动压缩开关、预留与保留 Token 阈值', ['compaction', 'reserveTokens', 'keepRecentTokens', '压缩', '上下文', '阈值'], 'sxwzdys zdys ys'),
  item('compaction-cache', 'compaction', '缓存预热（cacheWarming）', '选择 off / streaming / idle 以减少长会话缓存失效', ['cache', 'warming', '缓存', '预热', '保活'], 'hcyr hc cache'),
  item('review-delivery', 'compaction', '独立 Diff 复核触发策略', '按风险自动分级、每次改动触发或仅零 Token 护栏', ['review', 'diff', 'delivery', '复核', '审查'], 'dlfh fh diff'),
  item('review-advisor', 'compaction', '独立顾问介入策略', '关闭、按需呼叫或中高风险交付前强制顾问复核', ['advisor', 'review', '顾问', '复核', '独立顾问'], 'dlgw gw advisor'),
  item('workspaces-advanced', 'workspaces', '工作区与 Worktree 配置', '管理仓库路径、并发上限、验证命令、分支前缀与隔离等级', ['workspace', 'repo', 'worktree', 'concurrency', '工作区', '仓库', '并发'], 'gzq ck wt bf'),
  item('connectors-panel', 'connectors', '连接器与 MCP 服务', 'API 接口、SSH 远端主机与外部软件 MCP 服务配置', ['connector', 'mcp', 'ssh', 'api', 'oauth', '连接器'], 'ljq mcp ssh'),
  item('vault-panel', 'vault', '安全存储与保险箱', '本地 AES-256-GCM 零明文凭据保险箱、TLS 证书对与托管密钥总览', ['vault', 'token', 'tls', 'secret', '安全存储', '保险箱', '证书', '凭据'], 'aqcc bxj zs pj'),
  item('skills-panel', 'skills', '技能（Skills）管理', '启停本机与工作区技能包', ['skills', '技能', '扩展'], 'jn skills'),
  item('recipes-panel', 'recipes', '工作流配方', '审阅、启停与运行多步骤工作流配方草稿', ['workflow', 'recipe', 'draft', '工作流', '配方', '草稿'], 'gzlpf gzl pf'),
  item('permissions-default-policy', 'permissions', '全局审批默认策略', '统一配置默认审批档位与单任务熔断预算，覆盖本地与外部执行面', ['permissions', 'approval', 'policy', '权限', '审批策略', '默认策略'], 'qx spcl mrcl'),
  item('permissions-surfaces', 'permissions', '四执行面授权管理', '按本地工位、外部连接器、MCP 服务与自动化流程审视并撤销已记住授权', ['permissions', 'grants', 'revoke', '权限', '授权', '授权管理', '撤销'], 'qx sqgl sq'),
  item('permissions-reset', 'permissions', '一键重置授权为默认', '清空全部会话级与长期已记住授权并写入 M0 审计事件，可选恢复默认审批档位', ['permissions', 'reset', 'revoke', '权限', '一键重置', '恢复默认', '重置授权'], 'qx yjcz czsq'),
  item('memory-panel', 'memory', '长期记忆治理', '待确认记忆、自动巩固、召回验证与 Git 版本回滚', ['memory', 'consolidate', 'rollback', '记忆', '巩固', '回滚'], 'cqjy jy hg'),
  item('modules-panel', 'modules', '护栏与沉淀（Modules）', '四阶段生命周期轨道、Hook 规则启停与配对回放验证', ['guard', 'hook', 'module', 'deposit', 'eval', '护栏', '沉淀', '回放'], 'hl cd hook hf'),
  item('ops-panel', 'ops', '运维体检、联网与推送通知', 'Doctor 体检、联网检索、零 Token 巡检、温度校准与通知渠道', ['doctor', 'ops', 'websearch', 'patrol', 'notify', '运维', '体检', '巡检', '通知'], 'ywtj yw tj lwjs xj tz'),
]

function normalizeQuery(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/\u3000/g, ' ')
    .replace(/[\uFF01-\uFF5E]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0))
    .replace(/\s+/g, ' ')
}

function isSubsequence(needle: string, haystack: string): boolean {
  if (!needle) return false
  let i = 0
  for (let j = 0; j < haystack.length && i < needle.length; j++) {
    if (haystack[j] === needle[i]) i++
  }
  return i === needle.length
}

function scoreToken(entry: SettingsSearchEntry, token: string): number {
  const title = normalizeQuery(entry.title)
  const desc = normalizeQuery(entry.desc)
  const section = normalizeQuery(`${entry.groupLabel} ${entry.sectionLabel}`)
  const kws = entry.keywords.map(normalizeQuery)
  const pyTokens = normalizeQuery(entry.pinyinInitials).split(' ').filter(Boolean)
  if (title === token) return 120
  if (title.startsWith(token)) return 100
  if (title.includes(token)) return 85
  if (kws.some(k => k === token) || pyTokens.some(p => p === token)) return 76
  if (kws.some(k => k.startsWith(token)) || pyTokens.some(p => p.startsWith(token))) return 68
  if (kws.some(k => k.includes(token)) || pyTokens.some(p => p.includes(token))) return 60
  if (desc.includes(token)) return 42
  if (section.includes(token)) return 36
  if (isSubsequence(token, pyTokens.join('')) || isSubsequence(token, title)) return 22
  return 0
}

export function searchSettingsCatalog(
  query: string,
  opts?: { readonly includeRecipes?: boolean },
): readonly SettingsSearchHit[] {
  const normalized = normalizeQuery(query)
  if (!normalized) return []
  const tokens = normalized.split(' ').filter(Boolean)
  const includeRecipes = Boolean(opts?.includeRecipes)
  const hits: Array<SettingsSearchHit & { readonly order: number }> = []
  CATALOG.forEach((entry, order) => {
    if (entry.sectionId === 'recipes' && !includeRecipes) return
    let total = 0
    for (const tok of tokens) {
      const s = scoreToken(entry, tok)
      if (s === 0) return
      total += s
    }
    hits.push({ ...entry, score: total, order })
  })
  return hits.sort((a, b) => b.score - a.score || a.order - b.order).map(({ order: _, ...rest }) => rest)
}

export function resolveInitialSection(
  initialTab: GovTabId,
  opts: {
    readonly explicit?: GovSectionId
    readonly subModules?: 'skills'
    readonly subConnectors?: 'mcp'
    readonly subSettings?: 'ops'
  },
): GovSectionId {
  if (opts.explicit) return opts.explicit
  if (initialTab === 'memory') return 'memory'
  if (initialTab === 'modules') return opts.subModules === 'skills' ? 'skills' : 'modules'
  if (initialTab === 'recipes') return 'recipes'
  if (initialTab === 'connectors') return 'connectors'
  return opts.subSettings === 'ops' ? 'ops' : 'routing'
}
