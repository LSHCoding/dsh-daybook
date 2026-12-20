// 复盘在界面上的判断（需求 V-01、V-03、V-04，design-spec 10.6、10.7）：日期预设与范围、超限时缩小范围、
// 条目的已编辑标记与模型原文、来源芯片的状态（正常 / 已修改 / 已删除 / 来源无效，AT-19）和文字、复盘列表的分组。

import { describe, expect, it } from 'vitest'
import { tUi } from '../../../src/shared/i18n/ui.ts'
import {
  chipText, groupReviews, initialScopeForm, itemChips, narrowerScope, presetRange, projectChecked, reviewProblems, scopeFromForm,
  sectionItems, singleDay, withProjectChecked, type ScopeForm,
} from '../../../src/app/renderer/main/reviews/review-model.ts'
import type { Translate } from '../../../src/app/renderer/i18n.ts'
import type { ReviewSummary } from '../../../src/shared/types.ts'
import { ENTRY_1, ENTRY_3, PROJECT_ID, fid } from './ai-fixtures.ts'
import { DELETED_BLOCK, INVALID_ID, REVIEW_SCOPE, reviewDetail, reviewVersion } from './review-fixtures.ts'

const t: Translate = (key, vars) => tUi('zh', key, vars)
const TODAY = '2026-11-11'

