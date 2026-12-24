// 英文数量为 1 时的单数文案（审查 #157）：.one 键和基键的占位符一致，中文两个键写一样，常见位置显示单数。
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { pluralUiKey, tUi, UI_STRINGS, type PluralBase } from '../../src/shared/i18n/ui.ts'

const NOUN_AFTER_COUNT = new RegExp(
  '\\{\\w+\\} (days|sessions|notes|plans|slots|items|suggestions|results|versions|reviews|conversations|sources|pauses|times|weekdays|ranges|corrections|intervals)\\b',
)

function placeholders(text: string): string[] {
  return [...text.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map(match => match[1]!).sort()
}

describe('.one 单数键', () => {
  const keys = Object.keys(UI_STRINGS.zh).filter(key => key.endsWith('.one'))

  it('有一批 .one 键', () => {
    expect(keys.length).toBeGreaterThan(60)
  })

  it.each(keys)('%s：基键存在，占位符一致，中文和基键相同', (key) => {
    const base = key.slice(0, -'.one'.length) as keyof typeof UI_STRINGS.zh
    expect(base in UI_STRINGS.zh).toBe(true)
    const one = UI_STRINGS.en[key as keyof typeof UI_STRINGS.en]
    expect(placeholders(one)).toEqual(placeholders(UI_STRINGS.en[base]))
    expect(UI_STRINGS.zh[key as keyof typeof UI_STRINGS.zh]).toBe(UI_STRINGS.zh[base])
  })

  it('英文单数文案不再写复数名词', () => {
    for (const key of keys) {
      const text = UI_STRINGS.en[key as keyof typeof UI_STRINGS.en]
      expect(text, key).not.toMatch(NOUN_AFTER_COUNT)
    }
  })
})

describe('pluralUiKey', () => {
  const samples: Array<[PluralBase, (n: number) => Record<string, number | string>, string, string]> = [
    ['focus.stat.today', n => ({ n }), 'Today · 1 focus session', 'Today · 2 focus sessions'],
    ['focus.chart.total', n => ({ duration: '1 h', n: n }), '1 h in 1 focus session', '1 h in 2 focus sessions'],
    ['focus.history.dayMeta', n => ({ duration: '1 h', n: n }), '1 h · 1 focus session', '1 h · 2 focus sessions'],
    ['session.pauses', n => ({ count: n }), '1 pause', '2 pauses'],
    ['task.focus.meta', n => ({ count: n, duration: '1 h' }), '1 focus session · 1 h in total', '2 focus sessions · 1 h in total'],
    ['task.plan.meta', n => ({ count: n, duration: '1 h' }), '1 slot · 1 h in total', '2 slots · 1 h in total'],
    ['task.deletedMoved', n => ({ count: n, target: 'Inbox' }), 'Task deleted. 1 note moved to Inbox', 'Task deleted. 2 notes moved to Inbox'],
    ['month.due.overdue', n => ({ days: n }), '1 day overdue', '2 days overdue'],
    ['month.list.plans', n => ({ count: n }), '1 plan', '2 plans'],
    ['reviews.dot', n => ({ n }), '1 review result not viewed yet', '2 review results not viewed yet'],
    ['nav.projectCount', n => ({ name: 'Work', count: n }), 'Work, 1 item', 'Work, 2 items'],
    ['plan.dayAria', n => ({ label: 'Mon', n: n }), 'Mon (1 existing plan)', 'Mon (2 existing plans)'],
    ['plan.winTipOverlap', n => ({ n }), 'Overlaps 1 existing plan:', 'Overlaps 2 existing plans:'],
    ['plan.list.meta', n => ({ at: 'today', n: n }), 'Generated today · 1 version', 'Generated today · 2 versions'],
    ['plan.dayCount', n => ({ n }), '1 day', '2 days'],
    ['plan.rangeCount', n => ({ n }), '1 range', '2 ranges'],
    ['coach.c.r.proposals', n => ({ n }), 'Suggested 1 action', 'Suggested 2 actions'],
    ['coach.c.r.saved', n => ({ n }), 'Saved 1 note', 'Saved 2 notes'],
    ['coach.c.del.notes', n => ({ n }), '1 note', '2 notes'],
    ['coach.c.rejected', n => ({ n }), '1 suggestion rejected', '2 suggestions rejected'],
    ['proposals.arrivedToast', n => ({ count: n }), '1 new suggestion to confirm', '2 new suggestions to confirm'],
    ['proposals.removeInvalidOn', n => ({ count: n }), '1 invalid source will be removed on confirm.', '2 invalid sources will be removed on confirm.'],
    ['sheet.session.notes', n => ({ count: n }), '1 note', '2 notes'],
    ['confirm.entry.markC', n => ({ conversations: n }), 'In the 1 conversation that cites it, the citation shows "Source deleted"; it is not rewritten', 'In the 2 conversations that cite it, the citation shows "Source deleted"; they are not rewritten'],
    ['entry.refPhrase.c', n => ({ n }), '1 conversation', '2 conversations'],
    ['entry.refPhrase.r', n => ({ n }), '1 review', '2 reviews'],
    ['entry.deletedRefsR', n => ({ reviews: n }), 'Note deleted; citations in 1 review will show "source deleted"', 'Note deleted; citations in 2 reviews will show "source deleted"'],
  ]

  it.each(samples)('%s：英文 1 用单数、2 用复数', (key, vars, one, many) => {
    expect(tUi('en', pluralUiKey('en', key, 1), vars(1))).toBe(one)
    expect(tUi('en', pluralUiKey('en', key, 2), vars(2))).toBe(many)
  })

  it.each(samples)('%s：中文 1 和 2 用同一个键', (key) => {
    expect(pluralUiKey('zh', key, 1)).toBe(key)
  })
})

describe('调用点', () => {
  it('有 .one 键的文案不能被直接 t(\'键\') 调用，要走 pluralUiKey，否则英文数量为 1 时仍显示复数', () => {
    const root = join(__dirname, '../../src')
    const files: string[] = []
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name)
        if (entry.isDirectory()) walk(path)
        else if (/\.(ts|tsx)$/.test(entry.name) && !path.endsWith('i18n/ui.ts')) files.push(path)
      }
    }
    walk(root)
    const bases = Object.keys(UI_STRINGS.zh).filter(key => key.endsWith('.one')).map(key => key.slice(0, -'.one'.length))
    const direct: string[] = []
    for (const file of files) {
      const text = readFileSync(file, 'utf8')
      for (const base of bases) {
        const escaped = base.replace(/\./g, '\\.')
        if (new RegExp(`\\b(?:t|tUi\\([^,]+,|this\\.t)\\(?\\s*'${escaped}'`).test(text)) direct.push(`${file.slice(root.length + 1)}: ${base}`)
      }
    }
    expect(direct).toEqual([])
  })
})
