import { chmodSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { RunResult } from '../../../src/app/main/infra/process.ts'
import {
  applySecureUmask, DIR_MODE, ensureSecureDir, FILE_MODE, icaclsCommand, restrictWindowsAcl, SECURE_UMASK, writeFileAtomic,
} from '../../../src/app/main/perms.ts'
import { trapProcessErrors, useTempDir } from './infra/helpers.ts'

trapProcessErrors()
const tempDir = useTempDir('perms')
const posixOnly = it.skipIf(process.platform === 'win32')

const BS = String.fromCharCode(92)

describe('applySecureUmask', () => {
  it('把 umask 设成 077 并返回原值', () => {
    const calls: number[] = []
    const previous = applySecureUmask((mask) => {
      calls.push(mask)
      return 0o022
    })
    expect(calls).toEqual([0o077])
    expect(SECURE_UMASK).toBe(0o077)
    expect(previous).toBe(0o022)
  })
})

describe('ensureSecureDir', () => {
  posixOnly('新建的目录是 0700', () => {
    const dir = join(tempDir(), 'a', 'b')
    expect(ensureSecureDir(dir)).toEqual({ created: true, tightened: false })
    expect(statSync(dir).mode & 0o777).toBe(DIR_MODE)
  })

  posixOnly('已存在但宽于 0700 时收紧', () => {
    const dir = join(tempDir(), 'wide')
    mkdirSync(dir)
    chmodSync(dir, 0o755)
    expect(ensureSecureDir(dir)).toEqual({ created: false, tightened: true })
    expect(statSync(dir).mode & 0o777).toBe(0o700)
    expect(ensureSecureDir(dir)).toEqual({ created: false, tightened: false })
  })

  it('同名的不是目录时报 ENOTDIR', () => {
    const file = join(tempDir(), 'file')
    writeFileSync(file, 'x')
    expect(() => ensureSecureDir(file)).toThrow(expect.objectContaining({ code: 'ENOTDIR' }) as Error)
  })
})

describe('writeFileAtomic', () => {
  posixOnly('以 0600 写入，不留临时文件', () => {
    const file = join(tempDir(), 'token')
    writeFileAtomic(file, 'secret')
    expect(readFileSync(file, 'utf8')).toBe('secret')
    expect(statSync(file).mode & 0o777).toBe(FILE_MODE)
    expect(readdirSync(tempDir())).toEqual(['token'])
  })

  it('覆盖已有文件，写 Uint8Array 也可以', () => {
    const file = join(tempDir(), 'data.json')
    writeFileAtomic(file, '{"a":1}')
    writeFileAtomic(file, new TextEncoder().encode('{"a":2}'), { fsync: false })
    expect(readFileSync(file, 'utf8')).toBe('{"a":2}')
    expect(readdirSync(tempDir())).toEqual(['data.json'])
  })

  it('改名失败时删掉临时文件，原文件不变', () => {
    const target = join(tempDir(), 'target')
    mkdirSync(join(target, 'occupied'), { recursive: true })
    expect(() => {
      writeFileAtomic(target, 'x')
    }).toThrow()
    expect(readdirSync(tempDir())).toEqual(['target'])
  })
})

describe('Windows 的 icacls', () => {
  it('用系统目录里的 icacls.exe 和参数数组，去掉继承、只授权当前用户', () => {
    const command = icaclsCommand(`C:${BS}Users${BS}x${BS}.dsh${BS}daybook`, { SystemRoot: `C:${BS}Windows`, USERDOMAIN: 'PC' }, 'x')
    expect(command.file).toBe(`C:${BS}Windows${BS}System32${BS}icacls.exe`)
    expect(command.args).toEqual([`C:${BS}Users${BS}x${BS}.dsh${BS}daybook`, '/inheritance:r', '/grant:r', `PC${BS}x:(OI)(CI)F`])
    expect(icaclsCommand('D:', {}, 'y').args[3]).toBe('y:(OI)(CI)F')
  })

  it('成功、失败都不抛出，失败带原因', async () => {
    const calls: Array<{ file: string; args: readonly string[] }> = []
    const run = (result: RunResult) => (file: string, args: readonly string[]): Promise<RunResult> => {
      calls.push({ file, args })
      return Promise.resolve(result)
    }
    await expect(restrictWindowsAcl('D:', { run: run({ code: 0, stdout: '', error: null }), env: {}, username: 'u' })).resolves.toEqual({ ok: true })
    await expect(restrictWindowsAcl('D:', { run: run({ code: 5, stdout: '', error: 'Access is denied.' }), env: {}, username: 'u' }))
      .resolves.toEqual({ ok: false, detail: 'Access is denied.' })
    await expect(restrictWindowsAcl('D:', { run: run({ code: 1, stdout: '', error: null }), env: {}, username: 'u' }))
      .resolves.toEqual({ ok: false, detail: 'exit 1' })
    expect(calls).toHaveLength(3)
  })
})
