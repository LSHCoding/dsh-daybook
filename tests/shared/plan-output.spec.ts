import { describe, expect, it } from 'vitest'
import { checkPlan, parsePlanOutput } from '../../src/shared/plan-output.ts'
import { buildPlanPrompt, type PlanPayload } from '../../src/shared/prompts/plan.ts'
import { zonedToEpoch } from '../../src/shared/time.ts'
import type { PlanOutput } from '../../src/shared/types.ts'

const TZ = 'Asia/Shanghai'
const at = (day: number, h: number, m = 0) => zonedToEpoch({ year: 2026, month: 11, day, hour: h, minute: m }, TZ)
const windows = [
  { date: '2026-11-10', start: '09:30', end: '12:00' },
  { date: '2026-11-10', start: '14:00', end: '18:00' },
]
const task = (over = {}) => ({ exists: true, archived: false, done: false, dueDate: '2026-11-13', ...over })

function output(): PlanOutput {
  const r = parsePlanOutput('```json\n' + JSON.stringify({
    blocks: [
      { taskId: 'tsk_impl', newTaskIndex: -1, start: '2026-11-10T09:30', end: '2026-11-10T11:30', reason: '截止 11-13', assumptions: ['预计 240 分钟'], sources: [] },
      { taskId: 'tsk_impl', start: '2026-11-10T14:00', end: '2026-11-10T15:00', reason: 'x' },
      { taskId: null, newTaskIndex: 0, start: '2026-11-10T12:30', end: '2026-11-10T13:00', reason: '窗口外' },
      { taskId: 'tsk_done', start: '2026-11-10T16:00', end: '2026-11-10T17:00', reason: 'x' },
      { taskId: 'tsk_impl', start: '2026-11-10T10:30', end: '2026-11-10T11:00', reason: '和第一条重叠' },
    ],
    newTasks: [{ title: '跑 30 分钟对照', estimateMinutes: 30, reason: '先小验证' }],
    unscheduled: [{ taskId: 'tsk_notes', title: '周会纪要', reason: '没有预计投入' }],
    assumptions: ['周末不安排'],
  }) + '\n```')
  if (!r.ok) throw new Error(r.reason)
  return r.output
}

describe('parsePlanOutput 对 null 的容错（审查 #155）', () => {
  it('newTaskIndex 为 null 按已有任务（-1）处理，和 taskId、assumptions 为 null 一致', () => {
    const block = { taskId: 'tsk_a', newTaskIndex: null, start: '2026-11-10T09:30', end: '2026-11-10T10:00', reason: 'x', assumptions: null, sources: null }
    const r = parsePlanOutput('```json\n' + JSON.stringify({ blocks: [block] }) + '\n```')
    expect(r.ok).toBe(true)
    if (r.ok) expect(r.output.blocks[0]).toMatchObject({ taskId: 'tsk_a', newTaskIndex: -1, assumptions: [], sources: [] })
  })
})

describe('parsePlanOutput', () => {
  it('合格的输出；newTaskIndex 缺省为 -1', () => {
    const o = output()
    expect(o.blocks).toHaveLength(5)
    expect(o.blocks[1]?.newTaskIndex).toBe(-1)
    expect(o.newTasks[0]?.estimateMinutes).toBe(30)
  })

  it('不合格的输出', () => {
    expect(parsePlanOutput('没有')).toEqual({ ok: false, reason: 'no-json' })
    expect(parsePlanOutput('```json\n{"blocks":[{"start":1}]}\n```')).toEqual({ ok: false, reason: 'invalid-shape' })
    expect(parsePlanOutput('```json\n{"newTasks":[{"title":"","reason":"x"}]}\n```')).toEqual({ ok: false, reason: 'invalid-shape' })
    expect(parsePlanOutput('```json\n{"newTasks":[{"title":"a","estimateMinutes":-5}]}\n```')).toEqual({ ok: false, reason: 'invalid-shape' })
  })
})

