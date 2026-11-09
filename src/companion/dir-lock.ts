// 跨进程的目录锁：启动锁 `run/launch.lock/`（design-spec 5.5，防止多个 Host 同时启动小程序）和安装锁
// `app/.install.lock/`（多个 Host 同时装同一份安装副本时排队）。
//
// 做法沿用 runtime.ts 的下载锁（改编自 dsh-promptx，含它的审查修复）：
// - mkdir 是原子的：已存在时报 EEXIST，这一步就是「抢锁」。抢到后写入持有者 pid，并按 refreshMs 刷新锁目录的修改时间；
// - 只有持有者已不在（ESRCH）、或锁超过 staleMs 没刷新（防 pid 被复用），才接管；
// - 接管照 dsh-atomic-write 的 withFileLock：读到同一把锁的接管者先抢一个以它命名的认领文件（wx 创建），拿到认领后再核对一次
//   锁还是那一把（inode 和 pid 都没变）、仍然失效，才删。这样两个接管者不会把对方刚建好的新锁当成旧锁删掉；
// - 释放、刷新前都核对锁还是自己的（inode + pid 文件）：只比 inode 不够，ext4 等文件系统会很快复用刚释放的 inode。
// 不直接用 dsh-atomic-write 的 withFileLock：它只按 pid 判断持有者是否还在，pid 被复用时锁会一直留着，小程序就再也起不来。

