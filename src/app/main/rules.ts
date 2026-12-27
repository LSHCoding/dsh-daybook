// 内置 Agent 的协作规则文件夹（V0.1.9 design-spec 2.3）。默认是 <daybook>/rules/，第一次用到时放初始版本
// （随插件分发的 lib/app/rules/，源文件在 src/app/rules/）；用户也可以换成自己的文件夹。
//
// - 不监听、不缓存：每次现读，用别的编辑器改了下一句话就生效。
// - 只认文件夹里的真实文件：符号链接（文件和目录）和隐藏项一律跳过，读写的路径都从扫描结果里取，出不了这个文件夹。
//   用户选的文件夹本身是链接时照常跟过去（那是用户自己指的地方）。
// - AGENTS.md 在前、其余按路径排；总量到 RULES_MAX_BYTES 为止，放不下的标 skipped。
// - 坑：用户可能选了一个很大的目录（主目录、代码仓库）。扫描是同步的、跑在主进程里，所以限了层数和条目数。
// - 默认文件夹里的初始版本只在文件夹不存在时放一次，插件升级不覆盖；全量清除删掉整个默认文件夹，下次用到时重新放。
// - 只认 UTF-8：按 utf8 硬读别的编码（GBK）会把认不出的字节换成 U+FFFD，改一处再写回去，别处的字就全坏了。
//   这样的文件不带进提示词、不让改，清单里标 skipped；是 AGENTS.md 时整个算读不了。
// 规则文件是用户的内容：日志里只记事件和错误码，不记正文、文件名和路径。
//
// 只用 Node，不 import Electron。

import { randomBytes } from 'node:crypto'
import {
  chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync,
  type Dirent,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { DaybookError } from '../../shared/errors.ts'
import { RULES_MAX_BYTES, type RulesFile, type RulesFileDetail, type RulesInfo } from '../../shared/talk.ts'
import { errnoCode } from './infra/process.ts'
import { errorCode, type CompanionLogger } from './logger.ts'
import { DIR_MODE, FILE_MODE, writeFileAtomic } from './perms.ts'

/** 入口文件：总则和「什么话按哪个文件办」。没有它的文件夹不算一套规则。 */
export const RULES_ENTRY = 'AGENTS.md'

/** 是不是入口文件。写成 agents.md 的也算：macOS、Windows 的文件系统不分大小写，补一份 AGENTS.md 会说它已经在了，警告就一直消不掉。 */
function isEntry(file: string): boolean {
  return file.toLowerCase() === RULES_ENTRY.toLowerCase()
}

const MAX_DEPTH = 6
const MAX_ENTRIES = 2000
/** 设置页查看单个文件的上限：再大的不是规则，整个读进来送给界面会卡住窗口。 */
const MAX_VIEW_BYTES = 1024 * 1024

export interface RulesContents {
  problem: RulesInfo['problem']
  /** 带进系统提示词的文件，按顺序；超出上限的不在里面。 */
  files: Array<{ file: string; text: string }>
}

export interface RulesStoreOptions {
  /** <daybook>/rules。 */
  defaultDir: string
  /** 初始版本所在的目录（lib/app/rules）。 */
  initialDir: string
  /** 用户换过的文件夹（prefs.agent.rulesDir）；null 用默认的。 */
  configuredDir: () => string | null
  /** 这里写过文件之后调用（主进程发 data.changed ['rules']）。 */
  onChange: () => void
  logger: CompanionLogger
}

interface Listing {
  dir: string
  /** 真实路径；problem 为 missing、unreadable 时为 null。 */
  root: string | null
  problem: RulesInfo['problem']
  files: Array<{ file: string; bytes: number; skipped: boolean }>
}

/** 相对路径都用 / 分隔。 */
function pathOf(root: string, file: string): string {
  return join(root, ...file.split('/'))
}

function order(a: string, b: string): number {
  if (a === b) return 0
  if (isEntry(a) !== isEntry(b)) return isEntry(a) ? -1 : 1
  return a < b ? -1 : 1
}

/** 读一份规则；不是合法的 UTF-8 就抛错。BOM 留着（ignoreBOM 是「不去掉」的意思），改完写回去还在。 */
function readText(path: string): string {
  const bytes = readFileSync(path)
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    throw new DaybookError('daybook/rules/not-utf8')
  }
}