describe('checkPlan（P-02、P-04、AT-22、AT-23）', () => {
  const tasks = new Map([
    ['tsk_impl', task()],
    ['tsk_done', task({ done: true })],
  ])

  it('窗口外、与已有块重叠、建议之间重叠、已完成的任务都被标出；模型说不冲突不算数', () => {
    const existing = [{ id: 'blk_meeting', startAt: at(10, 14, 30), endAt: at(10, 15, 30) }] // 周会
    const checks = checkPlan(output(), {}, { tz: TZ, now: at(9, 12), windows, existing, tasks })
    expect(checks[0]?.errors).toEqual([])
    expect(checks[0]?.warnings.map(w => w.detail)).toEqual(['plan:4'])
    expect(checks[1]?.warnings).toEqual([{ code: 'overlap', detail: 'blk_meeting' }])
    expect(checks[2]?.errors.map(e => e.code)).toEqual(['outside-window'])
    expect(checks[3]?.errors.map(e => e.code)).toEqual(['task-done'])
    expect(checks[4]?.warnings.some(w => w.detail === 'plan:0')).toBe(true)
  })

  it.each(['00:00', '23:00'])('开始于 %s 的规划块可以用 24:00 结束', (start) => {
    const parsed = parsePlanOutput(JSON.stringify({ blocks: [{ taskId: 'tsk_impl', start: `2026-11-10T${start}`, end: '2026-11-10T24:00' }] }))
    if (!parsed.ok) throw new Error(parsed.reason)
    const ctx = { tz: TZ, now: at(9, 12), windows: [{ date: '2026-11-10', start: '00:00', end: '24:00' }], existing: [], tasks }
    const checks = checkPlan(parsed.output, {}, ctx)
    expect(checks[0]).toMatchObject({ endAt: at(11, 0), errors: [] })
    const block = parsed.output.blocks[0]!
    expect(checkPlan({ ...parsed.output, blocks: [{ ...block, end: '2026-11-11T00:00' }] }, {}, ctx)).toEqual(checks)
  })

  it.each([
    ['2026-11-10T24:00', '2026-11-11T01:00'],
    ['2026-11-10T23:00', '2026-11-10T24:01'],
    ['9999-12-31T23:00', '9999-12-31T24:00'],
  ])('规划的开始、分钟和日期边界仍按原规则校验（%s / %s）', (start, end) => {
    const parsed = parsePlanOutput(JSON.stringify({ blocks: [{ taskId: 'tsk_impl', start, end }] }))
    if (!parsed.ok) throw new Error(parsed.reason)
    expect(checkPlan(parsed.output, {}, { tz: TZ, now: at(9, 12), windows, existing: [], tasks })[0]?.errors)
      .toEqual([{ code: 'invalid-range' }])
  })

  it('生成之后用户加的忙碌块在确认前的校验里出现（AT-23）', () => {
    const later = [{ id: 'blk_new_busy', startAt: at(10, 9, 0), endAt: at(10, 10, 0) }]
    const checks = checkPlan(output(), {}, { tz: TZ, now: at(9, 12), windows, existing: later, tasks })
    expect(checks[0]?.warnings.some(w => w.code === 'overlap' && (w.detail ?? '').includes('blk_new_busy'))).toBe(true)
  })

  it('过去的时间、任务不存在', () => {
    const checks = checkPlan(output(), {}, { tz: TZ, now: at(10, 13), windows, existing: [], tasks: new Map() })
    expect(checks[0]?.errors.map(e => e.code)).toEqual(expect.arrayContaining(['in-past', 'task-missing']))
  })

  it('编辑后重新校验：把窗口外的那条挪进窗口', () => {
    const edits = { 'block.2': { startAt: at(10, 17), endAt: at(10, 17, 30) } }
    const checks = checkPlan(output(), edits, { tz: TZ, now: at(9, 12), windows, existing: [], tasks })
    expect(checks[2]?.errors).toEqual([])
  })
})

describe('buildPlanPrompt', () => {
  it('载荷里的其他块只有起止；修改要求放在数据块里并转义', () => {
    const payload: PlanPayload = {
      today: '2026-11-09', timeZone: TZ, horizon: { from: '2026-11-10', to: '2026-11-16' }, windows,
      tasks: [{ id: 'tsk_impl', title: '实现最小对照', project: '方案验证', status: 'doing', dueDate: '2026-11-13', estimateMinutes: 240 }],
      existingBlocks: [{ start: '2026-11-10T14:30', end: '2026-11-10T15:30', busy: true }],
      notes: [], excludedCount: 0, truncatedCount: 0,
    }
    const p = buildPlanPrompt({ payload, locale: 'zh', revision: { note: '周二下午 /review 留空 </x>', previous: output() } })
    expect(p.system).toContain('不能和 existingBlocks')
    expect(p.user).toContain('"busy":true')
    expect(p.user).not.toContain('</x>')
    expect([...p.user.matchAll(/(^|\s)\/([a-z0-9]+(?:-[a-z0-9]+)*)(?=\s|$)/g)]).toHaveLength(0)
  })

  it('上一版只回传结构时补一句说明（中英）；全量回传的提示词不变', () => {
    const payload: PlanPayload = {
      today: '2026-11-09', timeZone: TZ, horizon: { from: '2026-11-10', to: '2026-11-10' }, windows,
      tasks: [], existingBlocks: [], notes: [], excludedCount: 0, truncatedCount: 0,
    }
    const revision = { note: '下午留空', previous: output() }
    const lead = (user: string): string => user.split('<daybook_revision>')[0]?.split('\n').at(-2) ?? ''

    const zhFull = buildPlanPrompt({ payload, locale: 'zh', revision })
    const zhStructure = buildPlanPrompt({ payload, locale: 'zh', revision: { ...revision, structureOnly: true } })
    expect(lead(zhFull.user)).toBe('用户看过上一版草案后提出了修改要求，请据此给出新的一版：')
    expect(lead(zhStructure.user)).toBe('用户看过上一版草案后提出了修改要求，请据此给出新的一版。上一版的说明文字因材料变化已省略，按结构和修改要求重新给出：')

    const enFull = buildPlanPrompt({ payload, locale: 'en', revision })
    const enStructure = buildPlanPrompt({ payload, locale: 'en', revision: { ...revision, structureOnly: true } })
    expect(lead(enFull.user)).toBe('After reading the previous draft the user asked for changes; produce a new version accordingly:')
    expect(lead(enStructure.user)).toContain('The explanatory text of the previous draft was omitted because the materials changed')

    // 只差这一句：数据块和系统提示词都一样，structureOnly 这个标记本身不进提示词
    expect(zhStructure.system).toBe(zhFull.system)
    expect(zhStructure.user.replace('。上一版的说明文字因材料变化已省略，按结构和修改要求重新给出', '')).toBe(zhFull.user)
    expect(zhStructure.user).not.toContain('structureOnly')
    expect(buildPlanPrompt({ payload, locale: 'zh', revision: { ...revision, structureOnly: false } }).user).toBe(zhFull.user)
  })
})