import { createHash } from 'node:crypto'
import { readFileSync, rmSync, statSync } from 'node:fs'
import { lstat, mkdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { dirname, join, basename } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { silentLogger, type HostLogger } from '../background.ts'
import { errnoCode, errorDetail, parsePid, pidAlive } from './process-utils.ts'

/** 认领文件放了这么久还在，说明认领者中途退出了，可以清掉。 */
const CLAIM_STALE_MS = 60_000

export interface DirLockOptions {
  /** 锁目录的路径。父目录必须已经存在。 */
  dir: string
  /** 超过这么久没刷新就可以接管。 */
  staleMs: number
  /** 持有期间刷新修改时间的间隔。 */
  refreshMs: number
  /** 等锁时的轮询间隔。 */
  pollMs: number
  /** 日志里的名字（只是固定的标签）。 */
  label: string
  logger?: HostLogger
  /** 测试时模拟另一个进程。 */
  pid?: number
  /** 墙上时钟（和锁目录的修改时间比较），测试时替换。 */
  now?: () => number
}

export interface HeldDirLock {
  /** 锁被别的进程接管（本进程停住太久没刷新）时中止。 */
  readonly lost: AbortSignal
  /** 释放：只删自己的锁。 */
  release(): Promise<void>
  /** 同步释放（插件卸载时清理函数后面可能没有机会再跑异步代码）。 */
  releaseSync(): void
}

interface Holder {
  ino: number
  pid: number | null
  mtimeMs: number
}

export class DirLock {
  readonly #dir: string
  readonly #staleMs: number
  readonly #refreshMs: number
  readonly #pollMs: number
  readonly #label: string
  readonly #logger: HostLogger
  readonly #pid: number
  readonly #now: () => number
  /** 本对象当前持有的锁；同一对象里再来的抢锁按被占用处理。 */
  #held: { ino: number; timer: NodeJS.Timeout; lost: AbortController } | null = null

  constructor(options: DirLockOptions) {
    this.#dir = options.dir
    this.#staleMs = options.staleMs
    this.#refreshMs = options.refreshMs
    this.#pollMs = options.pollMs
    this.#label = options.label
    this.#logger = options.logger ?? silentLogger
    this.#pid = options.pid ?? process.pid
    this.#now = options.now ?? (() => Date.now())
  }

  get path(): string {
    return this.#dir
  }

  /** 试一次：抢到返回锁；被占用返回 null。锁已失效时先接管再抢。 */
  async tryAcquire(): Promise<HeldDirLock | null> {
    const first = await this.#tryCreate()
    if (first !== null) return first
    const holder = await this.#staleHolder()
    if (holder === null) return null
    await this.#takeOver(holder)
    return await this.#tryCreate()
  }

  /**
   * 等到抢到为止。每轮没抢到时调用 onWait：它返回 true 表示不用再等了（例如别的 Host 已经把小程序启动好、连上了），
   * 这时返回 null。signal 中止时以中止原因拒绝。
   */
  async acquire(signal: AbortSignal, onWait?: () => Promise<boolean>): Promise<HeldDirLock | null> {
    for (;;) {
      signal.throwIfAborted()
      const held = await this.tryAcquire()
      if (held !== null) return held
      if (onWait !== undefined && (await onWait())) return null
      await delay(this.#pollMs, undefined, { signal })
    }
  }

  async #tryCreate(): Promise<HeldDirLock | null> {
    if (this.#held !== null) return null
    try {
      await mkdir(this.#dir, { mode: 0o700 })
    } catch (error) {
      const code = errnoCode(error)
      // Windows 上 mkdir 撞上正在被删除的目录可能报 EPERM：目录确实在就按占用处理。
      if (code === 'EEXIST' || (code === 'EPERM' && (await pathExists(this.#dir)))) return null
      throw error
    }
    try {
      await writeFile(join(this.#dir, 'pid'), `${this.#pid}\n`, { mode: 0o600 })
      const info = await stat(this.#dir)
      // 抢锁和登记之间可能有同一对象里的另一个调用抢先登记了（tryAcquire 并发）：那就说明目录是别人的，不会走到这里——
      // mkdir 只有一个能成功。
      const lost = new AbortController()
      const timer = setInterval(() => {
        // Host 进程里未处理的 Promise 拒绝会让整个 dsh 退出：刷新失败只记日志，下一次再试。
        this.#refresh().catch((error: unknown) => {
          this.#logger.warn('%s lock refresh failed: %s', this.#label, errorDetail(error))
        })
      }, this.#refreshMs)
      timer.unref()
      const held = { ino: info.ino, timer, lost }
      this.#held = held
      return {
        lost: lost.signal,
        release: () => this.#release(held),
        releaseSync: () => {
          this.#releaseSync(held)
        },
      }
    } catch (error) {
      await rm(this.#dir, { recursive: true, force: true })
      throw error
    }
  }

  /** 刷新：锁目录没了或换成了别人的，说明被接管了，通知持有者停下。 */
  async #refresh(): Promise<void> {
    const held = this.#held
    if (held === null) return
    const owned = await this.#owns(held.ino)
    if (this.#held !== held) return
    if (!owned) {
      this.#logger.warn('%s lock was taken over by another process', this.#label)
      clearInterval(held.timer)
      this.#held = null
      held.lost.abort(new Error(`the ${this.#label} lock was taken over`))
      return
    }
    const now = new Date(this.#now())
    await utimes(this.#dir, now, now)
  }

  async #owns(ino: number): Promise<boolean> {
    try {
      if ((await stat(this.#dir)).ino !== ino) return false
      return parsePid(await readFile(join(this.#dir, 'pid'), 'utf8')) === this.#pid
    } catch {
      return false
    }
  }

  /** 锁已失效时返回它的标识：持有者进程不在了（ESRCH），或超过 staleMs 没刷新。 */
  async #staleHolder(): Promise<Holder | null> {
    let info
    try {
      info = await stat(this.#dir)
    } catch {
      return null // 锁刚被释放：下一轮去抢
    }
    let pid: number | null
    try {
      pid = parsePid(await readFile(join(this.#dir, 'pid'), 'utf8'))
    } catch {
      pid = null // 持有者刚建好目录、还没写 pid：只看修改时间
    }
    const holderGone = pid !== null && pid !== this.#pid && !pidAlive(pid)
    const silent = this.#now() - info.mtimeMs > this.#staleMs
    return holderGone || silent ? { ino: info.ino, pid, mtimeMs: info.mtimeMs } : null
  }

  async #takeOver(holder: Holder): Promise<void> {
    const id = createHash('sha256').update(`${holder.ino}:${holder.pid ?? '-'}:${holder.mtimeMs}`).digest('hex').slice(0, 16)
    const claim = join(dirname(this.#dir), `${basename(this.#dir)}.takeover-${id}`)
    try {
      await writeFile(claim, `${this.#pid}\n`, { flag: 'wx', mode: 0o600 })
    } catch (error) {
      const code = errnoCode(error)
      if (code !== 'EEXIST' && code !== 'EPERM') throw error
      // 别人正在接管：认领文件太旧就清掉（认领者中途退出了），这一轮按被占用处理。
      await clearStaleClaim(claim, this.#now())
      return
    }
    try {
      const again = await this.#staleHolder()
      if (again !== null && again.ino === holder.ino && again.pid === holder.pid) {
        this.#logger.info('%s lock: taking over a stale lock', this.#label)
        await rm(this.#dir, { recursive: true, force: true })
      }
    } finally {
      await rm(claim, { force: true }).catch(() => undefined)
    }
  }

  async #release(held: { ino: number; timer: NodeJS.Timeout }): Promise<void> {
    if (this.#held !== held) return
    this.#held = null
    clearInterval(held.timer)
    // 只删自己的锁：已经被接管（inode 或 pid 对不上）就不能动别人的。
    if (!(await this.#owns(held.ino))) return
    try {
      await rm(this.#dir, { recursive: true, force: true })
    } catch (error) {
      this.#logger.warn('%s lock: cannot release: %s', this.#label, errorDetail(error))
    }
  }

  #releaseSync(held: { ino: number; timer: NodeJS.Timeout }): void {
    if (this.#held !== held) return
    this.#held = null
    clearInterval(held.timer)
    try {
      if (statSync(this.#dir).ino === held.ino && parsePid(readFileSync(join(this.#dir, 'pid'), 'utf8')) === this.#pid) {
        rmSync(this.#dir, { recursive: true, force: true })
      }
    } catch {
      // 已经不在了，或删不掉：下一个进程会按「持有者已不在」接管。
    }
  }
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path)
    return true
  } catch {
    return false
  }
}

async function clearStaleClaim(claim: string, now: number): Promise<void> {
  try {
    if (now - (await stat(claim)).mtimeMs > CLAIM_STALE_MS) await rm(claim, { force: true })
  } catch {
    // 认领文件已经不在了。
  }
}