/** 文件夹里的 .md（相对路径，已排序）。顶层读不了时抛错；某个子目录读不了时跳过它。 */
function listMarkdown(root: string): string[] {
  const found: string[] = []
  let seen = 0
  const walk = (dir: string, prefix: string, depth: number): void => {
    let entries: Dirent[]
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch (error) {
      if (depth === 0) throw error
      return
    }
    // 先看文件再进子目录：条目数到顶时，靠前的总则和同级规则还在。
    entries.sort((a, b) => Number(a.isDirectory()) - Number(b.isDirectory()) || (a.name < b.name ? -1 : 1))
    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.isSymbolicLink()) continue
      if (++seen > MAX_ENTRIES) return
      if (entry.isDirectory()) {
        if (depth < MAX_DEPTH) walk(join(dir, entry.name), `${prefix}${entry.name}/`, depth + 1)
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
        found.push(`${prefix}${entry.name}`)
      }
    }
  }
  walk(root, '', 0)
  return found.sort(order)
}

export class RulesStore {
  readonly #options: RulesStoreOptions

  constructor(options: RulesStoreOptions) {
    this.#options = options
  }

  /** 现在用的文件夹（不保证存在）。 */
  dir(): string {
    return this.#options.configuredDir() ?? this.#options.defaultDir
  }

  /** 设置页的那一节。 */
  info(): RulesInfo {
    const { dir, root, problem, files } = this.#list()
    return {
      dir,
      isDefault: this.#options.configuredDir() === null,
      problem,
      files: root === null ? [] : files.map((item): RulesFile => {
        const initial = this.#initialText(item.file)
        const changed = initial !== null && this.#differs(pathOf(root, item.file), item.bytes, initial)
        return { ...item, initial: initial !== null, changed }
      }),
    }
  }

  /** 拼系统提示词用：每句话调一次。 */
  readAll(): RulesContents {
    const { root, problem, files } = this.#list()
    if (root === null) return { problem, files: [] }
    const contents: RulesContents = { problem, files: [] }
    for (const { file, skipped } of files) {
      if (skipped) continue
      try {
        contents.files.push({ file, text: readText(pathOf(root, file)) })
      } catch (error) {
        this.#options.logger.warn('rules.read-failed', { error: errorCode(error) })
        if (isEntry(file)) contents.problem = 'unreadable'
      }
    }
    return contents
  }

