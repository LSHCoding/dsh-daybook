// 内置 Agent 的协作规则文件夹（V0.1.9 design-spec 2.3）：初始版本、读法和上限、只认文件夹里的真实文件、写入前核对、恢复初始版本。
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { RulesStore } from '../../../src/app/main/rules.ts'
import { DaybookError, type ErrorCode } from '../../../src/shared/errors.ts'
import { RULES_MAX_BYTES } from '../../../src/shared/talk.ts'
import { MemoryLogger, useTempDir } from './infra/helpers.ts'

const tempDir = useTempDir('rules')
const INITIAL = fileURLToPath(new URL('../../../src/app/rules', import.meta.url))
const INITIAL_FILES = [
  'AGENTS.md', 'PRIORITIES.md', 'references/daybook-conventions.md',
  'workflows/next-action.md', 'workflows/note.md', 'workflows/schedule.md', 'workflows/time-record.md',
]

function setup(initialDir = INITIAL) {
  const root = tempDir()
  const defaultDir = join(root, 'daybook', 'rules')
  mkdirSync(dirname(defaultDir), { recursive: true })
  const configured = { dir: null as string | null }
  const changes = { count: 0 }
  const logger = new MemoryLogger()
  const rules = new RulesStore({
    defaultDir,
    initialDir,
    configuredDir: () => configured.dir,
    onChange: () => {
      changes.count++
    },
    logger,
  })
  /** 用户自己指定的文件夹。 */
  const own = (files: Record<string, string>): string => {
    const dir = join(root, 'own')
    for (const [file, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, file)), { recursive: true })
      writeFileSync(join(dir, file), text)
    }
    mkdirSync(dir, { recursive: true })
    configured.dir = dir
    return dir
  }
  return { root, defaultDir, configured, changes, logger, rules, own }
}

function code(run: () => unknown): ErrorCode | null {
  try {
    run()
    return null
  } catch (error) {
    if (error instanceof DaybookError) return error.code
    throw error
  }
}

const names = (files: Array<{ file: string }>): string[] => files.map(item => item.file)

describe('默认文件夹', () => {
  it('第一次用到时放初始版本（0700、0600），顺序是 AGENTS.md 在前、其余按路径', () => {
    const { rules, defaultDir } = setup()
    expect(existsSync(defaultDir)).toBe(false)
    const info = rules.info()
    expect(info).toMatchObject({ dir: defaultDir, isDefault: true, problem: null })
    expect(names(info.files)).toEqual(INITIAL_FILES)
    expect(info.files.every(item => item.initial && !item.changed && !item.skipped)).toBe(true)
    if (process.platform !== 'win32') {
      expect(statSync(defaultDir).mode & 0o777).toBe(0o700)
      expect(statSync(join(defaultDir, 'workflows')).mode & 0o777).toBe(0o700)
      expect(statSync(join(defaultDir, 'AGENTS.md')).mode & 0o777).toBe(0o600)
    }
  })

  it('已经有了就不覆盖（插件升级不动用户改过的文件），改过的标 changed；删掉的不自动补', () => {
    const { rules, defaultDir } = setup()
    rules.readAll()
    writeFileSync(join(defaultDir, 'AGENTS.md'), '我的规则')
    rmSync(join(defaultDir, 'PRIORITIES.md'))
    writeFileSync(join(defaultDir, 'mine.md'), '自己加的')
    const info = rules.info()
    expect(info.files.find(item => item.file === 'AGENTS.md')).toMatchObject({ initial: true, changed: true })
    expect(info.files.find(item => item.file === 'mine.md')).toMatchObject({ initial: false, changed: false })
    expect(names(info.files)).not.toContain('PRIORITIES.md')
    expect(rules.readAll().files[0]).toEqual({ file: 'AGENTS.md', text: '我的规则' })
  })

  it('初始版本找不到时什么都不建（下次装全了还能放）', () => {
    const { rules, defaultDir } = setup(join(tempDir(), 'nope'))
    expect(rules.info()).toMatchObject({ problem: 'missing', files: [] })
    expect(existsSync(defaultDir)).toBe(false)
  })
})

