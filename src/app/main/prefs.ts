// 小程序偏好 `<dsh>/daybook/prefs.json`（design-spec 5.1、7.6）。改编自 dsh-promptx 的 src/app/main/prefs.ts（同一维护者，MIT）。
//
// - 读：文件不存在、不是 JSON、版本不认识时整份用默认值；单个字段写坏了只把那个字段换成默认值。
// - 写：设置页的修改（update）立即原子写入（临时文件 + rename，0600）；窗口位置、上次页面这类拖动时每秒几十次的修改
//   先合并进内存，500 ms 内没有新的修改再落盘；退出前 flushSync 把没落盘的改动写掉。
// - 快捷键只接受空串（表示不注册）或 shared/accelerator.ts 认可的写法，存规范写法；默认值是 DEFAULT_SHORTCUTS。
// - 选定的发送目标 profile（Prefs.preferredProfile，第 6 节「发送目标」）只经 HostHub 改（用户在界面上切换、第一次有 Host 连上），
//   设置页的 prefs.update 不接受它：切换要核对目标在线、同步 hub 记住的那条连接，绕过 hub 直接改会让两边对不上。
// - 规则文件夹（Prefs.agent.rulesDir，V0.1.9）同理，只经 setRulesDir 改：路径只能来自系统的选文件夹窗口（rules.pick），
//   渲染进程能随手写路径的话，就能让主进程读任意文件夹里的 .md。prefs.update 只收 agent.visibility，带来的 rulesDir 忽略。
// - 选的模型（Prefs.models，V0.1.9）按 dsh profile 分开存，只经 setModelPick 改（models.pick）：它决定用户的内容发给哪一家，
//   要记在当前发送目标的 profile 下，不和别的设置混在一次修改里。

import { readFileSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { DEFAULT_SHORTCUTS, parseAccelerator, physicalShortcutKey } from '../../shared/accelerator.ts'
import type { ErrorCode, ErrorInfo } from '../../shared/errors.ts'
import { isIdOf, type IdKind } from '../../shared/ids.ts'
import { SEARCH_QUERY_MAX_LENGTH } from '../../shared/limits.ts'
import { MODEL_NAME_MAX, NO_PICK } from '../../shared/model-pick.ts'
import type {
  AgentPrefs, LocalePreference, McpPrefs, ModelPick, ModelPrefs, ModelUse, Prefs, ThemePreference, UiPage, WeekStart,
} from '../../shared/types.ts'
import { checks, v, validate, type Check } from '../../shared/validate.ts'
import type { PreferredProfileStore } from './host-hub.ts'
import { errorCode, parseFailureFields, type CompanionLogger } from './logger.ts'
import { writeFileAtomic } from './perms.ts'

export const PREFS_WRITE_DELAY_MS = 500

/** 偏好里的窗口坐标和大小的合理范围：超出的值多半是写坏了。 */
const COORDINATE_LIMIT = 100_000
const PROFILE_MAX = 128
const PATH_MAX_LENGTH = 4096
/** 最多记多少个 profile 的模型选择，超出时丢掉最早记下的。 */
const MODEL_PROFILES_MAX = 50

type Fields = Record<string, unknown>

function isObject(value: unknown): value is Fields {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

export function defaultPrefs(): Prefs {
  return {
    version: 1,
    shortcuts: { ...DEFAULT_SHORTCUTS },
    autostart: false,
    autostartAsked: false,
    hideCaptureAfterSave: true,
    promptEntryAfterSession: true,
    weekStart: 1,
    locale: 'dsh',
    theme: 'dsh',
    lastDshAppearance: null,
    aiNoticeAcknowledged: false,
    agentNoticeAcknowledged: false,
    mainWindow: null,
    captureWindow: null,
    lastPage: null,
    preferredProfile: null,
    mcp: defaultMcpPrefs(),
    agent: defaultAgentPrefs(),
    models: {},
  }
}

export function defaultAgentPrefs(): AgentPrefs {
  return { rulesDir: null, visibility: 'full' }
}

export function defaultMcpPrefs(): McpPrefs {
  return { enabled: false, port: 39217, visibility: 'basic', writeMode: 'confirm' }
}

// ───────────────────────────── 字段校验 ─────────────────────────────
// 每个解析函数返回合法的值，不合法时返回 undefined，由调用方决定用默认值（读文件）还是拒绝（设置页的修改）。

/** 快捷键：空串表示不注册；否则必须是合法写法，存规范写法。 */
export function parseShortcut(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  if (value.trim() === '') return ''
  const parsed = parseAccelerator(value)
  return parsed.ok ? parsed.canonical : undefined
}

function parseBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined
}

function parseWeekStart(value: unknown): WeekStart | undefined {
  return value === 0 || value === 1 ? value : undefined
}

function parseLocalePreference(value: unknown): LocalePreference | undefined {
  return value === 'dsh' || value === 'system' || value === 'zh' || value === 'en' ? value : undefined
}

function parseThemePreference(value: unknown): ThemePreference | undefined {
  return value === 'dsh' || value === 'system' || value === 'light' || value === 'dark' ? value : undefined
}

/** 上次同步到的 dsh 外观；null 表示从未同步过。 */
export function parseDshAppearance(value: unknown): Prefs['lastDshAppearance'] | undefined {
  if (value === null) return null
  if (!isObject(value)) return undefined
  const { locale, theme } = value
  if (locale !== 'zh' && locale !== 'en' && locale !== null) return undefined
  if (theme !== 'light' && theme !== 'dark' && theme !== 'system') return undefined
  return { locale, theme }
}

/** 主窗口位置大小：四个有限数，宽高为正；坏值返回 undefined，null 表示没有记住的位置。 */
export function parseWindowBounds(value: unknown): Prefs['mainWindow'] | undefined {
  if (value === null) return null
  if (!isObject(value)) return undefined
  const { x, y, width, height } = value
  if (!finite(x) || !finite(y) || !finite(width) || !finite(height)) return undefined
  if (width < 1 || height < 1 || width > COORDINATE_LIMIT || height > COORDINATE_LIMIT) return undefined
  if (Math.abs(x) > COORDINATE_LIMIT || Math.abs(y) > COORDINATE_LIMIT) return undefined
  return { x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) }
}

