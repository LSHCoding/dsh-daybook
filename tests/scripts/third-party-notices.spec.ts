import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'

const requireFromRepo = createRequire(import.meta.url)
const requireFromReactDom = createRequire(requireFromRepo.resolve('react-dom/package.json'))
const notice = readFileSync(new URL('../../THIRD_PARTY_NOTICES.md', import.meta.url), 'utf8')

function copyrightLine(packageJson: string): string {
  const license = readFileSync(join(dirname(packageJson), 'LICENSE'), 'utf8')
  const line = license.split(/\r?\n/).find(text => text.startsWith('Copyright'))
  if (line === undefined) throw new Error(`No copyright line in ${packageJson}`)
  return line
}

function section(heading: string): string | undefined {
  return notice.split(/^## /m).find(text => text.split('\n', 1)[0]?.trimEnd() === heading)
}

describe('发布包里的第三方署名', () => {
  it('包含主题、配置页来源和 dsh-promptx 的原版权行', () => {
    const dshCopyright = copyrightLine(requireFromRepo.resolve('@deepseek-ai/dsh-client-ui-theme/package.json'))
    expect(section('DeepSeek Harness')).toContain(dshCopyright)
    expect(section('DeepSeek Harness')).toContain('settings controls and styles')
    expect(section('dsh-promptx')).toContain('Copyright (c) 2026 Shuai Ling')
    const metadata = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { files: string[] }
    expect(metadata.files).toContain('THIRD_PARTY_NOTICES.md')
  })

  it('照录渲染包所含 React、ReactDOM 和 scheduler 的版权', () => {
    const bundled = section('Bundled in the companion app')
    for (const [name, resolver] of [['react', requireFromRepo], ['react-dom', requireFromRepo], ['scheduler', requireFromReactDom]] as const) {
      expect(bundled).toContain(copyrightLine(resolver.resolve(`${name}/package.json`)))
    }
    expect(bundled).toContain('scheduler')
  })
})
