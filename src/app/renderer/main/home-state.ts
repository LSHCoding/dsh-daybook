// 「今天」页自己的一点界面状态：窄窗口里右边的日程开没开。宽窗口一直开着。

import type { LocalDate, UiPage } from '../../../shared/types.ts'
import { createStore } from '../store.ts'

export const homeStore = createStore({ grid: false })
export const showGrid = (grid: boolean): void => {
  homeStore.update(state => (state.grid === grid ? state : { grid }))
}

/** 那天的页；今天不带日期，过了零点跟着换天。 */
export const homeOf = (date: LocalDate, today: LocalDate): UiPage => (date === today ? { name: 'home' } : { name: 'home', date })