/** 快速记录小窗的位置，和用户拖出来的宽、高（可选：旧偏好只有位置，没拖过高度时也不记）。 */
export function parseWindowPosition(value: unknown): Prefs['captureWindow'] | undefined {
  if (value === null) return null
  if (!isObject(value)) return undefined
  const { x, y, width, height } = value
  if (!finite(x) || !finite(y) || Math.abs(x) > COORDINATE_LIMIT || Math.abs(y) > COORDINATE_LIMIT) return undefined
  const size = (n: unknown): n is number => finite(n) && n > 0 && n <= COORDINATE_LIMIT
  if ((width !== undefined && !size(width)) || (height !== undefined && !size(height))) return undefined
  return {
    x: Math.round(x), y: Math.round(y),
    ...(width === undefined ? {} : { width: Math.round(width) }),
    ...(height === undefined ? {} : { height: Math.round(height) }),
  }
}

const idOf = (kind: IdKind): Check => v.test(value => isIdOf(kind, value))

// 主窗口页面的固定形状，多一个键也不行。
const UI_PAGE = v.union('name', {
  week: v.object({ name: v.literal('week'), date: v.optional(checks.localDate), days: v.optional(v.literal(3)) }),
  home: v.object({ name: v.literal('home'), date: v.optional(checks.localDate) }),
  month: v.object({ name: v.literal('month'), date: v.optional(checks.localDate) }),
  focus: v.object({ name: v.literal('focus') }),
  projects: v.object({ name: v.literal('projects') }),
  project: v.object({ name: v.literal('project'), id: idOf('project') }),
  'project-tasks': v.object({ name: v.literal('project-tasks'), view: v.literal('today', 'next7', 'inbox') }),
  task: v.object({ name: v.literal('task'), id: idOf('task') }),
  inbox: v.object({ name: v.literal('inbox') }),
  search: v.object({ name: v.literal('search'), query: v.optional(v.string({ max: SEARCH_QUERY_MAX_LENGTH })) }),
  reviews: v.object({ name: v.literal('reviews'), projectId: v.optional(idOf('project')) }),
  review: v.object({ name: v.literal('review'), id: idOf('review') }),
  plan: v.object({ name: v.literal('plan'), id: v.optional(idOf('plan')) }),
  proposals: v.object({ name: v.literal('proposals'), tab: v.optional(v.literal('pending', 'processed')) }),
  conversation: v.object({ name: v.literal('conversation'), id: idOf('conversation') }),
  settings: v.object({ name: v.literal('settings') }),
})

/** UiPage 校验：只接受固定形状，返回一份副本；不合格时返回 null。 */
export function parseUiPage(value: unknown): UiPage | null {
  return validate(UI_PAGE, value) === null ? (structuredClone(value) as UiPage) : null
}

