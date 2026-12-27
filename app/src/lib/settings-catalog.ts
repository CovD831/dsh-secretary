import type { GovTabId } from '../components/governance/GovernanceModal'
import { normalizeGovSection, type GovSectionId } from './gov-deep-link'

export type SettingsGroupId = 'primary' | 'advanced'
export type SettingsNavGroupId = 'basic' | 'workspace' | 'security'

export const SETTINGS_NAV_GROUPS: readonly { readonly id: SettingsNavGroupId; readonly label: string }[] = [
  { id: 'basic', label: '基础' },
  { id: 'workspace', label: '模型与工作区' },
  { id: 'security', label: '连接与安全' },
]

export interface SettingsSectionDef {
  readonly id: GovSectionId
  readonly group: SettingsGroupId
  readonly navGroup?: SettingsNavGroupId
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
  { id: 'general', group: 'primary', navGroup: 'basic', label: '通用', desc: '外观色板、字号密度与快捷键' },
  { id: 'personalization', group: 'primary', navGroup: 'basic', label: '个性化', desc: '称呼、全局规则与审查准则' },
  { id: 'routing', group: 'primary', navGroup: 'workspace', label: '模型', desc: '五角色主备模型与子代理并发' },
  { id: 'workspaces', group: 'primary', navGroup: 'workspace', label: '工作区', desc: '仓库目录与 Worktree 隔离' },
  { id: 'connectors', group: 'primary', navGroup: 'security', label: '连接器', desc: '接口、远端主机与外部服务' },
  { id: 'vault', group: 'primary', navGroup: 'security', label: '安全存储', desc: '加密凭据箱、证书与托管密钥' },
  { id: 'permissions', group: 'primary', navGroup: 'security', label: '权限', desc: '审批档位、熔断预算与授权' },
  { id: 'memory', group: 'primary', navGroup: 'security', label: '记忆', desc: '待确认记忆、整理与回滚' },
]

export const SETTINGS_ADVANCED_SECTIONS: readonly SettingsSectionDef[] = [
  { id: 'harnesses', group: 'advanced', label: '执行器', desc: '本机命令行执行器测通、默认引擎与覆盖配置。' },
  { id: 'compaction', group: 'advanced', label: '上下文与复核', desc: '自动压缩阈值、缓存保活、独立审查与顾问介入。' },
  { id: 'skills', group: 'advanced', label: '技能', desc: '本机与工作区技能包启停管理。' },
  { id: 'modules', group: 'advanced', label: '护栏与沉淀', desc: '四阶段生命周期轨道、钩子规则与回放验证。' },
  { id: 'recipes', group: 'advanced', label: '工作流配方', desc: '多步骤自动化配方草稿审阅与启停管理。', conditional: true },
  { id: 'ops', group: 'advanced', label: '运维与通知', desc: '系统体检、联网检索、定时巡检与通知渠道。' },
]

const ALL_SECTIONS: readonly SettingsSectionDef[] = [...SETTINGS_PRIMARY_SECTIONS, ...SETTINGS_ADVANCED_SECTIONS]
const SECTION_MAP = new Map<GovSectionId, SettingsSectionDef>(ALL_SECTIONS.map(s => [s.id, s]))

export function isAdvancedSection(id: GovSectionId): boolean {
  return findSettingsSection(id).group === 'advanced'
}

export function findSettingsSection(id: GovSectionId): SettingsSectionDef {
  const norm = normalizeGovSection(id)
  return SECTION_MAP.get(norm) ?? SETTINGS_PRIMARY_SECTIONS[0]!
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
  const groupLabel = sec.group === 'advanced' ? '高级' : '设置'
  return { id, sectionId: sec.id, groupLabel, sectionLabel: sec.label, title, desc, keywords, pinyinInitials, pinyinFull }
}