describe('读', () => {
  it.skipIf(process.platform === 'win32')('只收 .md，跳过隐藏项和符号链接（指到文件夹里面的也不算）', () => {
    const { rules, own, root } = setup()
    const secret = join(root, 'secret.md')
    writeFileSync(secret, '外面的内容')
    mkdirSync(join(root, 'outside'))
    writeFileSync(join(root, 'outside', 'o.md'), '外面的内容')
    const dir = own({ 'AGENTS.md': 'a', 'b.MD': 'b', 'c.txt': 'c', '.hidden.md': 'h', '.git/x.md': 'x', 'sub/d.md': 'd' })
    symlinkSync(secret, join(dir, 'link.md'))
    symlinkSync(join(root, 'outside'), join(dir, 'linked-dir'))
    symlinkSync(join(dir, 'AGENTS.md'), join(dir, 'CLAUDE.md'))
    expect(names(rules.readAll().files)).toEqual(['AGENTS.md', 'b.MD', 'sub/d.md'])
    expect(code(() => rules.read('link.md'))).toBe('daybook/not-found')
    expect(code(() => rules.read('../secret.md'))).toBe('daybook/not-found')
    expect(code(() => rules.read('linked-dir/o.md'))).toBe('daybook/not-found')
    expect(rules.read('sub/d.md')).toEqual({ file: 'sub/d.md', text: 'd', initial: null })
  })

  it('总量超过上限的按顺序不带，清单里标出来', () => {
    const { rules, own } = setup()
    own({ 'AGENTS.md': 'a'.repeat(1000), 'b.md': 'b'.repeat(RULES_MAX_BYTES), 'c.md': 'c' })
    expect(names(rules.readAll().files)).toEqual(['AGENTS.md', 'c.md'])
    expect(rules.info().files.map(item => [item.file, item.skipped])).toEqual([['AGENTS.md', false], ['b.md', true], ['c.md', false]])
  })

  it('没有 AGENTS.md、文件夹不在：如实报告；用户的文件夹不替他新建', () => {
    const { rules, own, configured, root } = setup()
    own({ 'b.md': 'b' })
    expect(rules.info()).toMatchObject({ isDefault: false, problem: 'no-agents-md' })
    configured.dir = join(root, 'gone')
    expect(rules.info()).toMatchObject({ problem: 'missing', files: [] })
    expect(rules.readAll()).toEqual({ problem: 'missing', files: [] })
    expect(code(() => rules.read('AGENTS.md'))).toBe('daybook/rules/unavailable')
    expect(code(() => rules.reset([]))).toBe('daybook/rules/unavailable')
    expect(code(() => rules.folder())).toBe('daybook/rules/unavailable')
    expect(existsSync(configured.dir)).toBe(false)
  })
})

describe('入口文件写成 agents.md', () => {
  it('两处用同一种认法：算有入口，排在最前，清单里没有警告；「补上」和换文件夹都不再放一份', () => {
    const { rules, own } = setup()
    const dir = own({ 'A.md': 'a', 'agents.md': '# 我的总则\n' })
    expect(rules.hasEntry(dir)).toBe(true)
    expect(rules.info().problem).toBeNull()
    expect(names(rules.readAll().files)).toEqual(['agents.md', 'A.md'])
    rules.reset([])
    rules.fill(dir)
    expect(rules.info().problem).toBeNull()
    const files = names(rules.info().files)
    expect(files.filter(file => file.toLowerCase() === 'agents.md')).toEqual(['agents.md'])
    expect(files).toContain('PRIORITIES.md')
    expect(readFileSync(join(dir, 'agents.md'), 'utf8')).toBe('# 我的总则\n')
  })
})

describe('不是 UTF-8 的文件', () => {
  // 「规则」两个字的 GBK
  const GBK = Buffer.concat([Buffer.from('# '), Buffer.from([0xb9, 0xe6, 0xd4, 0xf2]), Buffer.from('\nkeep\n')])

  it('不带进提示词、不让看也不让改，字节原样留着；清单里标没带上', () => {
    const { rules, own, changes } = setup()
    const dir = own({ 'AGENTS.md': 'a', 'c.md': 'c' })
    writeFileSync(join(dir, 'b.md'), GBK)
    expect(rules.readAll()).toEqual({ problem: null, files: [{ file: 'AGENTS.md', text: 'a' }, { file: 'c.md', text: 'c' }] })
    expect(rules.info()).toMatchObject({ problem: null, files: [{ skipped: false }, { file: 'b.md', skipped: true }, { skipped: false }] })
    expect(code(() => rules.read('b.md'))).toBe('daybook/rules/not-utf8')
    expect(code(() => {
      rules.replace('b.md', GBK.toString('utf8'), 'x')
    })).toBe('daybook/rules/not-utf8')
    expect(readFileSync(join(dir, 'b.md')).equals(GBK)).toBe(true)
    expect(changes.count).toBe(0)
  })

  it('是 AGENTS.md 时算读不了', () => {
    const { rules, own } = setup()
    const dir = own({ 'b.md': 'b' })
    writeFileSync(join(dir, 'AGENTS.md'), GBK)
    expect(rules.info().problem).toBe('unreadable')
    expect(rules.readAll()).toEqual({ problem: 'unreadable', files: [{ file: 'b.md', text: 'b' }] })
  })

  it('带 BOM 的 UTF-8 照常用，改完 BOM 还在', () => {
    const { rules, own } = setup()
    const dir = own({ 'AGENTS.md': '\uFEFF旧' })
    const { text } = rules.read('AGENTS.md')
    rules.replace('AGENTS.md', text, text.replace('旧', '新'))
    expect(readFileSync(join(dir, 'AGENTS.md'), 'utf8')).toBe('\uFEFF新')
  })
})