function parseLastPage(value: unknown): UiPage | null | undefined {
  if (value === null) return null
  return parseUiPage(value) ?? undefined
}

function parseProfile(value: unknown): string | null | undefined {
  if (value === null) return null
  return typeof value === 'string' && value.length <= PROFILE_MAX ? value : undefined
}

/** MCP 端口：1024–65535 的整数（design-spec 8）。 */
export function parseMcpPort(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1024 && value <= 65535 ? value : undefined
}

/** 设置页的修改：四个字段都要合法（多余的键忽略），写坏任何一个都整个拒绝。 */
function parseMcp(value: unknown): McpPrefs | undefined {
  if (!isObject(value)) return undefined
  const { enabled, port, visibility, writeMode } = value
  if (typeof enabled !== 'boolean') return undefined
  const parsedPort = parseMcpPort(port)
  if (parsedPort === undefined) return undefined
  if (visibility !== 'basic' && visibility !== 'full') return undefined
  if (writeMode !== 'confirm' && writeMode !== 'direct') return undefined
  return { enabled, port: parsedPort, visibility, writeMode }
}

/** 读文件时逐个子字段容错：写坏的子字段取默认值，别的保留。 */
function parseMcpLenient(value: unknown): McpPrefs {
  const base = defaultMcpPrefs()
  if (!isObject(value)) return base
  return {
    enabled: parseBoolean(value.enabled) ?? base.enabled,
    port: parseMcpPort(value.port) ?? base.port,
    visibility: value.visibility === 'basic' || value.visibility === 'full' ? value.visibility : base.visibility,
    writeMode: value.writeMode === 'confirm' || value.writeMode === 'direct' ? value.writeMode : base.writeMode,
  }
}

function parseRulesDir(value: unknown): string | null | undefined {
  if (value === null) return null
  return typeof value === 'string' && value.length <= PATH_MAX_LENGTH && isAbsolute(value) ? value : undefined
}

function parseVisibility(value: unknown): AgentPrefs['visibility'] | undefined {
  return value === 'basic' || value === 'full' ? value : undefined
}

function parseAgentLenient(value: unknown): AgentPrefs {
  const base = defaultAgentPrefs()
  if (!isObject(value)) return base
  return {
    rulesDir: parseRulesDir(value.rulesDir) ?? base.rulesDir,
    visibility: parseVisibility(value.visibility) ?? base.visibility,
  }
}

const MODEL_USES: readonly ModelUse[] = ['talk', 'gen']
const MODEL_TEXT = v.string({ min: 1, max: MODEL_NAME_MAX })

/** 选的模型和推理强度（models.pick 的参数、prefs.json 里的一条）。 */
export const MODEL_PICK = v.object({
  model: v.nullable(v.object({ provider: MODEL_TEXT, model: MODEL_TEXT, name: MODEL_TEXT })),
  effort: v.nullable(MODEL_TEXT),
})

function isDefaultPick(pick: ModelPick): boolean {
  return pick.model === null && pick.effort === null
}

/** 坏的那一条当没选过，别的 profile、另一种用途的照旧。 */
function parseModelsLenient(value: unknown): ModelPrefs {
  if (!isObject(value)) return {}
  const profiles: Array<[string, ModelPrefs[string]]> = []
  for (const [profile, raw] of Object.entries(value)) {
    if (profile.length > PROFILE_MAX || !isObject(raw)) continue
    const picks: ModelPrefs[string] = {}
    for (const use of MODEL_USES) {
      if (validate(MODEL_PICK, raw[use]) !== null) continue
      const pick = raw[use] as ModelPick
      if (!isDefaultPick(pick)) picks[use] = structuredClone(pick)
    }
    if (Object.keys(picks).length > 0) profiles.push([profile, picks])
  }
  return Object.fromEntries(profiles.slice(-MODEL_PROFILES_MAX))
}

function parseShortcuts(value: unknown, base: Prefs['shortcuts']): Prefs['shortcuts'] {
  if (!isObject(value)) return { ...base }
  const capture = parseShortcut(value.capture) ?? base.capture
  const main = parseShortcut(value.main) ?? base.main
  let compose = parseShortcut(value.compose)
  if (compose === undefined) {
    // 旧偏好没有这一项（V0.1.9 起）：默认组合已经被用户给另外两个用了就留空，不然升级后一启动就报「快捷键不能相同」。
    const key = physicalShortcutKey(base.compose, process.platform)
    const used = [capture, main].some(other => other !== '' && physicalShortcutKey(other, process.platform) === key)
    compose = used ? '' : base.compose
  }
  return { capture, main, compose }
}

