// 版本号比较（design-spec 5.3 选副本、5.8 握手时比较 Host 与小程序）。
import { describe, expect, it } from 'vitest'

import { compareHostToApp, compareSemver, parseSemver } from '../../src/companion/version.ts'

const A = 'a'.repeat(64)
const B = 'b'.repeat(64)

describe('compareSemver', () => {
  it.each([
    ['0.1.0', '0.1.0', 0],
    ['0.2.0', '0.1.9', 1],
    ['0.10.0', '0.9.0', 1],
    ['1.0.0-rc.1', '1.0.0', -1],
    ['1.0.0-rc.10', '1.0.0-rc.9', 1],
    ['1.0.0-alpha', '1.0.0-1', 1],
    ['1.0.0+build.1', '1.0.0+build.2', 0],
  ])('%s vs %s → %d', (a, b, expected) => {
    expect(Math.sign(compareSemver(a, b) ?? Number.NaN)).toBe(expected)
  })

  it('returns null for anything that is not SemVer', () => {
    expect(compareSemver('1.0', '1.0.0')).toBeNull()
    expect(compareSemver('1.0.0', 'v1.0.0')).toBeNull()
    expect(parseSemver('1.0.0-01')).toBeNull()
  })
})

describe('compareHostToApp (design-spec 5.8)', () => {
  it.each([
    [{ version: '0.1.0', build: A }, { version: '0.1.0', build: A }, 'same'],
    [{ version: '0.2.0', build: A }, { version: '0.1.0', build: A }, 'host-newer'],
    [{ version: '0.1.0', build: B }, { version: '0.1.0', build: A }, 'host-newer'],
    [{ version: '0.1.0', build: A }, { version: '0.2.0', build: B }, 'host-older'],
    // 不知道自己的构建哈希时只比版本号：不提示「重启小窗以更新」。
    [{ version: '0.1.0', build: '' }, { version: '0.1.0', build: A }, 'same'],
    [{ version: '0.1.0', build: '' }, { version: '0.2.0', build: A }, 'host-older'],
    // 版本号没法比较：字面相同才看构建哈希。
    [{ version: 'dev', build: B }, { version: 'dev', build: A }, 'host-newer'],
    [{ version: 'dev', build: B }, { version: '0.1.0', build: A }, 'same'],
  ] as const)('%o vs %o → %s', (host, app, expected) => {
    expect(compareHostToApp(host, app)).toBe(expected)
  })
})
