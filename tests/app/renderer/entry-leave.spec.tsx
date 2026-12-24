// @vitest-environment jsdom
// 记录的行内编辑：改过没存就被拆掉（去编辑另一条、换页）时，内容照样存进去，不静默丢字（红线 1，审查 #20）。
// Esc 和「取消」才是放弃。保存失败时内容记在总控里，重新打开同一条时放回编辑框。
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import {
  disposeControllers, entry, entryView, fail, installDomStubs, mainBridge, mountMain, ok, settle, trapUnhandled, type FakeBridge,
} from './helpers.tsx'
import { editorText, replaceEditorText } from './editor-helpers.ts'

let checkUnhandled: () => void

beforeAll(() => {
  installDomStubs()
})

beforeEach(() => {
  checkUnhandled = trapUnhandled()
})

afterEach(() => {
  cleanup()
  disposeControllers()
  vi.restoreAllMocks()
  checkUnhandled()
})

const A = entry({ id: 'ent_a', body: '买猫粮' })
const B = entry({ id: 'ent_b', body: '博客选题' })

function bridgeWith(): FakeBridge {
  return mainBridge()
    .handle('entries.inbox', () => ok([entryView(A), entryView(B)]))
    .handle('entries.update', ({ id, body }) => ok({ ...(id === A.id ? A : B), body }))
}

function row(id: string): HTMLElement {
  return document.querySelector<HTMLElement>(`[data-entry="${id}"]`)!
}

async function startEditing(id: string, text: string): Promise<HTMLElement> {
  fireEvent.click(within(row(id)).getByRole('button', { name: '编辑' }))
  await settle()
  const editor = within(row(id)).getByRole('textbox')
  replaceEditorText(editor, text)
  return editor
}

describe('收件箱行内编辑被拆掉', () => {
  it('改了 A 又去编辑 B：A 的改动存进数据库，并提示已保存', async () => {
    const bridge = bridgeWith()
    await mountMain(bridge, { name: 'inbox' })
    await startEditing('ent_a', '买猫粮和猫砂，周六前')
    fireEvent.click(within(row('ent_b')).getByRole('button', { name: '编辑' }))
    await settle()
    expect(bridge.callsTo('entries.update')).toEqual([{ id: 'ent_a', body: '买猫粮和猫砂，周六前' }])
    expect(within(row('ent_b')).getByRole('textbox')).not.toBeNull()
    expect(screen.getByText('已保存想法')).not.toBeNull()
  })

  it('改了没存就换页：改动存进数据库', async () => {
    const bridge = bridgeWith()
    const { controller } = await mountMain(bridge, { name: 'inbox' })
    await startEditing('ent_a', '买猫粮和猫砂')
    act(() => {
      controller.navigate({ name: 'week' })
    })
    await settle()
    expect(bridge.callsTo('entries.update')).toEqual([{ id: 'ent_a', body: '买猫粮和猫砂' }])
  })

  it('没改动、Esc 放弃、取消放弃、清空：都不写数据库', async () => {
    const bridge = bridgeWith()
    await mountMain(bridge, { name: 'inbox' })
    // 没改动
    fireEvent.click(within(row('ent_a')).getByRole('button', { name: '编辑' }))
    await settle()
    fireEvent.click(within(row('ent_b')).getByRole('button', { name: '编辑' }))
    await settle()
    // Esc 放弃
    const editorB = within(row('ent_b')).getByRole('textbox')
    replaceEditorText(editorB, '改了又放弃')
    fireEvent.keyDown(editorB, { key: 'Escape' })
    await settle()
    // 取消放弃
    await startEditing('ent_a', '也放弃')
    fireEvent.click(within(row('ent_a')).getByRole('button', { name: '取消' }))
    await settle()
    // 清空后拆掉：空内容存不了，原文不动
    await startEditing('ent_b', '   ')
    fireEvent.click(within(row('ent_a')).getByRole('button', { name: '编辑' }))
    await settle()
    expect(bridge.callsTo('entries.update')).toEqual([])
  })

  it('拆掉时保存失败：弹带重试的气泡，重新打开同一条时内容放回编辑框', async () => {
    const bridge = bridgeWith()
    let failing = true
    bridge.handle('entries.update', ({ id, body }) => (failing ? fail('daybook/unavailable') : ok({ ...(id === A.id ? A : B), body })))
    await mountMain(bridge, { name: 'inbox' })
    await startEditing('ent_a', '没存上的字')
    fireEvent.click(within(row('ent_b')).getByRole('button', { name: '编辑' }))
    await settle()
    expect(screen.getByRole('button', { name: '重试' })).not.toBeNull()
    failing = false
    fireEvent.click(within(row('ent_a')).getByRole('button', { name: '编辑' }))
    await settle()
    expect(editorText(within(row('ent_a')).getByRole('textbox'))).toBe('没存上的字')
    fireEvent.click(within(row('ent_a')).getByRole('button', { name: '保存' }))
    await settle()
    expect(bridge.callsTo('entries.update').at(-1)).toEqual({ id: 'ent_a', body: '没存上的字' })
  })

  it('退出前的 ui.flushEdits 也把没存上的改动写进去', async () => {
    const bridge = bridgeWith().handle('ui.editsFlushed', () => ok({}))
    await mountMain(bridge, { name: 'inbox' })
    await startEditing('ent_a', '退出前改的')
    act(() => {
      bridge.emit('ui.flushEdits', {})
    })
    await settle()
    expect(bridge.callsTo('entries.update')).toEqual([{ id: 'ent_a', body: '退出前改的' }])
    expect(bridge.callsTo('ui.editsFlushed')).toHaveLength(1)
  })
})
