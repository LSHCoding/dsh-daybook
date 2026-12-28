import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const root = new URL('../../', import.meta.url)

describe('两份 README', () => {
  // npm 的包页面只显示一份 README，从根目录的 README、README.* 里取它先遇到的那份：0.1.6 到 0.1.9 都取成了 README.zh.md。
  // 只从 package.json 的 files 里去掉没有用，npm 打包时总会带上根目录的 README.*，所以中文版放在 docs/。
  it('根目录只有英文的 README.md，中文版在 docs/ 并随包发布', () => {
    expect(readdirSync(root).filter(name => /^readme(\..*)?$/i.test(name))).toEqual(['README.md'])
    const metadata = JSON.parse(readFileSync(new URL('package.json', root), 'utf8')) as { files: string[] }
    expect(metadata.files).toContain('docs/README.zh.md')
  })

  it.each(['README.md', 'docs/README.zh.md'])('%s 里的本地链接都指向存在的文件', (path) => {
    const file = new URL(path, root)
    const links = [...readFileSync(file, 'utf8').matchAll(/\]\(([^)]+)\)/g)].map(match => match[1]!)
    const local = links.filter(link => !/^(?:https?:|#)/.test(link))
    expect(local.length).toBeGreaterThan(0)
    expect(local.filter(link => !existsSync(new URL(link, file)))).toEqual([])
  })
})
