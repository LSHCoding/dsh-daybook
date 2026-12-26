// @vitest-environment jsdom
// 周视图框里的字号自适应（fit-text.ts）和标题后面的开始时间。jsdom 不排版，几何量用桩按字数和字号算。
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'
import { fitColumn } from '../../../src/app/renderer/fit-text.ts'
import { at, block, calendarBlock, disposeControllers, installDomStubs, mainBridge, mountMain, ok, trapUnhandled } from './helpers.tsx'

let checkUnhandled: () => void

beforeAll(() => {
  installDomStubs()
})

beforeEach(() => {
  checkUnhandled = trapUnhandled()
})

afterEach(() => {
  vi.restoreAllMocks()
  cleanup()
  disposeControllers()
  document.body.innerHTML = ''
  checkUnhandled()
})

const fontOf = (title: HTMLElement): number => parseFloat(title.style.fontSize)
/** 和标题排在一起的文字（去掉收起的、另起一行的时间）。每个字宽一个字号，和中文一样。 */
function visibleText(title: HTMLElement): string {
  const time = title.querySelector<HTMLElement>('.db-block-time')
  const text = title.textContent
  const apart = time?.style.display === 'none' || title.parentElement?.dataset.stack !== undefined
  return (apart ? text.replace(time?.textContent ?? '', '') : text).trim()
}

/** 标题按「一行能放几个字」折行；word 是最长英文词的字数，放不进一行时 normal 会横向溢出。 */
function stubTitle(title: HTMLElement, room: { width: number }, word = 0): void {
  const box = title.parentElement!
  Object.defineProperties(title, {
    clientWidth: { get: () => room.width },
    scrollWidth: { configurable: true, get: () => (title.style.overflowWrap === 'anywhere' ? room.width : Math.max(room.width, word * fontOf(title))) },
    offsetHeight: {
      get: () => {
        const lines = Math.ceil(visibleText(title).length / Math.floor(room.width / fontOf(title)))
        // 另起一行的时间：字号 0.85em、行高 1.2，上面空 1px
        const time = box.dataset.stack === undefined ? 0 : fontOf(title) * 0.85 * 1.2 + 1
        return Math.round(lines * fontOf(title) * (box.dataset.tight === undefined ? 1.25 : 1.1) + time)
      },
    },
  })
}

/** 一个上下内边距各 pad 的计划块。height 是画出来的高度。 */
function planBox(text: string, { height, width, word, size = 'm', pad = 2 }: { height: number; width: number; word?: number; size?: string; pad?: number }) {
  const column = document.createElement('div')
  column.innerHTML = `<button class="db-block" data-size="${size}" style="padding-top:${pad}px;padding-bottom:${pad}px"><span class="db-block-title">${text} <span class="db-block-time">09:00</span></span></button>`
  const box = column.querySelector<HTMLElement>('.db-block')!
  const title = column.querySelector<HTMLElement>('.db-block-title')!
  const room = { width, height }
  Object.defineProperty(box, 'clientHeight', { get: () => room.height })
  stubTitle(title, room, word)
  document.body.append(column)
  return { column, box, title, room, time: column.querySelector<HTMLElement>('.db-block-time')! }
}

