// 全局快捷键的登记与状态（design-spec 9.2，需求 A-02、A-03、S-01、S-02）。改编自 dsh-promptx 的
// src/app/main/shortcut-manager.ts（同一维护者，MIT），去掉了跨 profile 的锁文件（daybook 每个数据目录一个小程序），
// 并改成同时管三个命令：快速记录（capture）、主窗口（main）和到「今天」输入（compose，V0.1.9）。
//
// - 设置页修改后立即注销旧的、登记新的；新的失败时重新登记旧的并提示（S-02）。清空表示不登记。
// - register() 返回 false（Windows、Linux 上组合被占用）报 daybook/shortcut/taken；两个命令设成同一组物理按键时后登记的那个报 daybook/shortcut/duplicate（不是别的应用占用），
//   三个命令按 capture、main、compose 的顺序登记。
// - macOS 上登记成功后再读系统快捷键（symbolic-hotkeys.ts），相同的带 daybook/shortcut/system-conflict 警告（不影响登记，已知限制：
//   和第三方应用的冲突探测不到）。
// - 按住快捷键时的自动重复：和上一次回调间隔不到 150 ms 的不触发（dsh-promptx CR-08）。
//
// 状态（ShortcutStatus，也是 app.state 里的 shortcuts）的约定：
// - 没有设置：{ accelerator: '', registered: false }，没有 error；
// - 登记成功：{ accelerator, registered: true }，可能带 system-conflict 警告；
// - 新组合失败、退回旧组合：{ accelerator: 旧组合, registered: true, error: { code: 新组合失败的原因, detail: 新组合 } }；
// - 登记失败且没有可退回的：{ accelerator: 设置的写法, registered: false, error }。

import { parseAccelerator } from '../../shared/accelerator.ts'
import type { ErrorInfo } from '../../shared/errors.ts'
import type { Locale } from '../../shared/i18n/index.ts'
import { systemHotkeyName } from '../../shared/i18n/main.ts'
import type { ShortcutStatus } from '../../shared/types.ts'
import { errorCode, type CompanionLogger } from './logger.ts'
import { physicalShortcutKey, systemConflictFromXml } from './symbolic-hotkeys.ts'

export type ShortcutCommand = ShortcutStatus['command']

export const SHORTCUT_COMMANDS: readonly ShortcutCommand[] = ['capture', 'main', 'compose']

/** Electron globalShortcut 的子集。 */
export interface ShortcutBackend {
  register(accelerator: string, callback: () => void): boolean
  unregister(accelerator: string): void
}

/**
 * Windows 的 RegisterHotKey（Linux 上也可能）按住不放时会按键盘自动重复的节奏连续回调；和上一次回调间隔太短的
 * 都算同一次按下，否则按住快捷键时小窗会反复显示、隐藏。
 */
export const TRIGGER_GUARD_MS = 150

export interface ShortcutManagerOptions {
  platform: string
  backend: ShortcutBackend
  /** macOS 上读 `defaults export com.apple.symbolichotkeys -` 的输出；其他平台不传。读不到时返回 null。 */
  readSystemHotkeys?: (() => Promise<string | null>) | undefined
  /** 当前界面语言：系统快捷键的名称用哪种语言。 */
  locale: () => Locale
  onTrigger: (command: ShortcutCommand) => void
  /** 任一命令的状态变了（登记结果、系统快捷键检查、语言）。 */
  onStatus: () => void
  logger: CompanionLogger
  /** 单调时钟（毫秒）。 */
  now?: () => number
}

interface Active {
  /** 设置里的写法（规范写法，状态里原样报出）。 */
  accelerator: string
  /** 交给 Electron 登记的规范写法。 */
  electron: string
  /** 按物理按键规范化的组合。 */
  key: string
}

interface Failure {
  accelerator: string
  error: ErrorInfo
}

interface CommandState {
  /** 最近一次 apply 的值；null 表示还没 apply 过。 */
  requested: string | null
  active: Active | null
  /** 新组合失败、退回了旧组合时，新组合和失败原因。 */
  fallbackFrom: Failure | null
  /** 登记失败且没有可退回的组合时的原因。 */
  failure: Failure | null
  conflictId: number | null
  /** 上一次快捷键回调的时间（被当成自动重复吞掉的也算）。 */
  lastCallback: number
}

type Attempt = { ok: true; active: Active } | { ok: false; error: ErrorInfo }

function emptyState(): CommandState {
  return { requested: null, active: null, fallbackFrom: null, failure: null, conflictId: null, lastCallback: Number.NEGATIVE_INFINITY }
}

