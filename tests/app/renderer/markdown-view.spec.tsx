// @vitest-environment jsdom
// Markdown 的只读显示：按语法生成元素、#标签、单换行、链接不可点、原始 HTML 当文字。
import { readFileSync } from 'node:fs'
import { cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { MarkdownView } from '../../../src/app/renderer/ui/MarkdownView.tsx'
import { tagColorIndex } from '../../../src/shared/tag-colors.ts'

afterEach(() => {
  cleanup()
})

function view(text: string): HTMLElement {
  const { container } = render(<MarkdownView text={text} className="db-note-body" />)
  const root = container.firstElementChild
  if (!(root instanceof HTMLElement)) throw new Error('not rendered')
  return root
}

/** 元素树的简写：标签名加子节点，文字原样，便于整体比较结构。 */
function shape(node: Node): unknown {
  if (node.nodeType === Node.TEXT_NODE) return node.textContent
  const element = node as Element
  const children = Array.from(element.childNodes, shape)
  return { [element.tagName.toLowerCase()]: children }
}

describe('MarkdownView', () => {
  it('段落、标题、强调、删除线、行内代码按语法生成元素，外层带调用方的类名', () => {
    const root = view('## 周会\n\n**结论** 和 *想法*，~~作废~~，`npm test`')
    expect(root.className).toBe('db-md db-note-body')
    expect(Array.from(root.childNodes, shape)).toEqual([
      { h2: ['周会'] },
      { p: [{ strong: ['结论'] }, ' 和 ', { em: ['想法'] }, '，', { del: ['作废'] }, '，', { code: ['npm test'] }] },
    ])
    expect(root.querySelector('h2')?.className).toBe('db-md-h db-md-h2')
  })

  it('Setext 标题（下一行写 --- 或 ===）只显示标题文字，后面不多出空行', () => {
    const root = view('总结\n---\n\n多行的\n标题  \n===')
    expect(Array.from(root.childNodes, shape)).toEqual([
      { h2: ['总结'] },
      { h1: ['多行的', { br: [] }, '标题'] },
    ])
  })

  it('段落里的单个换行显示成换行；续行前面的缩进和引用符号不显示', () => {
    const root = view('第一行\n第二行\n\n> 引用一\n> 引用二')
    expect(Array.from(root.childNodes, shape)).toEqual([
      { p: ['第一行', { br: [] }, '第二行'] },
      { blockquote: [{ p: ['引用一', { br: [] }, ' 引用二'] }] },
    ])
  })

  it('有序、无序、嵌套和任务列表', () => {
    const root = view('- 甲\n  - 甲一\n- [x] 完成\n- [ ] 没做\n\n3. 三\n4. 四')
    const lists = root.querySelectorAll(':scope > ul, :scope > ol')
    expect(lists).toHaveLength(2)
    expect(root.querySelector('ul ul li')?.textContent).toBe('甲一')
    const checks = Array.from(root.querySelectorAll<HTMLInputElement>('li.db-md-task-item input[type="checkbox"]'))
    expect(checks.map(check => [check.checked, check.disabled])).toEqual([[true, true], [false, true]])
    expect(Array.from(root.querySelectorAll('li.db-md-task-item'), item => item.textContent)).toEqual(['完成', '没做'])
    expect(root.querySelector('ol')?.getAttribute('start')).toBe('3')
    expect(Array.from(root.querySelectorAll('ol li'), item => item.textContent)).toEqual(['三', '四'])
  })

  it('代码块原样显示，里面的语法和 # 都不解析；分隔线', () => {
    const root = view('```js\nconst a = 1 // **不是粗体** #不是标签\n```\n\n---\n\n    缩进代码\n      再缩进')
    const blocks = Array.from(root.querySelectorAll('pre code'), node => node.textContent)
    expect(blocks).toEqual(['const a = 1 // **不是粗体** #不是标签', '缩进代码\n  再缩进'])
    expect(root.querySelector('pre strong, pre .db-tag')).toBeNull()
    expect(root.querySelector('hr')).not.toBeNull()
  })

  it('#标签显示成带颜色的小标签，# 留在文字里；标题、行内代码、链接地址里的不算', () => {
    const root = view('# 标题 #会议\n\n今天 #读书，`#代码` [看](https://x/#锚点) C#')
    const tags = Array.from(root.querySelectorAll<HTMLElement>('.db-tag'))
    expect(tags.map(tag => tag.textContent)).toEqual(['#会议', '#读书'])
    expect(tags.map(tag => tag.dataset.color)).toEqual([String(tagColorIndex('会议')), String(tagColorIndex('读书'))])
    expect(root.querySelector('h1')?.textContent).toBe('标题 #会议')
  })

  it('链接显示成文字（悬停看地址），不生成可点的 <a>，不会把窗口导航走', () => {
    const root = view('看 [文档](https://example.com "标题") 和 <https://a.b/c>，[只有括号]')
    expect(root.querySelector('a')).toBeNull()
    const links = Array.from(root.querySelectorAll<HTMLElement>('.db-md-link'))
    expect(links.map(link => [link.textContent, link.title])).toEqual([['文档', 'https://example.com'], ['https://a.b/c', 'https://a.b/c']])
    expect(root.textContent).toBe('看 文档 和 https://a.b/c，[只有括号]')
  })

  it('原始 HTML、注释、实体照原文当文字显示，不生成元素', () => {
    const root = view('<b>粗</b> <img src=x onerror=alert(1)> &amp; <!-- 注释 -->\n\n<div>\n块\n</div>')
    expect(root.querySelector('b, img, div div')).toBeNull()
    expect(root.textContent).toBe('<b>粗</b> <img src=x onerror=alert(1)> &amp; <!-- 注释 --><div>块</div>')
    expect(root.querySelectorAll('br')).toHaveLength(2)
  })

  it('转义的符号只显示符号本身；行尾两个空格的硬换行显示成换行；空正文什么都不画', () => {
    const root = view('\\*不是斜体\\*  \n下一行')
    expect(root.querySelector('em')).toBeNull()
    expect(Array.from(root.childNodes, shape)).toEqual([{ p: ['*', '不是斜体', '*', { br: [] }, '下一行'] }])
    expect(view('').childNodes).toHaveLength(0)
  })
})

describe('样式（jsdom 不加载 CSS，直接核对源文件）', () => {
  it('#标签的样式只作用在带 data-color 的元素上，不会盖住同名的状态标签', () => {
    const css = readFileSync('src/app/renderer/styles/editor.css', 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
    const selectors = css.match(/\.db-tag(?![\w-])\S*/g) ?? []
    expect(selectors.length).toBeGreaterThan(0)
    expect(selectors.filter(selector => !selector.startsWith('.db-tag[data-color'))).toEqual([])
  })
})
