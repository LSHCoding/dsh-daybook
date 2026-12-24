import { describe, expect, it } from 'vitest'
import { reviewToMarkdown, reviewsToMarkdown } from '../../src/shared/review-markdown.ts'
import type { ReviewVersion } from '../../src/shared/types.ts'

const version: ReviewVersion = {
  id: 'rvv_1', versionNo: 2, generatedAt: Date.UTC(2026, 10, 9, 12, 0), model: { provider: 'p', model: 'm', name: 'DeepSeek' }, usage: null,
  output: {
    goal: { text: '验证方案可行', missing: false },
    facts: [{ text: '评价标准一度未明确', sources: ['ent_1'] }, { text: '# 不是标题', sources: ['ent_1', 'ent_gone'] }],
    practices: [{ text: '先定标准再实现', kind: 'observed', sources: ['ent_del'] }],
    explanations: [{ text: '计划块没有对应会话', kind: 'unknown', sources: ['blk_1'] }],
    questions: [{ text: '最小对照的边界是什么？' }],
    nextSteps: [],
    statsQuoted: [],
  },
  check: { items: {}, statsMismatches: [], hasProblems: false },
  edits: { 'facts.0': { text: '评价标准在 11-11 还没明确', original: '评价标准一度未明确', editedAt: 1 } },
  snapshot: {
    version: 1, generatedAt: 1, tz: 'Asia/Shanghai', scope: { kind: 'project', projectId: 'prj_a' }, scopeLabel: 'P',
    items: [],
    stats: {
      tasks: { total: 3, todo: 1, doing: 1, done: 1 },
      blocks: { count: 4, plannedMinutes: 600 },
      sessions: { count: 2, actualMinutes: 200 },
      entries: { total: 5, user: 5, aiConversation: 0, reviewInsight: 0 },
      range: null,
    },
    excluded: [{ type: 'entry', id: 'ent_x', updatedAt: 1 }], truncated: [], budget: { limit: 24000, estimated: 3000 },
  },
}

describe('reviewToMarkdown', () => {
  it('包含范围、生成时间、覆盖、六部分和来源列表；编辑过的用编辑后的文字；记录不带正文', () => {
    const md = reviewToMarkdown({
      locale: 'zh', scopeLabel: '方案验证', status: 'saved', tz: 'Asia/Shanghai', version,
      sources: {
        ent_1: { ref: { type: 'entry', id: 'ent_1', updatedAt: 1, time: '2026-11-11 10:42' }, status: 'modified' },
        blk_1: { ref: { type: 'block', id: 'blk_1', updatedAt: 1, time: '2026-11-12 14:00' }, status: 'ok' },
        ent_del: { ref: { type: 'entry', id: 'ent_del', updatedAt: 1, time: '2026-11-10 09:00' }, status: 'deleted' },
      },
    })
    expect(md).toContain('# 复盘 · 方案验证')
    expect(md).toContain('2026-11-09 20:00')
    expect(md).toContain('排除 1')
    expect(md).toContain('评价标准在 11-11 还没明确 [1] _(已编辑)_')
    expect(md).toContain('\\# 不是标题 [1][2]')
    expect(md).toContain('[想法里的] 先定标准再实现 [3]')
    expect(md).toContain('1. 想法 · 2026-11-11 10:42 (已修改)')
    // 不在快照里的 ID 是模型引用了没发送的材料，不是被删掉的来源
    expect(md).toContain('2. ent_gone (来源无效：不在这次的材料里)')
    expect(md).toContain('3. 想法 · 2026-11-10 09:00 (已删除)')
    expect(md).toContain('4. 时间块 · 2026-11-12 14:00')
    expect(md).toContain('## 可选下一步\n\n（无）')
  })

  it('模型把来源写成 __proto__、constructor、toString 时照常导出，按「来源无效」写，批量导出也不失败（C26）', () => {
    const poisoned: ReviewVersion = {
      ...version,
      output: {
        ...version.output,
        facts: [{ text: '一条事实', sources: ['__proto__', 'constructor', 'toString', 'ent_1'] }],
        practices: [],
        explanations: [],
      },
      edits: {},
    }
    const input = {
      locale: 'zh' as const, scopeLabel: 'P', status: 'draft' as const, tz: 'UTC', version: poisoned,
      sources: { ent_1: { ref: { type: 'entry' as const, id: 'ent_1', updatedAt: 1, time: '2026-11-11 10:42' }, status: 'ok' as const } },
    }
    const md = reviewToMarkdown(input)
    expect(md).toContain('一条事实 [1][2][3][4]')
    expect(md).toContain('1. __proto__ (来源无效：不在这次的材料里)')
    expect(md).toContain('2. constructor (来源无效：不在这次的材料里)')
    expect(md).toContain('3. toString (来源无效：不在这次的材料里)')
    expect(md).toContain('4. 想法 · 2026-11-11 10:42')
    expect(reviewsToMarkdown([input, input]).split('\n---\n')).toHaveLength(2)
  })

  it('模型写的无效来源里带换行：不会在导出文件里多出一行标题', () => {
    const injected: ReviewVersion = {
      ...version,
      output: { ...version.output, facts: [{ text: '一条事实', sources: ['x\n# 注入的标题'] }], practices: [], explanations: [] },
      edits: {},
    }
    const md = reviewToMarkdown({ locale: 'zh', scopeLabel: 'P', status: 'draft', tz: 'UTC', version: injected, sources: {} })
    expect(md.split('\n')).not.toContain('# 注入的标题 (来源无效：不在这次的材料里)')
    expect(md).toContain('1. x \\# 注入的标题 (来源无效：不在这次的材料里)')
  })

  it('英文与批量导出', () => {
    const one = { locale: 'en' as const, scopeLabel: 'P', status: 'draft' as const, tz: 'UTC', version, sources: {} }
    const md = reviewsToMarkdown([one, one])
    expect(md).toContain('# Review · P')
    expect(md.split('\n---\n')).toHaveLength(2)
  })
})
