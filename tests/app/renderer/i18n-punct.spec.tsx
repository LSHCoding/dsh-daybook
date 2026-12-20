// @vitest-environment jsdom
// 英文界面不出现写死的全角标点（审查 #100）：读屏名「标签：值」走文案字典。
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { FilterChip } from '../../../src/app/renderer/ui/FilterChip.tsx'
import { LocaleContext } from '../../../src/app/renderer/i18n.ts'
import { tUi } from '../../../src/shared/i18n/ui.ts'

afterEach(cleanup)

describe('过滤胶囊的读屏名', () => {
  it('英文用半角冒号，中文仍是全角', () => {
    render(<LocaleContext.Provider value="en"><FilterChip label="Project" anyText="Any" /></LocaleContext.Provider>)
    expect(screen.getByRole('button').getAttribute('aria-label')).toBe('Project: Any')
    cleanup()
    render(<LocaleContext.Provider value="zh"><FilterChip label="项目" anyText="全部" /></LocaleContext.Provider>)
    expect(screen.getByRole('button').getAttribute('aria-label')).toBe('项目：全部')
  })

  it('字典里的新键两种语言都有', () => {
    expect(tUi('en', 'common.withNote', { text: 'Save', note: '⌘↩' })).toBe('Save (⌘↩)')
    expect(tUi('zh', 'common.withNote', { text: '保存', note: '⌘↩' })).toBe('保存（⌘↩）')
  })
})
