import { describe, expect, it } from 'vitest'
import { resolveCaptureTarget, sameTarget } from '../../src/shared/attribution.ts'

const page = { target: { kind: 'task' as const, id: 'tsk_a' }, title: '页面任务', projectName: 'P' }

describe('快速记录的默认归属（R-02）', () => {
  it('用户明确选择的目标优先', () => {
    const r = resolveCaptureTarget({
      explicit: { target: { kind: 'project', id: 'prj_x' }, title: '项目 X', projectName: null },
      session: { id: 'wss_1', status: 'running', taskTitle: '会话任务', projectName: null },
      pageContext: page,
    })
    expect(r).toEqual({ target: { kind: 'project', id: 'prj_x' }, title: '项目 X', projectName: null, rule: 'explicit' })
  })

  it('其次是运行中的会话（AT-07）', () => {
    const r = resolveCaptureTarget({ explicit: null, session: { id: 'wss_1', status: 'running', taskTitle: '会话任务', projectName: 'P' }, pageContext: page })
    expect(r.rule).toBe('running-session')
    expect(r.target).toEqual({ kind: 'session', id: 'wss_1' })
  })

  it('暂停的会话不作为自动归属（AT-09）', () => {
    const r = resolveCaptureTarget({ explicit: null, session: { id: 'wss_1', status: 'paused', taskTitle: 'x', projectName: null }, pageContext: null })
    expect(r.rule).toBe('inbox')
    expect(r.target).toEqual({ kind: 'inbox' })
  })

  it('再其次是主窗口的页面上下文', () => {
    const r = resolveCaptureTarget({ explicit: null, session: { id: 'wss_1', status: 'paused', taskTitle: 'x', projectName: null }, pageContext: page })
    expect(r.rule).toBe('page-context')
    expect(r.target).toEqual({ kind: 'task', id: 'tsk_a' })
  })

  it('都没有时进入收件箱（AT-08）', () => {
    expect(resolveCaptureTarget({ explicit: null, session: null, pageContext: null }).rule).toBe('inbox')
  })

  it('sameTarget', () => {
    expect(sameTarget({ kind: 'inbox' }, { kind: 'inbox' })).toBe(true)
    expect(sameTarget({ kind: 'task', id: 'a' }, { kind: 'task', id: 'a' })).toBe(true)
    expect(sameTarget({ kind: 'task', id: 'a' }, { kind: 'project', id: 'a' })).toBe(false)
    expect(sameTarget(null, null)).toBe(true)
    expect(sameTarget(null, { kind: 'inbox' })).toBe(false)
  })
})