describe('范围（V-01）', () => {
  it('日期预设：今天、昨天；本周从周起始到今天；上周是完整的一周', () => {
    expect(presetRange('today', TODAY, 1)).toEqual({ from: TODAY, to: TODAY })
    expect(presetRange('yesterday', TODAY, 1)).toEqual({ from: '2026-11-10', to: '2026-11-10' })
    expect(presetRange('thisWeek', TODAY, 1)).toEqual({ from: '2026-11-09', to: TODAY })
    expect(presetRange('lastWeek', TODAY, 1)).toEqual({ from: '2026-11-02', to: '2026-11-08' })
    // 周日起始：2026-11-11 是周三，本周从 11-08（周日）开始。
    expect(presetRange('thisWeek', TODAY, 0)).toEqual({ from: '2026-11-08', to: TODAY })
  })

  it('表单换成范围：项目、项目 + 日期范围、日期范围（默认勾选全部未归档项目）', () => {
    const form: ScopeForm = { ...initialScopeForm(null, TODAY), projectId: PROJECT_ID }
    expect(scopeFromForm(form, [PROJECT_ID], TODAY, 1)).toEqual({ scope: { kind: 'project', projectId: PROJECT_ID }, problem: null })
    expect(scopeFromForm({ ...form, kind: 'project-range', preset: 'today' }, [], TODAY, 1).scope)
      .toEqual({ kind: 'project-range', projectId: PROJECT_ID, from: TODAY, to: TODAY })
    const other = fid('prj', 2)
    expect(scopeFromForm({ ...form, kind: 'range', preset: 'yesterday', uncheckedProjects: [other] }, [PROJECT_ID, other], TODAY, 1).scope)
      .toEqual({ kind: 'range', from: '2026-11-10', to: '2026-11-10', projectIds: [PROJECT_ID], includeInbox: false })
  })

  it('不完整的范围写明原因：没选项目、起晚于止、一个来源都没有', () => {
    const base = initialScopeForm(null, TODAY)
    expect(scopeFromForm(base, [], TODAY, 1).problem).toBe('no-project')
    expect(scopeFromForm({ ...base, kind: 'range', preset: 'custom', from: '2026-11-12', to: '2026-11-10' }, [PROJECT_ID], TODAY, 1).problem).toBe('invalid-range')
    expect(scopeFromForm({ ...base, kind: 'range', uncheckedProjects: [PROJECT_ID] }, [PROJECT_ID], TODAY, 1).problem).toBe('no-source')
    expect(scopeFromForm({ ...base, kind: 'range', uncheckedProjects: [PROJECT_ID], includeInbox: true }, [PROJECT_ID], TODAY, 1).problem).toBeNull()
  })

  it('含无项目任务：默认不勾，不勾时范围里没有这个字段；勾了才带上，只勾这一项也算有来源；缩小范围时保留', () => {
    const base = initialScopeForm(null, TODAY)
    expect(base.includeNoProject).toBe(false)
    const form: ScopeForm = { ...base, kind: 'range', preset: 'today' }
    const off = scopeFromForm(form, [PROJECT_ID], TODAY, 1).scope
    expect(off).toEqual({ kind: 'range', from: TODAY, to: TODAY, projectIds: [PROJECT_ID], includeInbox: false })
    expect(off).not.toHaveProperty('includeNoProject')
    expect(scopeFromForm({ ...form, includeNoProject: true }, [PROJECT_ID], TODAY, 1).scope)
      .toEqual({ kind: 'range', from: TODAY, to: TODAY, projectIds: [PROJECT_ID], includeInbox: false, includeNoProject: true })
    // 一个项目都没勾、也没含收件箱：只勾这一项也有材料来源
    expect(scopeFromForm({ ...form, uncheckedProjects: [PROJECT_ID] }, [PROJECT_ID], TODAY, 1).problem).toBe('no-source')
    expect(scopeFromForm({ ...form, uncheckedProjects: [PROJECT_ID], includeNoProject: true }, [PROJECT_ID], TODAY, 1))
      .toEqual({ scope: { kind: 'range', from: TODAY, to: TODAY, projectIds: [], includeInbox: false, includeNoProject: true }, problem: null })
    // 项目 + 日期范围没有这个选项
    expect(scopeFromForm({ ...form, kind: 'project-range', projectId: PROJECT_ID, includeNoProject: true }, [PROJECT_ID], TODAY, 1).scope)
      .toEqual({ kind: 'project-range', projectId: PROJECT_ID, from: TODAY, to: TODAY })
    expect(narrowerScope({ kind: 'range', from: '2026-11-09', to: TODAY, projectIds: [], includeInbox: false, includeNoProject: true }, TODAY))
      .toMatchObject({ from: '2026-11-10', to: TODAY, includeNoProject: true })
  })

  it('超出预算时缩小范围：项目改为最近 7 天，日期范围缩小为后一半，只剩一天时不能再缩小', () => {
    expect(narrowerScope({ kind: 'project', projectId: PROJECT_ID }, TODAY)).toEqual({ kind: 'project-range', projectId: PROJECT_ID, from: '2026-11-05', to: TODAY })
    expect(narrowerScope(REVIEW_SCOPE, TODAY)).toEqual({ ...REVIEW_SCOPE, from: '2026-11-06' })
    expect(narrowerScope({ ...REVIEW_SCOPE, from: '2026-11-09' }, TODAY)).toBeNull()
  })

  it('从已有的范围开始（项目页「生成复盘」、重新生成）', () => {
    expect(initialScopeForm({ kind: 'project', projectId: PROJECT_ID }, TODAY)).toMatchObject({ kind: 'project', projectId: PROJECT_ID })
    expect(initialScopeForm(REVIEW_SCOPE, TODAY)).toMatchObject({ kind: 'project-range', preset: 'custom', from: '2026-11-03', to: '2026-11-09' })
  })

  it('按已有的日期范围预填（失败后「重试」）：只勾那次勾选的、仍未归档的项目；改勾选后换成默认的「取消勾选的」形式', () => {
    const other = fid('prj', 2)
    const archived = fid('prj', 3)
    const range = { kind: 'range' as const, from: '2026-11-09', to: TODAY, projectIds: [PROJECT_ID, archived], includeInbox: true }
    const form = initialScopeForm(range, TODAY)
    expect(form).toMatchObject({
      kind: 'range', preset: 'custom', from: '2026-11-09', to: TODAY, checkedProjects: [PROJECT_ID, archived], includeInbox: true,
    })
    // 预填之后 archived 归档了、other 是后来建的：都不勾。
    const active = [PROJECT_ID, other]
    expect(scopeFromForm(form, active, TODAY, 1).scope).toEqual({ ...range, projectIds: [PROJECT_ID] })
    expect(projectChecked(form, other)).toBe(false)
    const next = withProjectChecked(form, active, other, true)
    expect(next).toMatchObject({ checkedProjects: null, uncheckedProjects: [] })
    expect(scopeFromForm(next, active, TODAY, 1).scope).toEqual({ ...range, projectIds: [PROJECT_ID, other] })
    const none = withProjectChecked(next, active, PROJECT_ID, false)
    expect(none.uncheckedProjects).toEqual([PROJECT_ID])
    expect(scopeFromForm({ ...none, includeInbox: false }, active, TODAY, 1).scope)
      .toEqual({ ...range, projectIds: [other], includeInbox: false })
    // 含无项目任务也按那次的范围预填；没有这个字段的旧范围按不勾
    expect(form.includeNoProject).toBe(false)
    const withLoose = initialScopeForm({ ...range, includeNoProject: true }, TODAY)
    expect(withLoose.includeNoProject).toBe(true)
    expect(scopeFromForm(withLoose, active, TODAY, 1).scope).toEqual({ ...range, projectIds: [PROJECT_ID], includeNoProject: true })
  })
})

