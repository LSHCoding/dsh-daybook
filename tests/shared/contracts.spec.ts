import { describe, expect, it } from 'vitest'
import { APP_EVENTS, APP_METHODS, isAppEvent, isAppMethod } from '../../src/shared/app-api.ts'
import { APP_TO_HOST_NOTIFICATIONS, APP_TO_HOST_REQUESTS, HOST_TO_APP_NOTIFICATIONS, HOST_TO_APP_REQUESTS } from '../../src/shared/protocol.ts'
import { TOOL_NAMES } from '../../src/shared/tools.ts'

describe('契约清单', () => {
  it('渲染进程方法与事件白名单没有重复，未知名字被拒绝', () => {
    expect(new Set(APP_METHODS).size).toBe(APP_METHODS.length)
    expect(new Set(APP_EVENTS).size).toBe(APP_EVENTS.length)
    expect(isAppMethod('projects.list')).toBe(true)
    expect(isAppMethod('constructor')).toBe(false)
    expect(isAppMethod('__proto__')).toBe(false)
    expect(isAppEvent('data.changed')).toBe(true)
    expect(isAppEvent('toString')).toBe(false)
  })

  it('协议方法名没有重复，两个方向不重名', () => {
    const all = [...HOST_TO_APP_REQUESTS, ...HOST_TO_APP_NOTIFICATIONS, ...APP_TO_HOST_REQUESTS, ...APP_TO_HOST_NOTIFICATIONS]
    expect(new Set(all).size).toBe(all.length)
  })

  it('工具名都带 daybook_ 前缀，避开 dsh 内置工具名（N-06.3）', () => {
    for (const name of TOOL_NAMES) {
      expect(name.startsWith('daybook_')).toBe(true)
      expect(/^(todo_|task_|schedule_|.*goal|propose_action$|exit_plan_mode$)/.test(name)).toBe(false)
    }
  })
})