/** 整份偏好的校验。版本不是 1 时按读不出来处理（以后的版本由那时的代码迁移）。坏的字段取默认值。 */
export function parsePrefs(raw: unknown): Prefs {
  const prefs = defaultPrefs()
  if (!isObject(raw) || raw.version !== 1) return prefs
  prefs.shortcuts = parseShortcuts(raw.shortcuts, prefs.shortcuts)
  prefs.autostart = parseBoolean(raw.autostart) ?? prefs.autostart
  prefs.autostartAsked = parseBoolean(raw.autostartAsked) ?? prefs.autostartAsked
  prefs.hideCaptureAfterSave = parseBoolean(raw.hideCaptureAfterSave) ?? prefs.hideCaptureAfterSave
  prefs.promptEntryAfterSession = parseBoolean(raw.promptEntryAfterSession) ?? prefs.promptEntryAfterSession
  prefs.weekStart = parseWeekStart(raw.weekStart) ?? prefs.weekStart
  prefs.locale = parseLocalePreference(raw.locale) ?? prefs.locale
  prefs.theme = parseThemePreference(raw.theme) ?? prefs.theme
  prefs.lastDshAppearance = parseDshAppearance(raw.lastDshAppearance) ?? prefs.lastDshAppearance
  prefs.aiNoticeAcknowledged = parseBoolean(raw.aiNoticeAcknowledged) ?? prefs.aiNoticeAcknowledged
  prefs.agentNoticeAcknowledged = parseBoolean(raw.agentNoticeAcknowledged) ?? prefs.agentNoticeAcknowledged
  prefs.mainWindow = parseWindowBounds(raw.mainWindow) ?? prefs.mainWindow
  prefs.captureWindow = parseWindowPosition(raw.captureWindow) ?? prefs.captureWindow
  prefs.lastPage = parseLastPage(raw.lastPage) ?? prefs.lastPage
  prefs.preferredProfile = parseProfile(raw.preferredProfile) ?? prefs.preferredProfile
  prefs.mcp = parseMcpLenient(raw.mcp)
  prefs.agent = parseAgentLenient(raw.agent)
  prefs.models = parseModelsLenient(raw.models)
  return prefs
}

/** 设置页能改的字段：version 不能改；发送目标只经 HostHub 改，选的模型只经 setModelPick 改（见文件头）。 */
export type PrefsPatchKey = Exclude<keyof Prefs, 'version' | 'preferredProfile' | 'models'>

export type PrefsPatchResult =
  | { ok: true; prefs: Prefs; changed: PrefsPatchKey[] }
  | { ok: false; error: ErrorInfo }

const FIELD_PARSERS: { [K in Exclude<PrefsPatchKey, 'shortcuts' | 'agent'>]: (value: unknown) => Prefs[K] | undefined } = {
  autostart: parseBoolean,
  autostartAsked: parseBoolean,
  hideCaptureAfterSave: parseBoolean,
  promptEntryAfterSession: parseBoolean,
  weekStart: parseWeekStart,
  locale: parseLocalePreference,
  theme: parseThemePreference,
  lastDshAppearance: parseDshAppearance,
  aiNoticeAcknowledged: parseBoolean,
  agentNoticeAcknowledged: parseBoolean,
  mainWindow: parseWindowBounds,
  captureWindow: parseWindowPosition,
  lastPage: parseLastPage,
  mcp: parseMcp,
}

function isPatchKey(key: string): key is PrefsPatchKey {
  return key === 'shortcuts' || key === 'agent' || Object.hasOwn(FIELD_PARSERS, key)
}

function invalid(code: ErrorCode, field: string): PrefsPatchResult {
  return { ok: false, error: { code, detail: field } }
}

/**
 * 校验并合并设置页发来的修改（prefs.update）。不认识的字段、写坏的值整次拒绝，错误里只带字段路径；
 * 快捷键写法不合法时错误码是 daybook/shortcut/invalid（S-01 边界：不合法不能保存）。
 */
