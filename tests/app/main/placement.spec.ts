// 窗口位置（design-spec 9.1，需求 A-03 边界）：记住的位置不在屏幕上时回到主屏幕居中；小窗高度收进合理范围。
import { describe, expect, it } from 'vitest'
import {
  CAPTURE_HEIGHT, CAPTURE_WIDTH, captureBounds, clampCaptureHeight, mainWindowBounds, MAIN_DEFAULT_SIZE, resizeCaptureBounds,
} from '../../../src/app/main/placement.ts'

const PRIMARY = { x: 0, y: 25, width: 1440, height: 875 }
const SECOND = { x: 1440, y: 0, width: 1920, height: 1080 }

describe('mainWindowBounds', () => {
  it('记住的位置还在某个屏幕上：原样使用', () => {
    const saved = { x: 1600, y: 100, width: 1200, height: 800 }
    expect(mainWindowBounds(saved, [PRIMARY, SECOND], PRIMARY)).toEqual(saved)
  })

  it('记住的大小比屏幕可用区域还大（旧版本存下的全屏框）：大小收进区域，位置不动', () => {
    const saved = { x: 0, y: 25, width: 1440, height: 900 }
    expect(mainWindowBounds(saved, [PRIMARY], PRIMARY)).toEqual({ x: 0, y: 25, width: 1440, height: 875 })
  })

  it('外接大屏上拉大的窗口，拔掉外接屏后原点处的笔记本屏放不下：收小并挪进屏幕', () => {
    const laptop = { x: 0, y: 0, width: 1512, height: 957 }
    const saved = { x: 80, y: 50, width: 2400, height: 1300 }
    expect(mainWindowBounds(saved, [laptop], laptop)).toEqual({ x: 0, y: 0, width: 1512, height: 957 })
    // 只有宽度超出：位置也往回挪，右边不再伸出屏幕。
    const wide = { x: 300, y: 100, width: 1600, height: 700 }
    expect(mainWindowBounds(wide, [laptop], laptop)).toEqual({ x: 0, y: 100, width: 1512, height: 700 })
  })

  it('显示器拔掉了（重叠不足）：回到主屏幕居中，大小保留', () => {
    const saved = { x: 1600, y: 100, width: 1000, height: 700 }
    expect(mainWindowBounds(saved, [PRIMARY], PRIMARY)).toEqual({ x: 220, y: 113, width: 1000, height: 700 })
  })

  it('没有记录时用默认大小在主屏幕居中；屏幕放不下时收进屏幕', () => {
    const { width, height } = MAIN_DEFAULT_SIZE
    expect(mainWindowBounds(null, [PRIMARY], PRIMARY)).toEqual({ x: 120, y: 63, width, height })
    const small = { x: 0, y: 0, width: 1024, height: 640 }
    expect(mainWindowBounds(null, [small], small)).toEqual({ x: 0, y: 0, width: 1024, height: 640 })
  })
})

describe('快速记录小窗', () => {
  it('记住的位置在屏幕上就用，伸出屏幕的部分挪回来', () => {
    expect(captureBounds({ x: 100, y: 200 }, 160, [PRIMARY], PRIMARY)).toEqual({ x: 100, y: 200, width: CAPTURE_WIDTH, height: 160 })
    const moved = captureBounds({ x: 1100, y: 200 }, 160, [PRIMARY], PRIMARY)
    expect(moved).toEqual({ x: 1440 - CAPTURE_WIDTH, y: 200, width: CAPTURE_WIDTH, height: 160 })
  })

  it('没有记住的位置、或者不在任何屏幕上：鼠标所在屏幕的上方四分之一处水平居中', () => {
    const expected = { x: (1440 - CAPTURE_WIDTH) / 2, y: 25 + Math.round(875 / 4), width: CAPTURE_WIDTH, height: 160 }
    expect(captureBounds(null, 160, [PRIMARY], PRIMARY)).toEqual(expected)
    expect(captureBounds({ x: 5000, y: 5000 }, 160, [PRIMARY], PRIMARY)).toEqual(expected)
  })

  it('高度收进合理范围，不超过屏幕可用高度；不是有限数时用初始高度', () => {
    expect(clampCaptureHeight(10, PRIMARY)).toBe(CAPTURE_HEIGHT.min)
    expect(clampCaptureHeight(298.4, PRIMARY)).toBe(298)
    expect(clampCaptureHeight(5_000, PRIMARY)).toBe(CAPTURE_HEIGHT.max)
    expect(clampCaptureHeight(5_000, { x: 0, y: 0, width: 800, height: 400 })).toBe(400)
    expect(clampCaptureHeight(Number.NaN, PRIMARY)).toBe(CAPTURE_HEIGHT.initial)
  })

  it('变高时上边不动；伸出屏幕底部时整体往上挪', () => {
    const short = { width: 480, height: 158 }
    expect(resizeCaptureBounds({ x: 10, y: 100, ...short }, 298, PRIMARY)).toEqual({ x: 10, y: 100, width: 480, height: 298 })
    expect(resizeCaptureBounds({ x: 10, y: 800, ...short }, 298, PRIMARY)).toEqual({ x: 10, y: 602, width: 480, height: 298 })
  })

  it('不小于用户拖出来的高度：内容更高时按内容，收起后回到较大的那个', () => {
    const current = { x: 10, y: 100, width: 480, height: 400 }
    expect(resizeCaptureBounds(current, 134, PRIMARY, 400)).toEqual({ x: 10, y: 100, width: 480, height: 400 })
    expect(resizeCaptureBounds(current, 446, PRIMARY, 400)).toEqual({ x: 10, y: 100, width: 480, height: 446 })
    expect(resizeCaptureBounds(current, 134, PRIMARY, 700)).toEqual({ x: 10, y: 100, width: 480, height: 700 })
  })

  it('指定宽度时沿用它（用户拖过的宽度），但不超过所在屏幕的宽度', () => {
    expect(captureBounds({ x: 100, y: 200 }, 160, [PRIMARY], PRIMARY, 700)).toEqual({ x: 100, y: 200, width: 700, height: 160 })
    expect(captureBounds({ x: 0, y: 200 }, 160, [PRIMARY], PRIMARY, 1800)).toEqual({ x: 0, y: 200, width: 1440, height: 160 })
    expect(captureBounds(null, 160, [PRIMARY], PRIMARY, 1800)).toMatchObject({ x: 0, width: 1440 })
  })
})
