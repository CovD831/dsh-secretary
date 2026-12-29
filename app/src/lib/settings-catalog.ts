/** 4 组 12 实分区设置目录与中英拼音模糊检索（零索引密钥明文）。 */
import type { GovTabId } from '../components/governance/GovernanceModal'
import { normalizeGovSection, type GovSectionId } from './gov-deep-link'

export type SettingsGroupId = 'primary' | 'advanced'
export type SettingsNavGroupId = 'assets' | 'executors' | 'trust' | 'personal'

export const SETTINGS_NAV_GROUPS: readonly { readonly id: SettingsNavGroupId; readonly label: string }[] = [
  { id: 'assets', label: '资产与模型' },
  { id: 'executors', label: '执行器与能力' },
  { id: 'trust', label: '信任与记忆' },
  { id: 'personal', label: '个人与维护' },
]

export interface SettingsSectionDef {
  readonly id: GovSectionId
  readonly group: SettingsGroupId
  readonly navGroup: SettingsNavGroupId
  readonly label: string
  readonly desc: string
  readonly conditional?: boolean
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
  readonly pinyinFull?: string
}

export interface SettingsSearchHit extends SettingsSearchEntry {
  readonly score: number
}

export const SETTINGS_PRIMARY_SECTIONS: readonly SettingsSectionDef[] = [
  { id: 'routing', group: 'primary', navGroup: 'assets', label: '模型与生成', desc: 'API Key 与订阅双视图、6 模态过滤、角色路由与上下文压缩' },
  { id: 'connectors', group: 'primary', navGroup: 'assets', label: '连接器与凭据卡', desc: '外部 API、SSH 主机、账号工位与 Muse 远端出口' },
  { id: 'vault', group: 'primary', navGroup: 'assets', label: '私人凭据箱', desc: '物理隔离的密码、两步验证、证书与安全笔记' },
  { id: 'workspaces', group: 'primary', navGroup: 'assets', label: '工作区与素材库', desc: 'Git 仓库隔离、通用空间与生成素材库存储' },
  { id: 'harnesses', group: 'primary', navGroup: 'executors', label: '原生执行器', desc: 'Codex、agy、Pi、OpenCode 探活与能力对等矩阵' },
  { id: 'skills', group: 'primary', navGroup: 'executors', label: '技能与 MCP', desc: '三层技能归属与外部 CLI 专用本机 MCP 桥' },
  { id: 'permissions', group: 'primary', navGroup: 'trust', label: '授权与预算闸', desc: '三类资产策略档位、80%/100% 预算硬停与授权撤销' },
  { id: 'memory', group: 'primary', navGroup: 'trust', label: '长期记忆', desc: '四级真源裁决序、资产知识、冲突确认与历史回滚' },
  { id: 'general', group: 'primary', navGroup: 'personal', label: '通用与外观', desc: '色板、字号密度、发送快捷键与汇报方式' },
  { id: 'personalization', group: 'primary', navGroup: 'personal', label: '个性化与协作规则', desc: '称呼画像、全局协作约束与独立审查准则' },
  { id: 'remote', group: 'primary', navGroup: 'personal', label: '远程接入与监控', desc: '手机扫码配对、隧道中继、边缘信箱与显式勾选群聊监控' },
  { id: 'ops', group: 'primary', navGroup: 'personal', label: '体检、存储与冻结项', desc: '系统体检、存储瘦身、巡检护栏与远期实验折叠区' },
]

export const SETTINGS_ADVANCED_SECTIONS: readonly SettingsSectionDef[] = []

const GROUP_LABEL_MAP = new Map<SettingsNavGroupId, string>(SETTINGS_NAV_GROUPS.map(g => [g.id, g.label]))
const SECTION_MAP = new Map<GovSectionId, SettingsSectionDef>(SETTINGS_PRIMARY_SECTIONS.map(s => [s.id, s]))