export function applyPrefsPatch(prefs: Prefs, patch: unknown): PrefsPatchResult {
  if (!isObject(patch)) return invalid('daybook/invalid-params', '(root)')
  const next: Prefs = structuredClone(prefs)
  for (const [key, value] of Object.entries(patch)) {
    if (!isPatchKey(key)) return invalid('daybook/invalid-params', key)
    if (key === 'shortcuts') {
      if (!isObject(value)) return invalid('daybook/invalid-params', key)
      for (const command of ['capture', 'main', 'compose'] as const) {
        if (!(command in value)) continue
        const shortcut = parseShortcut(value[command])
        if (shortcut === undefined) return invalid('daybook/shortcut/invalid', `shortcuts.${command}`)
        next.shortcuts[command] = shortcut
      }
      continue
    }
    if (key === 'agent') {
      // rulesDir 不从这里改（见文件头）
      if (!isObject(value)) return invalid('daybook/invalid-params', key)
      if (!('visibility' in value)) continue
      const visibility = parseVisibility(value.visibility)
      if (visibility === undefined) return invalid('daybook/invalid-params', key)
      next.agent.visibility = visibility
      continue
    }
    const parsed: unknown = FIELD_PARSERS[key](value)
    if (parsed === undefined) return invalid('daybook/invalid-params', key)
    Object.assign(next, { [key]: parsed })
  }
  const changed = (Object.keys(next) as Array<keyof Prefs>)
    .filter((key): key is PrefsPatchKey => isPatchKey(key) && JSON.stringify(next[key]) !== JSON.stringify(prefs[key]))
  return { ok: true, prefs: next, changed }
}

export interface PrefsStoreOptions {
  file: string
  logger: CompanionLogger
  writeDelayMs?: number
}

export interface PrefsUpdate {
  prefs: Prefs
  changed: PrefsPatchKey[]
  /** 立即写盘是否成功；失败时修改在本次运行里仍然生效，界面据此提示「设置没能保存」。 */
  saved: boolean
}

export class PrefsStore {
  readonly #file: string
  readonly #logger: CompanionLogger
  readonly #writeDelayMs: number
  #prefs: Prefs = defaultPrefs()
  #timer: ReturnType<typeof setTimeout> | null = null
  #dirty = false

  constructor(options: PrefsStoreOptions) {
    this.#file = options.file
    this.#logger = options.logger
    this.#writeDelayMs = options.writeDelayMs ?? PREFS_WRITE_DELAY_MS
  }