describe('条目（V-03、V-04）', () => {
  it('编辑过的条目显示编辑后的文字，模型原文留着；没编辑的原样', () => {
    const facts = sectionItems(reviewVersion(), 'facts')
    expect(facts[0]).toMatchObject({ key: 'facts.0', text: '11-11 发现评价标准没有定下来，实现往后推了', original: '11-11 发现评价标准未明确，实现推迟' })
    expect(facts[0]?.edit).not.toBeNull()
    expect(facts[1]).toMatchObject({ text: '11-12 评价标准已写出，实现尚未开始', edit: null })
  })

  it('无效来源、缺少来源来自校验结果；观察、解释、未知保留种类', () => {
    const version = reviewVersion()
    expect(sectionItems(version, 'facts')[2]).toMatchObject({ invalidSources: [INVALID_ID], missingSources: true })
    expect(sectionItems(version, 'practices').map(item => item.kind)).toEqual(['observed', 'interpretation'])
    expect(sectionItems(version, 'explanations').map(item => item.kind)).toEqual(['unknown', 'hypothesis'])
    expect(sectionItems(version, 'goal')).toHaveLength(1)
    expect(reviewProblems(version)).toEqual({ invalid: 1, missing: 1, statsMismatches: 1 })
  })
})

describe('来源芯片（AT-19、X-05）', () => {
  const detail = reviewDetail()
  const version = detail.version

  it('状态按快照比对：正常、已修改的能点开；已删除、无效的不能点', () => {
    const chips = [
      ...itemChips(sectionItems(version, 'facts')[0]!, detail.sources),
      ...itemChips(sectionItems(version, 'facts')[1]!, detail.sources),
      ...itemChips(sectionItems(version, 'facts')[2]!, detail.sources),
      ...itemChips(sectionItems(version, 'explanations')[0]!, detail.sources),
    ]
    expect(chips.map(chip => [chip.id, chip.state, chip.openType])).toEqual([
      [ENTRY_1, 'ok', 'entry'],
      [ENTRY_3, 'modified', 'entry'],
      [INVALID_ID, 'invalid', null],
      [DELETED_BLOCK, 'deleted', null],
    ])
  })

  it('芯片上的文字：跨天的写月日和时刻，只看一天的只写时刻；无效的写明', () => {
    const [entry] = itemChips(sectionItems(version, 'facts')[0]!, detail.sources)
    const [deleted] = itemChips(sectionItems(version, 'explanations')[0]!, detail.sources)
    const [invalid] = itemChips(sectionItems(version, 'facts')[2]!, detail.sources)
    expect(chipText(t, entry!, false, TODAY)).toBe('记录 11-11 10:42')
    expect(chipText(t, entry!, true, TODAY)).toBe('记录 10:42')
    expect(chipText(t, deleted!, false, TODAY)).toBe('时间块 11-12 14:00')
    expect(chipText(t, invalid!, false, TODAY)).toBe(`无效来源 …${INVALID_ID.slice(-6)}`)
    expect(chipText(t, entry!, false, '2027-01-02')).toBe('记录 2026-11-11 10:42')
  })

  it('模型把来源写成 __proto__、constructor：查不到快照，不把原型上的东西当成来源（C26）', () => {
    const item = { ...sectionItems(version, 'facts')[0]!, sources: ['__proto__', 'constructor'], invalidSources: [] }
    const chips = itemChips(item, detail.sources)
    expect(chips.map(chip => [chip.id, chip.state, chip.ref, chip.openType])).toEqual([
      ['__proto__', 'ok', null, null],
      ['constructor', 'ok', null, null],
    ])
    expect(chipText(t, chips[0]!, false, TODAY)).toBe('来源 …roto__')
  })

  it('只看一天的复盘才只写时刻', () => {
    expect(singleDay(REVIEW_SCOPE)).toBe(false)
    expect(singleDay({ ...REVIEW_SCOPE, from: TODAY, to: TODAY })).toBe(true)
    expect(singleDay({ kind: 'project', projectId: PROJECT_ID })).toBe(false)
  })
})

describe('复盘列表按项目和时间分组（V-04）', () => {
  it('同一项目一组、组内从新到旧；最近复盘过的组在前，日期范围复盘单独一组', () => {
    const summary = (id: string, projectId: string | null, generatedAt: number): ReviewSummary => ({
      id, scopeLabel: id, projectId, projectIds: projectId === null ? [] : [projectId], status: 'draft', versionCount: 1, generatedAt, updatedAt: generatedAt,
    })
    const other = fid('prj', 2)
    const groups = groupReviews([summary('a', PROJECT_ID, 1), summary('b', other, 5), summary('c', PROJECT_ID, 3), summary('d', null, 4)])
    expect(groups.map(group => [group.projectId, group.reviews.map(review => review.id)])).toEqual([
      [other, ['b']],
      [null, ['d']],
      [PROJECT_ID, ['c', 'a']],
    ])
  })
})