  /** 一个文件的全文和它的初始版本。file 要是清单里的那个写法。 */
  read(file: string): RulesFileDetail {
    const { root, files } = this.#list()
    if (root === null) throw new DaybookError('daybook/rules/unavailable')
    const found = files.find(item => item.file === file)
    if (found === undefined) throw new DaybookError('daybook/not-found', 'file')
    if (found.bytes > MAX_VIEW_BYTES) throw new DaybookError('daybook/rules/unavailable', 'too large')
    return { file, text: this.#guard(() => readText(pathOf(root, file))), initial: this.#initialText(file) }
  }

  /** 把一个文件从 expected 改成 next：现在的内容和 expected 不一样（含文件没了）就不写（红线 1）。 */
  replace(file: string, expected: string, next: string): void {
    const { root, files } = this.#list()
    if (root === null) throw new DaybookError('daybook/rules/unavailable')
    if (!files.some(item => item.file === file)) throw new DaybookError('daybook/rules/changed')
    const path = pathOf(root, file)
    this.#guard(() => {
      if (readText(path) !== expected) throw new DaybookError('daybook/rules/changed')
      this.#write(path, next)
    })
    this.#options.onChange()
  }

  /**
   * 把初始版本写进现在的文件夹：names 里的覆盖，其余缺了的补上，已经有的不动。
   * 用户自己换的文件夹不存在时不替他新建。
   */
  reset(names: readonly string[]): RulesInfo {
    const initial = this.#initialFiles()
    if (names.some(name => !initial.includes(name))) throw new DaybookError('daybook/invalid-params', 'files')
    const { root } = this.#list()
    if (root === null) throw new DaybookError('daybook/rules/unavailable')
    this.#guard(() => {
      // 先把每个目标都核对过再动手：中途发现有链接不会只写一半。
      const writes = initial.filter((file) => {
        const exists = this.#checkTarget(root, file)
        if (exists !== 'link') return names.includes(file) || exists === 'missing'
        if (names.includes(file)) throw new DaybookError('daybook/rules/unavailable', 'link')
        return false
      })
      for (const file of writes) {
        const path = pathOf(root, file)
        mkdirSync(dirname(path), { recursive: true, mode: DIR_MODE })
        this.#write(path, readFileSync(pathOf(this.#options.initialDir, file), 'utf8'))
      }
    })
    this.#options.onChange()
    return this.info()
  }

  /** 这个文件夹里有没有入口文件（真实文件），和清单用同一种认法。换文件夹时用它决定要不要问。 */
  hasEntry(dir: string): boolean {
    try {
      return readdirSync(dir, { withFileTypes: true }).some(entry => entry.isFile() && isEntry(entry.name))
    } catch {
      return false
    }
  }

  /** 把缺的初始文件补进 dir，已经有的一个都不动（换文件夹时用户同意放一份之后）。 */
  fill(dir: string): void {
    this.#guard(() => {
      const root = realpathSync(dir)
      for (const file of this.#initialFiles()) {
        if (this.#checkTarget(root, file) !== 'missing') continue
        const path = pathOf(root, file)
        mkdirSync(dirname(path), { recursive: true, mode: DIR_MODE })
        writeFileSync(path, readFileSync(pathOf(this.#options.initialDir, file)), { flag: 'wx', mode: FILE_MODE })
      }
    })
  }

  /** 是不是默认文件夹（按真实路径比）。 */
  isDefaultDir(dir: string): boolean {
    try {
      return realpathSync(dir) === realpathSync(this.#options.defaultDir)
    } catch {
      return dir === this.#options.defaultDir
    }
  }

  /** 要在访达里打开的目录；不是能用的文件夹时抛错（openPath 对文件是「运行」，不能交给它别的东西）。 */
  folder(): string {
    const { root } = this.#list()
    if (root === null) throw new DaybookError('daybook/rules/unavailable')
    return root
  }

  // ───────────────────────────── 内部 ─────────────────────────────

  #list(): Listing {
    if (this.#options.configuredDir() === null) this.#seed()
    const dir = this.dir()
    let root: string
    let names: string[]
    try {
      root = realpathSync(dir)
      if (!statSync(root).isDirectory()) return { dir, root: null, problem: 'missing', files: [] }
      names = listMarkdown(root)
    } catch (error) {
      const code = errnoCode(error)
      return { dir, root: null, problem: code === 'ENOENT' || code === 'ENOTDIR' ? 'missing' : 'unreadable', files: [] }
    }
    let total = 0
    let problem: RulesInfo['problem'] = names.some(isEntry) ? null : 'no-agents-md'
    const files: Listing['files'] = []
    for (const file of names) {
      try {
        const bytes = statSync(pathOf(root, file)).size
        // 放不下的不读：可能很大
        const fits = total + bytes <= RULES_MAX_BYTES
        const readable = !fits || this.#isUtf8(pathOf(root, file))
        if (!readable && isEntry(file)) problem = 'unreadable'
        const skipped = !fits || !readable
        if (!skipped) total += bytes
        files.push({ file, bytes, skipped })
      } catch (error) {
        this.#options.logger.warn('rules.stat-failed', { error: errorCode(error) })
        if (isEntry(file)) problem = 'unreadable'
      }
    }
    return { dir, root, problem, files }
  }

  /** 只挑出编码不对的；没有权限之类的读不了，留给真正读它的地方报告。 */
  #isUtf8(path: string): boolean {
    try {
      readText(path)
    } catch (error) {
      if (!(error instanceof DaybookError)) return true
      this.#options.logger.warn('rules.not-utf8')
      return false
    }
    return true
  }

  /**
   * 默认文件夹不存在时放初始版本。先写到旁边的临时目录再改名：写到一半退出的话，下次还会重放，
   * 不会留下一个只有几个文件、又永远不再补的文件夹。
   */
  #seed(): void {
    const { defaultDir, initialDir, logger } = this.#options
    // 初始版本找不到时什么都不建（开发时没构建全）：建了空文件夹就再也不会放了。
    if (existsSync(defaultDir) || !this.hasEntry(initialDir)) return
    const temp = `${defaultDir}.${randomBytes(6).toString('hex')}.tmp`
    try {
      mkdirSync(temp, { recursive: true, mode: DIR_MODE })
      this.fill(temp)
      renameSync(temp, defaultDir)
      logger.info('rules.seeded')
    } catch (error) {
      rmSync(temp, { recursive: true, force: true })
      logger.warn('rules.seed-failed', { error: errorCode(error) })
    }
  }

  #initialFiles(): string[] {
    try {
      return listMarkdown(this.#options.initialDir)
    } catch (error) {
      this.#options.logger.warn('rules.initial-unreadable', { error: errorCode(error) })
      return []
    }
  }

  #initialText(file: string): string | null {
    if (!this.#initialFiles().includes(file)) return null
    return readFileSync(pathOf(this.#options.initialDir, file), 'utf8')
  }

  #differs(path: string, bytes: number, initial: string): boolean {
    if (bytes !== Buffer.byteLength(initial)) return true
    try {
      return readFileSync(path, 'utf8') !== initial
    } catch {
      return true
    }
  }

  /** 要写的位置：中间的目录不能是链接或文件（否则会写到文件夹外面），目标本身是链接时单独报告。 */
  #checkTarget(root: string, file: string): 'missing' | 'file' | 'link' {
    const segments = file.split('/')
    let path = root
    for (const [index, segment] of segments.entries()) {
      path = join(path, segment)
      let stat
      try {
        stat = lstatSync(path)
      } catch (error) {
        // 分大小写的系统上已经有 agents.md：它就是入口，不再补一份
        if (errnoCode(error) === 'ENOENT') return isEntry(file) && this.hasEntry(root) ? 'file' : 'missing'
        throw error
      }
      const last = index === segments.length - 1
      if (stat.isSymbolicLink() && last) return 'link'
      if (last ? !stat.isFile() : !stat.isDirectory()) throw new DaybookError('daybook/rules/unavailable', 'not a folder')
    }
    return 'file'
  }

  /** 原子写入；已有文件保留原来的权限（用户自己的文件夹，不把 0644 改成 0600）。 */
  #write(path: string, text: string): void {
    const mode = existsSync(path) ? statSync(path).mode & 0o777 : FILE_MODE
    writeFileAtomic(path, text, { mode })
    // 主进程的 umask 是 077，open 时给的权限会被收窄，改名之后再设回去。
    if (process.platform !== 'win32') chmodSync(path, mode)
  }

  /** 系统错误换成业务错误：原始 message 里带路径，不能原样传给界面和日志。 */
  #guard<T>(run: () => T): T {
    try {
      return run()
    } catch (error) {
      if (error instanceof DaybookError) throw error
      throw new DaybookError('daybook/rules/unavailable', errorCode(error))
    }
  }
}