  /** 同步读入（启动时一次）。读不出来时用默认值，日志里只记原因的类别（解析错误只记偏移量）。 */
  load(): Prefs {
    let text: string
    try {
      text = readFileSync(this.#file, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') this.#logger.warn('prefs.read-failed', { error: errorCode(error) })
      this.#prefs = defaultPrefs()
      return this.get()
    }
    let raw: unknown = null
    try {
      raw = JSON.parse(text)
    } catch (error) {
      this.#logger.warn('prefs.invalid-json', parseFailureFields('prefs', error))
    }
    this.#prefs = parsePrefs(raw)
    return this.get()
  }

  /** 当前偏好的副本：调用方（IPC 回复）拿去改也影响不到存着的那份。 */
  get(): Prefs {
    return structuredClone(this.#prefs)
  }

  /** 设置页的修改：校验通过后立即写盘。 */
  update(patch: unknown): { ok: true; update: PrefsUpdate } | { ok: false; error: ErrorInfo } {
    const result = applyPrefsPatch(this.#prefs, patch)
    if (!result.ok) return result
    this.#prefs = result.prefs
    const saved = result.changed.length > 0 || this.#dirty ? this.#writeNow() : true
    return { ok: true, update: { prefs: this.get(), changed: result.changed, saved } }
  }

  /** 主窗口位置大小（拖动时频繁调用，延后合并写入）。 */
  setMainWindow(bounds: unknown): void {
    const parsed = parseWindowBounds(bounds)
    if (parsed === undefined || JSON.stringify(parsed) === JSON.stringify(this.#prefs.mainWindow)) return
    this.#prefs = { ...this.#prefs, mainWindow: parsed }
    this.#schedule()
  }

  setCaptureWindow(position: unknown): void {
    const parsed = parseWindowPosition(position)
    if (parsed === undefined || JSON.stringify(parsed) === JSON.stringify(this.#prefs.captureWindow)) return
    this.#prefs = { ...this.#prefs, captureWindow: parsed }
    this.#schedule()
  }

  setLastPage(page: unknown): void {
    const parsed = parseLastPage(page)
    if (parsed === undefined || JSON.stringify(parsed) === JSON.stringify(this.#prefs.lastPage)) return
    this.#prefs = { ...this.#prefs, lastPage: parsed }
    this.#schedule()
  }

  /** 跟随 dsh 时记下 Host 推来的外观，dsh 离线时用它（design-spec 12）。 */
  setLastDshAppearance(appearance: unknown): void {
    const parsed = parseDshAppearance(appearance)
    if (parsed === undefined || JSON.stringify(parsed) === JSON.stringify(this.#prefs.lastDshAppearance)) return
    this.#prefs = { ...this.#prefs, lastDshAppearance: parsed }
    this.#schedule()
  }

  preferredProfile(): string | null {
    return this.#prefs.preferredProfile
  }

  /** 记下选定的发送目标 profile，立即写盘（只由 HostHub 经 preferredProfileStore 调用）。 */
  setPreferredProfile(profile: string): void {
    if (profile.length > PROFILE_MAX || profile === this.#prefs.preferredProfile) return
    this.#prefs = { ...this.#prefs, preferredProfile: profile }
    this.#writeNow()
  }

  /** 换规则文件夹（null 是默认的），立即写盘；只由 rules.pick、rules.useDefault 调用。返回是否写成。 */
  setRulesDir(dir: string | null): boolean {
    const parsed = parseRulesDir(dir)
    if (parsed === undefined || parsed === this.#prefs.agent.rulesDir) return true
    this.#prefs = { ...this.#prefs, agent: { ...this.#prefs.agent, rulesDir: parsed } }
    return this.#writeNow()
  }

  /** 在这个 dsh profile 下选的模型和强度；没选过就是跟着默认。 */
  modelPick(profile: string, use: ModelUse): ModelPick {
    return structuredClone(this.#prefs.models[profile]?.[use] ?? NO_PICK)
  }

  /** 记下选的模型，立即写盘；两样都回到默认就删掉这一条。只由 models.pick 调用，参数在那里校验过。返回是否写成。 */
  setModelPick(profile: string, use: ModelUse, pick: ModelPick): boolean {
    if (profile.length > PROFILE_MAX || JSON.stringify(pick) === JSON.stringify(this.modelPick(profile, use))) return true
    const { [profile]: current, ...others } = this.#prefs.models
    const { [use]: _replaced, ...rest } = current ?? {}
    const picks: ModelPrefs[string] = isDefaultPick(pick) ? rest : { ...rest, [use]: structuredClone(pick) }
    // 刚改的排在最后：读文件时超出上限丢的是前面的
    const entries = Object.entries(others).slice(1 - MODEL_PROFILES_MAX)
    if (Object.keys(picks).length > 0) entries.push([profile, picks])
    this.#prefs = { ...this.#prefs, models: Object.fromEntries(entries) }
    return this.#writeNow()
  }

  /** 给 HostHub 用的存取接口。 */
  preferredProfileStore(): PreferredProfileStore {
    return {
      get: () => this.#prefs.preferredProfile,
      set: (profile) => {
        this.setPreferredProfile(profile)
      },
    }
  }

  /** 全量清除时勾了「偏好」：换成默认值（连同选定的发送目标、选的模型）并立即写盘。 */
  reset(): boolean {
    this.#prefs = defaultPrefs()
    return this.#writeNow()
  }

  /** 把没落盘的修改立即写掉（退出前调用）。 */
  flushSync(): void {
    if (this.#timer !== null) {
      clearTimeout(this.#timer)
      this.#timer = null
    }
    if (this.#dirty) this.#writeNow()
  }

  /** 停止计时器但不写盘（测试用）。 */
  dispose(): void {
    if (this.#timer !== null) clearTimeout(this.#timer)
    this.#timer = null
  }

  #schedule(): void {
    this.#dirty = true
    if (this.#timer !== null) clearTimeout(this.#timer)
    this.#timer = setTimeout(() => {
      this.#timer = null
      this.#writeNow()
    }, this.#writeDelayMs)
  }

  #writeNow(): boolean {
    if (this.#timer !== null) {
      clearTimeout(this.#timer)
      this.#timer = null
    }
    this.#dirty = false
    try {
      writeFileAtomic(this.#file, `${JSON.stringify(this.#prefs, null, 2)}\n`)
      return true
    } catch (error) {
      // 立即更新未经过 #schedule，写失败也要保留重试标记；退出时仍会尝试把内存里的设置写回。
      this.#dirty = true
      this.#logger.warn('prefs.write-failed', { error: errorCode(error) })
      return false
    }
  }
}
