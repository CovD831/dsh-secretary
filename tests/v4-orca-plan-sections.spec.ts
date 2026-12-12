import { describe, expect, it } from 'vitest'
import { formatPlanFeedback, isAnnotatablePlan, splitMarkdownSections } from '../app/src/lib/plan-sections.ts'

describe('Orca parity: plan section splitting & structured feedback', () => {
  it('splits headings, numbered steps, paragraphs and preserves fenced code blocks with blank lines', () => {
    const md = [
      '## 数据库表结构',
      '',
      '新增两张核心表用于记录批注与状态：',
      '',
      '1. 第一步：创建 `plan_notes` 表并建立索引',
      '2. 第二步：在网关校验传入载荷',
      '',
      '```sql',
      'CREATE TABLE plan_notes (',
      '  id TEXT PRIMARY KEY,',
      '',
      '  body TEXT NOT NULL',
      ');',
      '```',
      '',
      '- 收尾检查：确认零内联样式',
    ].join('\n')

    const sections = splitMarkdownSections(md)
    expect(sections.length).toBe(6)
    expect(sections[0]?.index).toBe(1)
    expect(sections[0]?.label).toBe('数据库表结构')
    expect(sections[2]?.label).toBe('第一步：创建 plan_notes 表并建立索引')
    expect(sections[3]?.label).toBe('第二步：在网关校验传入载荷')
    expect(sections[4]?.markdown).toContain('CREATE TABLE plan_notes')
    expect(sections[4]?.markdown).toContain('\n\n  body TEXT NOT NULL')
    expect(sections[5]?.label).toBe('收尾检查：确认零内联样式')
  })

  it('truncates long section labels to 42 characters', () => {
    const longLine = '这是一个非常非常长的标题用来测试截断长度是否严格不超过四十二个字符的边界情况处理以及更多补充说明文字'
    const [sec] = splitMarkdownSections(`### ${longLine}`)
    expect(sec?.label.length).toBeLessThanOrEqual(42)
    expect(sec?.label.endsWith('…')).toBe(true)
  })

  it('isAnnotatablePlan checks emptiness, >=160 chars, or >=2 sections', () => {
    expect(isAnnotatablePlan('')).toBe(false)
    expect(isAnnotatablePlan('   \n  ')).toBe(false)
    expect(isAnnotatablePlan('单段简短回复，不足一百六十字。')).toBe(false)
    expect(isAnnotatablePlan('第一段内容。\n\n第二段内容。')).toBe(true)
    expect(isAnnotatablePlan('1. 步骤一\n2. 步骤二')).toBe(true)
    expect(isAnnotatablePlan('长'.repeat(160))).toBe(true)
  })

  it('formatPlanFeedback sorts by sectionIndex and omits blank comments', () => {
    expect(formatPlanFeedback([])).toBe('')
    expect(formatPlanFeedback([{ key: 'k0', sectionIndex: 1, sectionLabel: 'A', comment: '   ' }])).toBe('')

    const out = formatPlanFeedback([
      { key: 'k2', sectionIndex: 4, sectionLabel: '接口定义', comment: '补充错误码说明' },
      { key: 'k1', sectionIndex: 2, sectionLabel: '数据库表结构', comment: '加上 created_at 字段' },
    ])
    expect(out).toBe(
      '请按以下逐段批注修订方案：\n'
      + '1. [第 2 段 · 「数据库表结构」]：加上 created_at 字段\n'
      + '2. [第 4 段 · 「接口定义」]：补充错误码说明',
    )
  })
})