export function isAdvancedSection(_id: GovSectionId): boolean {
  return false
}

export function findSettingsSection(id: GovSectionId): SettingsSectionDef {
  const norm = normalizeGovSection(id)
  return SECTION_MAP.get(norm) ?? SETTINGS_PRIMARY_SECTIONS.find(s => s.id === 'general')!
}

function item(
  id: string,
  sectionId: GovSectionId,
  title: string,
  desc: string,
  keywords: readonly string[],
  pinyinInitials: string,
  pinyinFull = '',
): SettingsSearchEntry {
  const sec = findSettingsSection(sectionId)
  const groupLabel = GROUP_LABEL_MAP.get(sec.navGroup) ?? '设置'
  return { id, sectionId: sec.id, groupLabel, sectionLabel: sec.label, title, desc, keywords, pinyinInitials, pinyinFull }
}

const CATALOG: readonly SettingsSearchEntry[] = [
  item('appearance-theme', 'general', '明暗模式', '切换深夜胡桃暗色、日光宣纸浅色或跟随系统', ['theme', 'dark', 'light', 'system', '主题', '暗色', '亮色', '夜间', '外观'], 'mmms zt ah wgypp', 'waiguan mingan zhuti moshi anse liangse yejian'),
  item('appearance-palette', 'general', '界面色板', '暖宣纸、纯粹石墨或暖陶方案', ['palette', 'atelier', 'graphite', 'terracotta', '色板', '主题包', '外观'], 'jmsb ztb wgypp', 'waiguan zhuti seban zhutibao peise'),
  item('appearance-accent', 'general', '强调色', '主按钮与焦点强调色', ['accent', 'color', 'ink', 'sage', 'slate', 'brass', 'rust', '颜色', '按钮色'], 'qds ys', 'waiguan qiangdiaose yanse anniu'),
  item('appearance-font', 'general', '界面与代码字号', '独立调节对话正文和代码输出字号比例', ['font', 'size', 'code', '字体', '字号', '排版'], 'jmdmzh zh zt pb', 'waiguan ziti zihao paiban daima'),
  item('appearance-layout', 'general', '界面密度与列宽', '控制按钮行高密度及对话居中最大列宽', ['density', 'width', 'compact', 'comfortable', 'wide', '密度', '列宽', '布局'], 'jmmdylk md lk bj', 'waiguan midu liekuan buju'),
  item('interaction-sendkey', 'general', '发送快捷键', '按 Enter 发送、多行时 ⌘Enter 或总是 ⌘Enter 发送', ['send', 'enter', 'hotkey', 'shortcut', '回车', '发送'], 'fskjj kj kjj hc', 'tongyong fasong kuaijiejian huiche'),
  item('interaction-followup', 'general', '运行中跟进策略', '默认立即插队或排入下一轮队列', ['steer', 'queue', 'followup', '插队', '排队', '队列'], 'yxzgjcl gj cd pd dl', 'tongyong genjin celue chadui paidui duilie'),
  item('interaction-tools', 'general', '工具与思考过程展开', '控制回合工具调用与思考明细是否默认展开', ['tools', 'expand', 'collapse', '工具', '折叠', '展开', '思考'], 'gjyskzk gjzd sk', 'tongyong gongju zhedie zhankai sikao'),
  item('interaction-telemetry', 'general', '上下文水位胶囊', '在输入台显示当前工位 Token 与缓存命中水位', ['telemetry', 'context', 'token', 'cache', '水位', '缓存'], 'sxwswjn sw token', 'tongyong shangxiawen shuiwei huancun'),
  item('interaction-briefing', 'general', '子任务完工汇报方式', '选择总秘主动大白话汇报或仅展示回执', ['briefing', 'report', 'receipt', '汇报', '完工', '回执'], 'zrwgwgb wghb hb', 'tongyong huibao wangong huizhi'),
  item('personalization-about', 'personalization', '关于你', '设置称呼、职业角色与沟通偏好背景', ['profile', 'nickname', 'occupation', 'about', '个性化', '称呼', '画像'], 'gyn gxh yhnc', 'gexinghua guanyuni chenghu huaxiang'),
  item('personalization-rules', 'personalization', '全局协作规则', '填写对总秘和工位生效的全局协作约束', ['rules', 'instructions', 'global', '规则', '约束', '提示词'], 'qjgz gz agent', 'gexinghua quanju xiezuo guize yueshu'),
  item('personalization-review-rules', 'personalization', '代码审查准则', '补充独立审查员复核变更时的红线与检查清单', ['review', 'rules', 'diff', '审查', '准则', '代码审查'], 'dmsczz sczz review', 'gexinghua daima shencha zhunze'),
  item('model-modalities', 'routing', 'API Key 与订阅 · 6 模态目录', '按接入方式与文本/代码/图像/视频/音频/向量过滤模型并配置角色分配', ['model', 'subscription', 'api', 'image', 'video', 'audio', '模态', '订阅', '生图', '视频'], 'mxmt dy st sp', 'moxing motai dingyue shengtu shipin'),
  item('routing-subagents', 'routing', '子代理并发与递归深度', '设置全局并行 Worktree 与子代理数量上限及嵌套深度', ['subagent', 'concurrency', 'depth', 'parallel', 'worktree', '子代理', '并发', '递归', '工蜂'], 'zdl zdlbf dg bf wt', 'zidaili bingfa digui gongfeng'),
  item('routing-thinking', 'routing', '角色模型、思考深度与密钥池', '配置五角色主备模型、思考深度与多密钥轮换池', ['model', 'thinking', 'byok', 'provider', 'pool', '路由', '密钥', '模型'], 'jsmxsksd sksd byok ly', 'moxing luyou miyao sikao shendu'),
  item('compaction-auto', 'routing', '上下文自动压缩', '设置自动压缩开关、预留与保留 Token 阈值', ['compaction', 'reserveTokens', 'keepRecentTokens', '压缩', '上下文', '阈值'], 'sxwzdys zdys ys', 'yasuo shangxiawen yuzhi zidongyasuo'),
  item('compaction-cache', 'routing', '长会话缓存保活', '选择关闭、流式保活或空闲预热以减少缓存失效', ['cache', 'warming', '缓存', '预热', '保活'], 'hcyr hc cache', 'shangxiawen huancun yure baohuo'),
  item('review-delivery', 'routing', '独立变更复核策略', '按风险自动分级、每次改动必审或仅基础护栏', ['review', 'diff', 'delivery', '复核', '审查'], 'dlfh fh diff', 'fuhe shencha biangeng'),
  item('review-advisor', 'routing', '独立顾问介入策略', '关闭、按需呼叫或中高风险交付前强制复核', ['advisor', 'review', '顾问', '复核', '独立顾问'], 'dlgw gw advisor', 'fuhe guwen duliguwen shencha'),
  item('harnesses-advanced', 'harnesses', '原生执行器探活与能力矩阵', '探测 Codex、agy、Pi、OpenCode 等 CLI 并查看能力对等矩阵', ['harness', 'cli', 'probe', 'codex', 'agy', 'opencode', '执行器', '测通', '对等'], 'zxq zxqct cli ct', 'zhixingqi cetong duideng'),
  item('workspaces-advanced', 'workspaces', '工作区与隔离配置', '管理仓库路径、默认 Worktree 隔离、验证命令与隔离等级', ['workspace', 'repo', 'worktree', '工作区', '仓库'], 'gzq ck wt', 'gongzuoqu cangku geli'),
  item('media-library', 'workspaces', '生成素材库存储与清理', '管理 stateDir/media-blobs 媒体产物目录与引用 GC', ['media', 'blobs', 'artifacts', 'gc', '素材', '图片', '视频', '清理'], 'sck sc ql', 'sucaiku sucai qingli'),
  item('connectors-panel', 'connectors', '连接器、账号工位与 Muse', '接口、远端主机、账号工位、Muse 远端出口与策略预设', ['connector', 'ssh', 'api', 'oauth', 'account', 'muse', 'xiaohongshu', 'douyin', '连接器', '账号', '工位'], 'ljq ssh zhgw muse', 'lianjieqi zhanghaogongwei'),
  item('vault-panel', 'vault', '私人凭据箱', '物理隔离的密码、两步验证、SSH 私钥、证书与安全笔记', ['vault', 'token', 'tls', 'secret', 'password', 'totp', '安全存储', '凭据箱', '密码', '密码库'], 'aqcc bxj zs pj mm srpjx', 'mima mimaku siren pingjuxiang baoxianxiang'),
  item('skills-panel', 'skills', '三层技能与本机 MCP 桥', '仓库原生/中央自有/本机引用技能管理与外部 CLI 本机 MCP 桥', ['skills', 'mcp', 'context7', '技能', '桥接', '扩展'], 'jn mcp skills', 'jineng qiaojie kuozhan'),
  item('asset-policy-defaults', 'permissions', '三类高风险资产策略档位', '为连接器、模型、MCP 分别设定只读 / 标准 / 严格预设', ['asset', 'policy', 'readonly', 'standard', 'strict', '资产策略', '预设'], 'zcl cl dw', 'zichan celue dangwei'),
  item('permissions-default-policy', 'permissions', '全局审批档位与熔断上限', '统一配置默认审批档位与单任务 Token 熔断上限', ['permissions', 'approval', 'policy', '权限', '审批策略', '审批档位'], 'qx spcl mrcl spdw sp', 'quanxian shenpi dangwei celue'),
  item('budget-watermarks', 'permissions', '预算硬停闸与次数保护', '80% 预警与 100% 请求前硬停，未计量调用按次数保护', ['budget', 'watermark', 'unmeasured', '预算', '硬停', '水位', '未计量'], 'ys yt sw wjl', 'yusuan yingting shuiwei weijiliang'),
  item('permissions-surfaces', 'permissions', '四执行面授权管理', '审视并撤销已记住授权、连接器与 MCP 放行范围', ['permissions', 'grants', 'revoke', '权限', '授权', '撤销'], 'qx sqgl sq', 'quanxian shouquan chexiao'),
  item('permissions-reset', 'permissions', '一键重置授权为默认', '清空全部已记住授权并写入审计事件，可选恢复默认审批档位', ['permissions', 'reset', 'revoke', '权限', '一键重置', '恢复默认'], 'qx yjcz czsq', 'quanxian chongzhi yijianchongzhi'),
  item('memory-panel', 'memory', '长期记忆', '四级真源裁决序、资产知识、待确认冲突与历史回滚', ['memory', 'consolidate', 'rollback', 'asset', '记忆', '巩固', '回滚', '资产'], 'cqjy jy hg', 'jiyi changqijiyi gonggu huigun'),
  item('ops-remote-access', 'remote', '远程接入与边缘信箱', '手机扫码配对、cloudflared 隧道、Tailscale 与 VPS 边缘信箱', ['tailscale', 'remote', 'relay', 'tunnel', 'cloudflared', 'vps', 'mobile', '远程', '手机配对', '中继', '隧道', '边缘信箱'], 'sjpd ycjr yc zj ts sd byxx', 'shouji peidui yuancheng jieru zhongji suidao bianyuanxinxiang'),
  item('ops-inbound-signals', 'remote', '群聊监控与通知推送', '仅显式勾选 App 的群聊监控、FDA 授权与 Webhook 推送', ['im-monitor', 'wechat', 'qq', 'telegram', 'fda', 'notification', '群聊', '监控', '微信', '通知'], 'qljb qljk wx fda tz', 'qunliao jiankong weixin tongzhi'),
  item('ops-panel', 'ops', '系统体检、联网与定时巡检', '系统体检、联网检索、定时巡检与审批信任温度校准', ['doctor', 'ops', 'websearch', 'patrol', '体检', '联网', '巡检'], 'ywtj yw tj lwjs xj', 'yunwei tijian xunjian lianwang'),
  item('ops-storage', 'ops', '存储与瘦身', '扫描状态目录体积、安全回收托管缓存与清理旧会话', ['storage', 'worktree', 'cleanup', '清理', '瘦身', '存储'], 'ccss ql ss cc', 'cunchu shoushen qingli'),
  item('modules-panel', 'ops', '护栏与沉淀', '四阶段生命周期轨道、钩子规则启停与配对回放验证', ['guard', 'hook', 'module', 'deposit', 'eval', '护栏', '沉淀', '回放'], 'hl cd hook hf', 'hulan chendian huifang guize'),
  item('recipes-panel', 'ops', '工作流配方（冻结实验）', '审阅、启停与运行多步骤工作流配方草稿', ['workflow', 'recipe', 'draft', '工作流', '配方', '草稿', '远期', '实验'], 'gzlpf gzl pf sy', 'gongzuoliu peifang caogao'),
  item('ops-interconnect', 'ops', '外部互联与能力包（冻结实验）', '外部智能体互联开关、访问令牌与能力分享包导入导出', ['a2a', 'interconnect', 'agentpack', '互联', '能力包', '令牌', '远期', '实验'], 'wbznt hl nlb lp sy', 'hulian nenglibao lingpai'),
]