export class ShortcutManager {
  readonly #platform: string
  readonly #backend: ShortcutBackend
  readonly #readSystemHotkeys: (() => Promise<string | null>) | undefined
  readonly #locale: () => Locale
  readonly #onTrigger: (command: ShortcutCommand) => void
  readonly #onStatus: () => void
  readonly #logger: CompanionLogger
  readonly #now: () => number
  readonly #states: Record<ShortcutCommand, CommandState> = { capture: emptyState(), main: emptyState(), compose: emptyState() }
  /** 每次 apply 加一；异步的系统快捷键检查回来时代号变了就丢弃结果。 */
  #generation = 0
  #pending: Promise<void> = Promise.resolve()
  #disposed = false

  constructor(options: ShortcutManagerOptions) {
    this.#platform = options.platform
    this.#backend = options.backend
    this.#readSystemHotkeys = options.readSystemHotkeys
    this.#locale = options.locale
    this.#onTrigger = options.onTrigger
    this.#onStatus = options.onStatus
    this.#logger = options.logger
    this.#now = options.now ?? (() => performance.now())
  }

  status(command: ShortcutCommand): ShortcutStatus {
    const state = this.#states[command]
    if (state.requested === null || state.requested === '') return { command, accelerator: '', registered: false }
    const { active } = state
    if (active === null) {
      const failure = state.failure
      return failure === null
        ? { command, accelerator: state.requested, registered: false }
        : { command, accelerator: failure.accelerator, registered: false, error: failure.error }
    }
    if (state.fallbackFrom !== null) {
      return {
        command,
        accelerator: active.accelerator,
        registered: true,
        error: { code: state.fallbackFrom.error.code, detail: state.fallbackFrom.accelerator },
      }
    }
    if (state.conflictId !== null) {
      return {
        command,
        accelerator: active.accelerator,
        registered: true,
        warning: { code: 'daybook/shortcut/system-conflict', detail: systemHotkeyName(this.#locale(), state.conflictId) },
      }
    }
    return { command, accelerator: active.accelerator, registered: true }
  }

  statuses(): ShortcutStatus[] {
    return SHORTCUT_COMMANDS.map(command => this.status(command))
  }

  /** 正在生效的组合（菜单栏菜单项旁显示用）；没有时为 null。 */
  activeAccelerator(command: ShortcutCommand): string | null {
    return this.#states[command].active?.electron ?? null
  }

  /**
   * 最近一次 apply 里新组合没登记上、退回了旧组合的命令，和正在生效的旧组合（设置里的写法）。
   * 主程序把它写回偏好：偏好里若留着登记不上的新组合，重启时没有旧组合可退，原来能用的快捷键就丢了（9.2「新的失败时恢复旧的」）。
   */
  fallbacks(): Array<{ command: ShortcutCommand; accelerator: string }> {
    const result: Array<{ command: ShortcutCommand; accelerator: string }> = []
    for (const command of SHORTCUT_COMMANDS) {
      const { active, fallbackFrom } = this.#states[command]
      if (active !== null && fallbackFrom !== null) result.push({ command, accelerator: active.accelerator })
    }
    return result
  }

  /**
   * 按设置登记（空串表示不登记）。值没变、上次也已经按它生效时什么都不做；上次失败或退回了旧组合时再试一次
   * （占用它的应用可能已经退出）。先注销全部要换的旧组合再登记新的，这样两个命令互换组合也能成功。
   */
  apply(shortcuts: Record<ShortcutCommand, string>): void {
    if (this.#disposed) return
    const next: Record<ShortcutCommand, string> = {
      capture: shortcuts.capture.trim(), main: shortcuts.main.trim(), compose: shortcuts.compose.trim(),
    }
    const changed = SHORTCUT_COMMANDS.filter((command) => {
      const state = this.#states[command]
      return next[command] !== state.requested || state.failure !== null || state.fallbackFrom !== null
    })
    if (changed.length === 0) return
    this.#generation++
    const previous: Partial<Record<ShortcutCommand, Active>> = {}
    const toRegister: ShortcutCommand[] = []
    for (const command of changed) {
      const state = this.#states[command]
      state.requested = next[command]
      state.failure = null
      state.fallbackFrom = null
      state.conflictId = null
      const prev = state.active
      const nextKey = next[command] === '' ? null : physicalShortcutKey(next[command], this.#platform)
      // 物理按键没变（写法不同）：不必注销再登记，只更新状态里的写法。
      if (prev !== null && nextKey !== null && prev.key === nextKey) {
        state.active = { ...prev, accelerator: next[command] }
        continue
      }
      if (prev !== null) {
        previous[command] = prev
        this.#unregister(prev)
        state.active = null
      }
      if (next[command] === '') this.#logger.info('shortcut.cleared', { command })
      else toRegister.push(command)
    }
    for (const command of toRegister) {
      const attempt = this.#tryRegister(command, next[command])
      if (attempt.ok) {
        this.#states[command].active = attempt.active
        this.#logger.info('shortcut.registered', { command, accelerator: attempt.active.electron })
      } else {
        this.#states[command].failure = { accelerator: next[command], error: attempt.error }
      }
    }
    for (const command of toRegister) {
      const state = this.#states[command]
      const prev = previous[command]
      if (state.failure === null) continue
      if (prev !== undefined) {
        const back = this.#tryRegister(command, prev.accelerator)
        if (back.ok) {
          state.active = back.active
          state.fallbackFrom = state.failure
          state.failure = null
          this.#logger.warn('shortcut.fallback', { command, code: state.fallbackFrom.error.code, accelerator: back.active.electron })
          continue
        }
      }
      this.#logger.warn('shortcut.failed', { command, code: state.failure.error.code })
    }
    this.#emit()
    this.#checkSystem()
  }

  /** 最近一次 apply 的异步检查（系统快捷键）完成后 resolve。 */
  settled(): Promise<void> {
    return this.#pending
  }

  /** 语言变了：系统快捷键的名称要换语言，重新上报一次状态。 */
  refreshLocale(): void {
    if (SHORTCUT_COMMANDS.some(command => this.#states[command].conflictId !== null)) this.#emit()
  }

  /** 退出前注销全部。之后不再登记。 */
  dispose(): void {
    if (this.#disposed) return
    this.#disposed = true
    this.#generation++
    for (const command of SHORTCUT_COMMANDS) {
      const active = this.#states[command].active
      if (active !== null) this.#unregister(active)
      this.#states[command].active = null
    }
  }

  #tryRegister(command: ShortcutCommand, accelerator: string): Attempt {
    const parsed = parseAccelerator(accelerator)
    const key = physicalShortcutKey(accelerator, this.#platform)
    if (!parsed.ok || key === null) {
      return { ok: false, error: { code: 'daybook/shortcut/invalid', detail: parsed.ok ? 'syntax' : parsed.reason } }
    }
    // 另一个命令正用着同一组物理按键：Electron 对同一应用重复登记会返回 false，写法不同时却可能两边都登记上、按一下触发两个命令。
    const other = SHORTCUT_COMMANDS.find(name => name !== command && this.#states[name].active?.key === key)
    if (other !== undefined) return { ok: false, error: { code: 'daybook/shortcut/duplicate' } }
    let registered = false
    try {
      registered = this.#backend.register(parsed.canonical, () => {
        this.#trigger(command)
      })
    } catch (error) {
      this.#logger.warn('shortcut.register-threw', { command, error: errorCode(error) })
      registered = false
    }
    if (!registered) return { ok: false, error: { code: 'daybook/shortcut/taken' } }
    return { ok: true, active: { accelerator, electron: parsed.canonical, key } }
  }

  #unregister(active: Active): void {
    try {
      this.#backend.unregister(active.electron)
    } catch (error) {
      this.#logger.warn('shortcut.unregister-threw', { error: errorCode(error) })
    }
  }

  #checkSystem(): void {
    const read = this.#readSystemHotkeys
    if (read === undefined) return
    const generation = this.#generation
    this.#pending = this.#pending
      .then(async () => {
        if (SHORTCUT_COMMANDS.every(command => this.#states[command].active === null)) return
        const xml = await read().catch(() => null)
        if (generation !== this.#generation || this.#disposed) return
        let changed = false
        for (const command of SHORTCUT_COMMANDS) {
          const active = this.#states[command].active
          if (active === null) continue
          const id = systemConflictFromXml(active.key, xml)
          if (id === this.#states[command].conflictId) continue
          this.#states[command].conflictId = id
          changed = true
          if (id !== null) this.#logger.warn('shortcut.system-conflict', { command, id })
        }
        if (changed) this.#emit()
      })
      .catch((error: unknown) => {
        this.#logger.warn('shortcut.system-check-failed', { error: errorCode(error) })
      })
  }

  #trigger(command: ShortcutCommand): void {
    const state = this.#states[command]
    const now = this.#now()
    const previous = state.lastCallback
    // 每次回调都记下时间，被吞掉的也算（审查 CR-08）：只记真正触发的那次的话，按住不放时自动重复每 33 ms 左右回调一次，
    // 离上次触发一满 150 ms 就又放过一次；和上一次回调比，一串连续的重复只算一次按下。
    state.lastCallback = now
    if (now - previous < TRIGGER_GUARD_MS) return
    try {
      this.#onTrigger(command)
    } catch (error) {
      this.#logger.warn('shortcut.trigger-failed', { command, error: errorCode(error) })
    }
  }

  #emit(): void {
    try {
      this.#onStatus()
    } catch (error) {
      this.#logger.warn('shortcut.status-listener-failed', { error: errorCode(error) })
    }
  }
}
