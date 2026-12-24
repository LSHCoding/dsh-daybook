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
/** 露出来的文字（去掉收起的时间）。每个字宽一个字号，和中文一样。 */
function visibleText(title: HTMLElement): string {
  const time = title.querySelector<HTMLElement>('.db-block-time')
  const text = title.textContent
  return (time?.style.display === 'none' ? text.replace(time.textContent, '') : text).trim()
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
        return Math.round(lines * fontOf(title) * (box.dataset.tight === undefined ? 1.25 : 1.1))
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
  Object.defineProperty(box, 'clientHeight', { get: () => height })
  const room = { width }
  stubTitle(title, room, word)
  document.body.append(column)
  return { column, box, title, room, time: column.querySelector<HTMLElement>('.db-block-time')! }
}

describe('fitColumn：正常的框', () => {
  it('放得下就用最大字号；3 天视图的上限更大', () => {
    const { column, title, time } = planBox('写方案', { height: 46, width: 200 })
    fitColumn(column, 14)
    expect(title.style.fontSize).toBe('14px')
    expect(time.style.display).toBe('')
    fitColumn(column, 16)
    expect(title.style.fontSize).toBe('16px')
  })

  it('高度不够就降字号；英文词会被拆开也降，不改成拆词', () => {
    // 10 个字：13.5px 一行只放 7 个、两行要 34px；12px 一行 8 个、两行 30px，正好放进 34 − 4
    const tall = planBox('一二三四', { height: 34, width: 100 })
    fitColumn(tall.column, 14)
    expect(tall.title.style.fontSize).toBe('12px')
    const word = planBox('arXiv', { height: 90, width: 60, word: 5 })
    fitColumn(word.column, 14)
    expect(word.title.style.fontSize).toBe('12px')
    expect(word.title.style.overflowWrap).toBe('')
  })

  it('词比一行还宽：10px 拆词，时间留着', () => {
    const { column, title, time } = planBox('Introduction', { height: 90, width: 60, word: 12 })
    fitColumn(column, 14)
    expect(title.style.fontSize).toBe('10px')
    expect(title.style.overflowWrap).toBe('anywhere')
    expect(time.style.display).toBe('')
    expect(title.style.webkitLineClamp).toBe('')
  })

  it('带时间放不下：收起时间，重新从最大字号试', () => {
    const { column, title, time } = planBox('写方案', { height: 22, width: 50 })
    fitColumn(column, 14)
    expect(time.style.display).toBe('none')
    expect(title.style.fontSize).toBe('14px')
  })

  it('框比「09:00」还窄：拆词也放不下时间，收起时间而不是裁掉半截', () => {
    const { column, title, time } = planBox('写方案', { height: 94, width: 15 })
    Object.defineProperty(title, 'scrollWidth', { get: () => (time.style.display === 'none' ? 15 : 24) })
    fitColumn(column, 14)
    expect(time.style.display).toBe('none')
    expect(title.style.fontSize).toBe('14px')
  })

  it('矮框去掉内边距、收紧行距写成两行；还放不下才截断', () => {
    const tight = planBox('一二三四五六七八', { height: 22, width: 50, size: 'xs', pad: 1 })
    fitColumn(tight.column, 14)
    expect(tight.box.dataset.tight).toBe('')
    expect(tight.title.style.webkitLineClamp).toBe('')
    const clipped = planBox('一二三四五六七八九十一二', { height: 22, width: 50, size: 'xs', pad: 1 })
    fitColumn(clipped.column, 14)
    expect(clipped.title.style.webkitLineClamp).toBe('2')
  })

  it('45 分钟的框截断前同样收紧，多写一行；框变大后上次写的都清掉', () => {
    const { column, box, title, time, room } = planBox('一二三四五六七八九十一二三四五六七八九十', { height: 34, width: 50 })
    fitColumn(column, 14)
    expect(box.dataset.tight).toBe('')
    expect(title.style.webkitLineClamp).toBe('3')
    room.width = 600
    fitColumn(column, 14)
    expect(box.dataset.tight).toBeUndefined()
    expect(title.getAttribute('style')).toBe('font-size: 14px;')
    expect(time.style.display).toBe('')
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
    fitColumn(column, 14)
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
    fitColumn(column, 14)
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

  it('打开周视图时按列定字号：计划块从 14px 起', async () => {
    vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(46)
    const bridge = mainBridge().handle('blocks.range', () => ok({
      blocks: [calendarBlock(block({ id: 'blk_1', startAt: at('2026-11-11', '09:00'), endAt: at('2026-11-11', '10:00') }), { taskTitle: '写方案' })],
      dueTasks: [],
    }))
    await mountMain(bridge, { name: 'week', date: '2026-11-11' })
    expect(document.querySelector<HTMLElement>('[data-block="blk_1"] .db-block-title')?.style.fontSize).toBe('14px')
  })
})