describe('fitColumn：正常的框', () => {
  it('放得下就用最大字号；3 天视图的上限更大', () => {
    const { column, title, time } = planBox('写方案', { height: 46, width: 200 })
    fitColumn(column, 12)
    expect(title.style.fontSize).toBe('12px')
    expect(time.style.display).toBe('')
    fitColumn(column, 13)
    expect(title.style.fontSize).toBe('13px')
  })

  it('高度不够就降字号；英文词会被拆开也降，不改成拆词', () => {
    // 10 个字：11px 一行只放 9 个、两行要 28px；10.5px 一行正好 10 个。时间另起一行要 25px，也放不进 27 − 4
    const tall = planBox('一二三四', { height: 27, width: 108 })
    fitColumn(tall.column, 12)
    expect(tall.title.style.fontSize).toBe('10.5px')
    expect(tall.box.dataset.stack).toBeUndefined()
    const word = planBox('arXiv', { height: 90, width: 55, word: 5 })
    fitColumn(word.column, 12)
    expect(word.title.style.fontSize).toBe('11px')
    expect(word.title.style.overflowWrap).toBe('')
  })

  it('词比一行还宽：10px 拆词，时间留着', () => {
    const { column, title, time } = planBox('Introduction', { height: 90, width: 60, word: 12 })
    fitColumn(column, 12)
    expect(title.style.fontSize).toBe('10px')
    expect(title.style.overflowWrap).toBe('anywhere')
    expect(time.style.display).toBe('')
    expect(title.style.webkitLineClamp).toBe('')
  })

  it('带时间放不下：收起时间，重新从最大字号试', () => {
    const { column, title, time } = planBox('写方案', { height: 22, width: 50 })
    fitColumn(column, 12)
    expect(time.style.display).toBe('none')
    expect(title.style.fontSize).toBe('12px')
  })

  it('框比「09:00」还窄：拆词也放不下时间，收起时间而不是裁掉半截', () => {
    const { column, title, time } = planBox('写方案', { height: 94, width: 15 })
    Object.defineProperty(title, 'scrollWidth', { get: () => (time.style.display === 'none' ? 15 : 24) })
    fitColumn(column, 12)
    expect(time.style.display).toBe('none')
    expect(title.style.fontSize).toBe('12px')
  })

  it('矮框去掉内边距、收紧行距写成两行；还放不下才截断', () => {
    const tight = planBox('一二三四五六七八', { height: 22, width: 50, size: 'xs', pad: 1 })
    fitColumn(tight.column, 12)
    expect(tight.box.dataset.tight).toBe('')
    expect(tight.title.style.webkitLineClamp).toBe('')
    const clipped = planBox('一二三四五六七八九十一二', { height: 22, width: 50, size: 'xs', pad: 1 })
    fitColumn(clipped.column, 12)
    expect(clipped.title.style.webkitLineClamp).toBe('2')
  })

  it('45 分钟的框截断前同样收紧，多写一行；框变大后上次写的都清掉', () => {
    const { column, box, title, time, room } = planBox('一二三四五六七八九十一二三四五六七八九十', { height: 34, width: 50 })
    fitColumn(column, 12)
    expect(box.dataset.tight).toBe('')
    expect(title.style.webkitLineClamp).toBe('3')
    room.width = 600
    fitColumn(column, 12)
    expect(box.dataset.tight).toBeUndefined()
    expect(title.getAttribute('style')).toBe('font-size: 12px;')
    expect(time.style.display).toBe('')
  })
})

