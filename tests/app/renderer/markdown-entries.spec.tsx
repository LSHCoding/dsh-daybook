// @vitest-environment jsdom
// 记录正文的 Markdown（V0.1.5）：「记一条」用 Markdown 编辑框、保存原文；收件箱里的记录按格式显示，编辑时拿到的是原文。
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { cleanup, fireEvent, screen, within } from '@testing-library/react'
import { editorText, replaceEditorText } from './editor-helpers.ts'
import { disposeControllers, entry, entryView, installDomStubs, mainBridge, mountMain, ok, settle, trapUnhandled } from './helpers.tsx'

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
  checkUnhandled()
})

const SOURCE = '**结论**：先做 #读书 计划\n- 第一条\n- 第二条'

describe('「记一条」的 Markdown 编辑框', () => {
  it('打开时焦点在编辑框；空时有占位，输入后收起；⌘↩ 保存的是原文', async () => {
    const bridge = mainBridge().handle('entries.create', () => ok(entry({ body: SOURCE })))
    await mountMain(bridge)
    fireEvent.keyDown(window, { key: 'N', code: 'KeyN', metaKey: true, shiftKey: true })
    const dialog = screen.getByRole('dialog', { name: '记一条' })
    const text = within(dialog).getByRole('textbox', { name: '记一条' })
    expect(document.activeElement).toBe(text)
    expect(dialog.querySelector('.db-inbox-ph')).not.toBeNull()
    replaceEditorText(text, SOURCE)
    expect(dialog.querySelector('.db-inbox-ph')).toBeNull()
    expect(text.querySelector('.db-tag')?.textContent).toBe('#读书')
    fireEvent.keyDown(text, { key: 'Enter', code: 'Enter', metaKey: true })
    await settle()
    expect(bridge.callsTo('entries.create')[0]).toMatchObject({ body: SOURCE })
  })

  it('普通文字行上按 Tab 不被编辑框吃掉，键盘能移到对话框里的按钮（不困住焦点）', async () => {
    await mountMain(mainBridge())
    fireEvent.keyDown(window, { key: 'N', code: 'KeyN', metaKey: true, shiftKey: true })
    const dialog = screen.getByRole('dialog', { name: '记一条' })
    const text = within(dialog).getByRole('textbox', { name: '记一条' })
    replaceEditorText(text, '一行字')
    const event = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })
    text.dispatchEvent(event)
    // 编辑框没处理（没有 preventDefault），按键交给浏览器或 Modal 的焦点循环；内容不变。
    expect(editorText(text)).toBe('一行字')
    expect(event.defaultPrevented).toBe(false)
  })

  it('Tab、⇧Tab 在对话框里首尾相接，能绕回正文编辑框', async () => {
    await mountMain(mainBridge())
    fireEvent.keyDown(window, { key: 'N', code: 'KeyN', metaKey: true, shiftKey: true })
    const dialog = screen.getByRole('dialog', { name: '记一条' })
    const text = within(dialog).getByRole('textbox', { name: '记一条' })
    expect(document.activeElement).toBe(text)
    // 底栏最后一个按钮往后：回到正文
    const buttons = within(dialog).getAllByRole('button')
    const last = buttons.at(-1)!
    last.focus()
    fireEvent.keyDown(last, { key: 'Tab' })
    expect(document.activeElement).toBe(text)
    // 正文往前：到最后一个按钮
    fireEvent.keyDown(text, { key: 'Tab', shiftKey: true })
    expect(document.activeElement).toBe(last)
  })

  it('空内容保存时编辑框标为无效并说明', async () => {
    const bridge = mainBridge()
    await mountMain(bridge)
    fireEvent.keyDown(window, { key: 'N', code: 'KeyN', metaKey: true, shiftKey: true })
    const dialog = screen.getByRole('dialog', { name: '记一条' })
    const text = within(dialog).getByRole('textbox', { name: '记一条' })
    fireEvent.keyDown(text, { key: 'Enter', code: 'Enter', metaKey: true })
    await settle()
    expect(within(dialog).getByRole('alert').textContent).toContain('内容为空')
    expect(text.getAttribute('aria-invalid')).toBe('true')
    expect(bridge.callsTo('entries.create')).toEqual([])
  })
})

describe('收件箱里记录的 Markdown 显示与编辑', () => {
  it('正文按格式显示（粗体、列表、#标签）；编辑时编辑框里是原文，保存原文', async () => {
    const view = entryView(entry({ id: 'ent_md', body: SOURCE }))
    const bridge = mainBridge()
      .handle('entries.inbox', () => ok([view]))
      .handle('entries.update', ({ body }) => ok({ ...view.entry, body }))
    await mountMain(bridge, { name: 'inbox' })
    const item = document.querySelector<HTMLElement>('[data-entry]')
    if (item === null) throw new Error('entry row is not rendered')
    const body = item.querySelector('.db-inbox-body .db-md')
    expect(body?.querySelector('strong')?.textContent).toBe('结论')
    expect(Array.from(body?.querySelectorAll('li') ?? [], node => node.textContent)).toEqual(['第一条', '第二条'])
    expect(body?.querySelector('.db-tag')?.textContent).toBe('#读书')

    fireEvent.click(within(item).getByRole('button', { name: '编辑' }))
    const box = within(item).getByRole('textbox', { name: '编辑' })
    expect(editorText(box)).toBe(SOURCE)
    replaceEditorText(box, `${SOURCE}\n- 第三条`)
    fireEvent.keyDown(box, { key: 'Enter', metaKey: true })
    await settle()
    expect(bridge.callsTo('entries.update')).toEqual([{ id: 'ent_md', body: `${SOURCE}\n- 第三条` }])
  })
})