describe('改', () => {
  it('内容和读到的一样才写，保留原来的权限，写完通知一次', () => {
    const { rules, own, changes } = setup()
    const dir = own({ 'AGENTS.md': '旧' })
    chmodSync(join(dir, 'AGENTS.md'), 0o644)
    rules.replace('AGENTS.md', '旧', '新')
    expect(readFileSync(join(dir, 'AGENTS.md'), 'utf8')).toBe('新')
    if (process.platform !== 'win32') expect(statSync(join(dir, 'AGENTS.md')).mode & 0o777).toBe(0o644)
    expect(changes.count).toBe(1)
    expect(code(() => {
      rules.replace('AGENTS.md', '旧', '更新')
    })).toBe('daybook/rules/changed')
    expect(code(() => {
      rules.replace('nope.md', '', 'x')
    })).toBe('daybook/rules/changed')
    expect(readFileSync(join(dir, 'AGENTS.md'), 'utf8')).toBe('新')
    expect(existsSync(join(dir, 'nope.md'))).toBe(false)
    expect(changes.count).toBe(1)
  })

  it('恢复初始版本：选中的覆盖，缺的补上，其余不动', () => {
    const { rules, defaultDir } = setup()
    rules.readAll()
    writeFileSync(join(defaultDir, 'AGENTS.md'), '改过 1')
    writeFileSync(join(defaultDir, 'PRIORITIES.md'), '改过 2')
    rmSync(join(defaultDir, 'workflows'), { recursive: true })
    const info = rules.reset(['AGENTS.md'])
    expect(names(info.files)).toEqual(INITIAL_FILES)
    expect(info.files.filter(item => item.changed).map(item => item.file)).toEqual(['PRIORITIES.md'])
    expect(readFileSync(join(defaultDir, 'PRIORITIES.md'), 'utf8')).toBe('改过 2')
    expect(code(() => rules.reset(['../x.md']))).toBe('daybook/invalid-params')
  })

  it.skipIf(process.platform === 'win32')('不经链接写到文件夹外面：中间目录或目标是链接时一个都不写', () => {
    const { rules, own, root } = setup()
    const dir = own({ 'AGENTS.md': '我的' })
    mkdirSync(join(root, 'outside'))
    symlinkSync(join(root, 'outside'), join(dir, 'workflows'))
    expect(code(() => rules.reset(['AGENTS.md']))).toBe('daybook/rules/unavailable')
    expect(readFileSync(join(dir, 'AGENTS.md'), 'utf8')).toBe('我的')
    expect(existsSync(join(root, 'outside', 'note.md'))).toBe(false)
    expect(existsSync(join(dir, 'PRIORITIES.md'))).toBe(false)
  })

  it('换文件夹时放一份：只补缺的，已有的不改', () => {
    const { rules, own } = setup()
    const dir = own({ 'PRIORITIES.md': '我的顺序' })
    expect(rules.hasEntry(dir)).toBe(false)
    rules.fill(dir)
    expect(rules.hasEntry(dir)).toBe(true)
    expect(readFileSync(join(dir, 'PRIORITIES.md'), 'utf8')).toBe('我的顺序')
    expect(names(rules.info().files)).toEqual(INITIAL_FILES)
  })

  it('日志里没有规则正文、文件名和路径', () => {
    const { rules, own, logger, root } = setup()
    const dir = own({ 'AGENTS.md': 'SENTINEL-rules' })
    cpSync(join(dir, 'AGENTS.md'), join(dir, 'SENTINEL-name.md'))
    rules.readAll()
    code(() => {
      rules.replace('SENTINEL-name.md', 'x', 'y')
    })
    const logged = JSON.stringify(logger)
    expect(logged).not.toContain('SENTINEL')
    expect(logged).not.toContain(root)
  })
})