describe('fitColumn：时间另起一行', () => {
  /** 排好以后写在元素上的全部结果。 */
  const state = ({ box, title, time }: ReturnType<typeof planBox>) => ({
    stack: box.dataset.stack, tight: box.dataset.tight, title: title.style.cssText, time: time.style.cssText,
  })

  it('放得下就用起始字号另起一行', () => {
    const plan = planBox('写方案', { height: 46, width: 200 })
    fitColumn(plan.column, 12)
    expect(state(plan)).toEqual({ stack: '', tight: undefined, title: 'font-size: 12px;', time: '' })
  })

  it('跟在后面要缩小、另起一行用起始字号就放得下：先另起一行，不缩小', () => {
    // 能用的高度是 32 − 4：12px 跟在后面折成两行要 30px；另起一行是 15 + 13.24，正好 28px
    const plan = planBox('写方案', { height: 32, width: 60 })
    fitColumn(plan.column, 12)
    expect(plan.box.dataset.stack).toBe('')
    expect(plan.title.style.fontSize).toBe('12px')
  })

  it('起始字号放不下，用时间跟在后面时的字号再试，不试中间的档', () => {
    // 能用的高度是 42 − 4：12px 另起一行要 43px；跟在后面缩到 10px 才放得下，这个字号另起一行也放得下。
    // 10.5px 另起一行正好 38px，也放得下，但不去试
    const plan = planBox('一二三四五六七八', { height: 42, width: 52 })
    fitColumn(plan.column, 12)
    expect(plan.box.dataset.stack).toBe('')
    expect(plan.title.style.fontSize).toBe('10px')
  })

  it('两档都放不下就还原：时间跟在标题后面，拆词的写法也留着', () => {
    const line = planBox('写方案', { height: 22, width: 200 })
    fitColumn(line.column, 12)
    expect(state(line)).toEqual({ stack: undefined, tight: undefined, title: 'font-size: 12px;', time: '' })
    const word = planBox('Introduction', { height: 90, width: 60, word: 12 })
    fitColumn(word.column, 12)
    expect(state(word)).toEqual({ stack: undefined, tight: undefined, title: 'font-size: 10px; overflow-wrap: anywhere;', time: '' })
  })

  it('跟在后面放不下、本来要收起的时间，缩到 10px 另起一行能放下就留着', () => {
    // 宽 40：跟在后面要三行 38px；另起一行是 13 + 11 = 24px，正好放进 28 − 4
    const plan = planBox('写方案', { height: 28, width: 40 })
    fitColumn(plan.column, 12)
    expect(state(plan)).toEqual({ stack: '', tight: undefined, title: 'font-size: 10px;', time: '' })
  })

  it('框变矮、变高后重算，结果和从头算一样', () => {
    const text = '一二三四五六七八'
    const kept = planBox(text, { height: 90, width: 50 })
    const stacks = [90, 40, 22, 40, 27, 90].map((height) => {
      kept.room.height = height
      fitColumn(kept.column, 12)
      const fresh = planBox(text, { height, width: 50 })
      fitColumn(fresh.column, 12)
      expect(state(kept)).toEqual(state(fresh))
      return kept.box.dataset.stack
    })
    expect(stacks).toEqual(['', '', undefined, '', undefined, ''])
  })

  it('短框（data-tiny）不受影响', () => {
    const plan = planBox('写方案', { height: 46, width: 200 })
    plan.box.dataset.tiny = ''
    fitColumn(plan.column, 12)
    expect(plan.box.dataset.stack).toBeUndefined()
    expect(plan.title.style.fontSize).toBe('')
  })
})