const CATALOG: readonly SettingsSearchEntry[] = [
  item('appearance-theme', 'general', '明暗模式', '切换深夜胡桃暗色、日光宣纸浅色或跟随系统', ['theme', 'dark', 'light', 'system', '主题', '暗色', '亮色', '夜间', '外观'], 'mmms zt ah wgypp', 'waiguan mingan zhuti moshi anse liangse yejian'),
  item('appearance-palette', 'general', '界面色板', '雾蓝冷灰、纯粹石墨、胡桃书房或暖陶方案', ['palette', 'mist', 'atelier', 'graphite', 'terracotta', '色板', '主题包', '雾蓝', '外观'], 'jxztb ztb wl wgypp', 'waiguan zhuti seban zhutibao peise wulan'),
  item('appearance-accent', 'general', '强调色', '主按钮与焦点强调色', ['accent', 'mist', 'color', 'ink', 'sage', 'slate', 'brass', 'rust', '颜色', '按钮色'], 'qds ys', 'waiguan qiangdiaose yanse anniu'),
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
  item('routing-subagents', 'routing', '子代理并发与递归深度', '设置全局并行 Worktree 与子代理数量上限及子代理嵌套召唤深度', ['subagent', 'concurrency', 'depth', 'recursion', 'parallel', 'worktree', '子代理', '并发', '递归', '嵌套', '工蜂'], 'zdl zdlbf dg bf wt', 'zidaili bingfa digui qiantao gongfeng'),
  item('routing-thinking', 'routing', '角色模型、思考深度与密钥池', '配置五角色主备模型、思考深度与多密钥轮换池', ['model', 'thinking', 'byok', 'provider', 'pool', '路由', '密钥', '模型'], 'jsmxsksd sksd byok ly', 'moxing luyou miyao sikao shendu'),
  item('harnesses-advanced', 'harnesses', '本机执行器测通与覆盖', '探测并测通各执行器，配置命令路径与默认引擎', ['harness', 'cli', 'probe', 'override', '执行器', '测通', '预设'], 'zxq zxqct cli ct', 'zhixingqi cetong yushe fugai'),
  item('compaction-auto', 'compaction', '上下文自动压缩', '设置自动压缩开关、预留与保留 Token 阈值', ['compaction', 'reserveTokens', 'keepRecentTokens', '压缩', '上下文', '阈值'], 'sxwzdys zdys ys', 'yasuo shangxiawen yuzhi zidongyasuo'),
  item('compaction-cache', 'compaction', '长会话缓存保活', '选择关闭、流式保活或空闲预热以减少缓存失效', ['cache', 'warming', '缓存', '预热', '保活'], 'hcyr hc cache', 'shangxiawen huancun yure baohuo'),
  item('review-delivery', 'compaction', '独立变更复核策略', '按风险自动分级、每次改动必审或仅基础护栏', ['review', 'diff', 'delivery', '复核', '审查'], 'dlfh fh diff', 'fuhe shencha biangeng'),
  item('review-advisor', 'compaction', '独立顾问介入策略', '关闭、按需呼叫或中高风险交付前强制复核', ['advisor', 'review', '顾问', '复核', '独立顾问'], 'dlgw gw advisor', 'fuhe guwen duliguwen shencha'),
  item('workspaces-advanced', 'workspaces', '工作区与隔离配置', '管理仓库路径、默认 Worktree 隔离、验证命令、分支前缀与隔离等级', ['workspace', 'repo', 'worktree', '工作区', '仓库'], 'gzq ck wt', 'gongzuoqu cangku geli'),
  item('connectors-panel', 'connectors', '连接器与账号工位', '接口、远端主机、外部软件服务与持久运营账号工位', ['connector', 'mcp', 'ssh', 'api', 'oauth', 'account', 'browser', 'xiaohongshu', 'douyin', 'goofish', '连接器', '账号', '工位', '小红书', '抖音', '闲鱼'], 'ljq mcp ssh zhgw xhs dy xy', 'lianjieqi waibufuwu zhanghaogongwei xiaohongshu douyin xianyu'),
  item('vault-panel', 'vault', '安全存储与凭据箱', '本地加密凭据箱、证书对与托管密钥总览', ['vault', 'token', 'tls', 'secret', '安全存储', '保险箱', '证书', '凭据', '密码', '密码库', '登录密码', '两步验证', '安全笔记', 'password', 'totp', 'login', 'note'], 'aqcc bxj zs pj mm mmk lbyz aqbj', 'mima mimaku anquancunchu pingju baoxianxiang zhengshu liangbuyanzheng anquanbiji'),
  item('skills-panel', 'skills', '技能管理', '启停本机与工作区技能包', ['skills', '技能', '扩展'], 'jn skills', 'jineng kuozhan'),
  item('recipes-panel', 'recipes', '工作流配方', '审阅、启停与运行多步骤工作流配方草稿', ['workflow', 'recipe', 'draft', '工作流', '配方', '草稿'], 'gzlpf gzl pf', 'gongzuoliu peifang caogao'),
  item('permissions-default-policy', 'permissions', '全局审批档位与熔断预算', '统一配置默认审批档位与单任务熔断预算，覆盖本地与外部执行面', ['permissions', 'approval', 'budget', 'token', 'policy', '权限', '审批策略', '审批档位', '默认策略', '熔断'], 'qx spcl mrcl qjspdw spdw sp', 'quanxian shenpi dangwei celue rongduan yusuan'),
  item('permissions-surfaces', 'permissions', '四执行面授权管理', '按本地工位、外部连接器、MCP 服务与自动化流程审视并撤销已记住授权', ['permissions', 'grants', 'revoke', '权限', '授权', '授权管理', '撤销'], 'qx sqgl sq', 'quanxian shouquan chexiao zhixingmian'),
  item('permissions-reset', 'permissions', '一键重置授权为默认', '清空全部会话级与长期已记住授权并写入审计事件，可选恢复默认审批档位', ['permissions', 'reset', 'revoke', '权限', '一键重置', '恢复默认', '重置授权'], 'qx yjcz czsq', 'quanxian chongzhi yijianchongzhi huifumoren'),
  item('memory-panel', 'memory', '长期记忆', '待确认记忆、自动整理、召回验证与历史回滚', ['memory', 'consolidate', 'rollback', '记忆', '巩固', '回滚'], 'cqjy jy hg', 'jiyi changqijiyi gonggu huigun'),
  item('modules-panel', 'modules', '护栏与沉淀', '四阶段生命周期轨道、钩子规则启停与配对回放验证', ['guard', 'hook', 'module', 'deposit', 'eval', '护栏', '沉淀', '回放'], 'hl cd hook hf', 'hulan chendian huifang guize'),
  item('ops-panel', 'ops', '运维体检、联网与推送通知', '系统体检、联网检索、定时巡检、温度校准与通知渠道', ['doctor', 'ops', 'websearch', 'patrol', 'notify', '运维', '体检', '巡检', '通知'], 'ywtj yw tj lwjs xj tz', 'yunwei tijian xunjian tongzhi lianwang'),
  item('ops-storage', 'ops', '存储与瘦身', '扫描状态目录体积、安全回收托管缓存与二步确认清理陈旧外部历史', ['storage', 'worktree', 'cleanup', 'claude', 'codex', 'antigravity', '清理', '瘦身', '存储', '体积'], 'ccss ql ss cc tj', 'cunchu shoushen qingli tiji'),
  item('ops-inbound-signals', 'connectors', '本机群聊监控与通知库授权', '内置微信/QQ/Telegram 群聊监控、收件箱分级分流、分群档位与跨机推送', ['im-monitor', 'im-gateway', 'wechat', 'qq', 'telegram', 'onebot', 'usernoted', 'fda', 'webhook', 'signal', 'digest', '群聊', '监控', '群聊监控', '微信', '完全磁盘访问', '授权', '情报', '入站', '收件箱', '分群档位', '点名', '聚合'], 'qljb qljk wx fda sq sjx', 'qunliao jiankong weixin wanquan cipan fangwen shouquan qingbao ruzhan shoujianxiang fenqun dangwei dianming juhe'),
  item('ops-interconnect', 'ops', '外部智能体互联与能力包', '外部互联开关、外交访问令牌签发撤销与能力分享包导出预览安全导入', ['a2a', 'interconnect', 'agentpack', 'agent-pack', '互联', '能力包', '能力分享包', '令牌', '外交'], 'wbznt hl nlb lp', 'hulian nenglibao lingpai waibu zhinengti'),
  item('ops-remote-access', 'ops', '手机配对与远程接入', '管理手机端扫码配对、公网隧道、多设备中继与局域网跨机组网', ['tailscale', 'remote', 'relay', 'tunnel', 'mobile', 'pairing', 'lan', '远程', '远程接入', '手机配对', '中继', '隧道', '内网穿透', '组网'], 'sjpd ycjr yc zj ts', 'shouji peidui yuancheng jieru zhongji suidao zuwang tailscale'),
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
    readonly subConnectors?: 'mcp' | 'accounts' | 'im-monitor'
    readonly subSettings?: 'ops'
  },
): GovSectionId {
  if (opts.explicit) return normalizeGovSection(opts.explicit)
  if (initialTab === 'memory') return 'memory'
  if (initialTab === 'modules') return opts.subModules === 'skills' ? 'skills' : 'modules'
  if (initialTab === 'recipes') return 'recipes'
  if (initialTab === 'connectors') return 'connectors'
  return opts.subSettings === 'ops' ? 'ops' : 'general'
}