function normalizeQuery(raw: string): string {
  return raw
    .trim().toLowerCase()
    .replace(/\u3000/g, ' ')
    .replace(/[\uFF01-\uFF5E]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0))
    .replace(/\s+/g, ' ')
}

function isSubsequence(needle: string, haystack: string): boolean {
  if (!needle) return false
  let i = 0
  for (let j = 0; j < haystack.length && i < needle.length; j++) if (haystack[j] === needle[i]) i++
  return i === needle.length
}

function scoreToken(entry: SettingsSearchEntry, token: string): number {
  const title = normalizeQuery(entry.title)
  const desc = normalizeQuery(entry.desc)
  const section = normalizeQuery(`${entry.groupLabel} ${entry.sectionLabel}`)
  const kws = entry.keywords.map(normalizeQuery)
  const pyTokens = normalizeQuery(entry.pinyinInitials).split(' ').filter(Boolean)
  const fullPyTokens = normalizeQuery(entry.pinyinFull ?? '').split(' ').filter(Boolean)
  if (title === token) return 120
  if (title.startsWith(token)) return 100
  if (title.includes(token)) return 85
  if (kws.some(k => k === token) || pyTokens.some(p => p === token) || fullPyTokens.some(p => p === token)) return 76
  if (kws.some(k => k.startsWith(token)) || pyTokens.some(p => p.startsWith(token)) || (token.length >= 2 && fullPyTokens.some(p => p.startsWith(token)))) return 68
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
    if (entry.id === 'recipes-panel' && !includeRecipes) return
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
    readonly subConnectors?: 'mcp' | 'accounts' | 'im-monitor'
    readonly subSettings?: 'ops'
  },
): GovSectionId {
  if (opts.explicit) return normalizeGovSection(opts.explicit)
  if (initialTab === 'memory') return 'memory'
  if (initialTab === 'modules') return opts.subModules === 'skills' ? 'skills' : 'ops'
  if (initialTab === 'recipes') return 'ops'
  if (initialTab === 'connectors') {
    if (opts.subConnectors === 'mcp') return 'skills'
    if (opts.subConnectors === 'im-monitor') return 'remote'
    return 'connectors'
  }
  return opts.subSettings === 'ops' ? 'ops' : 'general'
}