describe('fitColumn：短框', () => {
  /** [类名, 上边缘, 高度, 左, 右, 是不是短框] */
  function shorts(...items: Array<[string, number, number, number, number, boolean]>): HTMLElement[] {
    const column = document.createElement('div')
    const boxes = items.map(([kind, top, height, left, right, tiny]) => {
      const box = document.createElement('button')
      box.className = kind
      if (tiny) box.dataset.tiny = ''
      if (kind !== 'db-block db-block-more') box.innerHTML = `<span class="${kind}-title">短事</span>`
      box.getBoundingClientRect = () => ({ top, height, left, right }) as DOMRect
      column.append(box)
      return box
    })
    fitColumn(column, 12)
    return boxes
  }
  const hidden = (box: HTMLElement | undefined): boolean => box?.querySelector('span')?.style.display === 'none'

  it('下面没有框：补到 12px；水平不交叠的不算', () => {
    const [plan, trace] = shorts(['db-block', 1, 6, 0, 60, true], ['db-trace', 3, 5, 61, 100, true])
    expect(plan?.style.minHeight).toBe('12px')
    expect(trace?.style.minHeight).toBe('12px')
    expect(hidden(plan)).toBe(false)
  })

  it('下面紧接着别的框：只补到不压上它，满 10 分钟写字，不到的只留颜色', () => {
    const [ten, next] = shorts(['db-block', 1, 6, 0, 60, true], ['db-block', 9, 46, 0, 60, false])
    expect(ten?.style.minHeight).toBe('8px')
    expect(hidden(ten)).toBe(false)
    expect(next?.style.minHeight).toBe('')
    const [fivePlan] = shorts(['db-block', 1, 2, 0, 60, true], ['db-block', 5, 46, 0, 60, false])
    expect(hidden(fivePlan)).toBe(true)
    const [five] = shorts(['db-trace', 0, 4, 0, 60, true], ['db-trace', 10, 30, 0, 60, false], ['db-trace', 20, 30, 0, 60, false])
    expect(five?.style.minHeight).toBe('10px')
    expect(hidden(five)).toBe(false)
  })

  it('补高不伸进暂停段：5 分钟的专注后面马上暂停，仍只留颜色', () => {
    const column = document.createElement('div')
    column.innerHTML = '<button class="db-trace" data-tiny><span class="db-trace-title">短事</span></button><span class="db-trace-pause"></span>'
    const [five, pause] = [...column.children] as HTMLElement[]
    five!.getBoundingClientRect = () => ({ top: 0, height: 4, left: 0, right: 60 }) as DOMRect
    pause!.getBoundingClientRect = () => ({ top: 4, height: 8, left: 0, right: 60 }) as DOMRect
    fitColumn(column, 12)
    expect(five!.style.minHeight).toBe('')
    expect(hidden(five)).toBe(true)
  })

  it('「+N」也不能压到', () => {
    const [plan] = shorts(['db-block', 1, 6, 0, 60, true], ['db-block db-block-more', 12, 20, 0, 60, false])
    expect(plan?.style.minHeight).toBe('9px')
  })
})

describe('周视图里的标题和开始时间', () => {
  it('专注块写「标题 + 开始时间」，前一天延续来的写 00:00；不到 15 分钟的只写标题', async () => {
    const focus = (intervalId: number, taskTitle: string, startAt: number, endAt: number) => ({
      intervalId, sessionId: `ses_${intervalId}`, taskId: `tsk_${intervalId}`, taskTitle, projectColor: null, startAt, endAt,
    })
    const bridge = mainBridge().handle('sessions.range', () => ok([
      focus(1, '读论文', at('2026-11-10', '09:00'), at('2026-11-10', '10:00')),
      focus(2, '赶稿', at('2026-11-10', '23:00'), at('2026-11-11', '08:00')),
      focus(3, '回微信', at('2026-11-10', '11:00'), at('2026-11-10', '11:14')),
      focus(4, '取快递', at('2026-11-10', '12:05'), at('2026-11-10', '12:20')),
    ]))
    await mountMain(bridge, { name: 'week', date: '2026-11-11' })
    const texts = (id: number) => [...document.querySelectorAll<HTMLElement>(`[data-focus="${id}"]`)]
      .map(el => [el.textContent, el.hasAttribute('data-tiny')])
    expect(texts(1)).toEqual([['读论文 09:00', false]])
    expect(texts(2)).toEqual([['赶稿 23:00', false], ['赶稿 00:00', false]])
    expect(texts(3)).toEqual([['回微信', true]])
    expect(texts(4)).toEqual([['取快递 12:05', false]])
  })

  it.each([
    ['周视图', '12px', {}],
    ['3 天视图', '13px', { days: 3 }],
  ] as const)('打开%s时按列定字号：计划块从 %s 起', async (_, font, days) => {
    vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(46)
    const bridge = mainBridge().handle('blocks.range', () => ok({
      blocks: [calendarBlock(block({ id: 'blk_1', startAt: at('2026-11-11', '09:00'), endAt: at('2026-11-11', '10:00') }), { taskTitle: '写方案' })],
      dueTasks: [],
    }))
    await mountMain(bridge, { name: 'week', date: '2026-11-11', ...days })
    expect(document.querySelector<HTMLElement>('[data-block="blk_1"] .db-block-title')?.style.fontSize).toBe(font)
  })
})
