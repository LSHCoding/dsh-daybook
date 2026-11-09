// 教练技能 daybook-coach 的运行时提供方（design-spec 4.1 第 4 点、10.5、D13）。
//
// 用 ctx.skills.registerProvider() 提供，不往 dsh 的技能目录写文件。list() 返回固定的中英双语描述；
// 正文在每次 get() 时按 dsh 当前界面语言读 SKILL.zh.md 或 SKILL.en.md。dsh 的技能注册表不缓存正文
// （dsh-skill README「Loading and staleness」：Definitions are never cached），所以语言变了不需要重新注册——
// 重新注册会让所有会话下一步多一条「技能目录已变化」的消息。
//
// dsh-skill 不是本包的依赖（依赖很重），按用到的字段在本地写最小接口，来源见各接口的注释。

import { readFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Context, Logger } from '@deepseek-ai/cordis'
import { mapLocaleTag, type Locale } from '../shared/i18n/index.ts'
import { COACH_SKILL_NAME } from '../shared/prompts/coach.ts'
import { COACH_STRINGS, tCoach } from './strings.ts'

/** dsh-skill lib/types/index.d.ts 的 SkillInvocationPolicy。 */
interface SkillInvocationPolicy {
  readonly modelInvocable: boolean
  readonly userInvocable: boolean
}

/** dsh-skill lib/types/index.d.ts 的 SkillCandidate（本提供方用到的字段）。 */
export interface SkillCandidateLike {
  readonly name: string
  readonly description: string
  readonly invocation: SkillInvocationPolicy
  readonly source: string
  readonly provider: string
  readonly rank: number
  readonly locator: unknown
}

/** dsh-skill lib/types/index.d.ts 的 SkillDefinition（get() 的返回值）。 */
export interface SkillDefinitionLike {
  readonly name: string
  readonly description: string
  readonly invocation: SkillInvocationPolicy
  readonly source: string
  readonly provider: string
  readonly content: string
}

/** dsh-skill lib/types/index.d.ts 的 SkillLookupOptions。 */
export interface SkillLookupOptionsLike {
  readonly cwd?: string | undefined
  readonly signal?: AbortSignal | undefined
}

/** dsh-skill lib/types/index.d.ts 的 SkillProvider（list 也可以返回 { candidates, complete }，这里总是完整的数组）。 */
export interface SkillProviderLike {
  readonly name: string
  readonly list: (options: SkillLookupOptionsLike) => Promise<readonly SkillCandidateLike[]>
  readonly get: (candidate: SkillCandidateLike, options: SkillLookupOptionsLike) => Promise<SkillDefinitionLike | undefined>
}

/** dsh-skill lib/types/index.d.ts 的 SkillProviderControl。 */
export interface SkillProviderControlLike {
  readonly signal: AbortSignal
  readonly invalidate: () => void
}

/** dsh-skill lib/types/index.d.ts 的 SkillRegistry.registerProvider（服务名 skills）。 */
export interface SkillRegistryLike {
  registerProvider(create: (control: SkillProviderControlLike) => SkillProviderLike): () => void
}

/** dsh-settings lib/types/index.d.ts 的 SettingsForms.describe（只读语言偏好）。 */
export interface SettingsLike {
  describe(options?: { redactSecrets?: boolean }): ReadonlyArray<{ readonly ns: string; readonly value: unknown }>
}

/** 提供方名字，在 dsh 的技能注册表里唯一（runtime 是 dsh 保留的名字）。 */
export const COACH_SKILL_PROVIDER = 'dsh-daybook'
/** dsh-skill 的 BUNDLED_SKILL_RANK：插件随包提供的技能用这个优先级，用户自己同名的技能（rank 更小）优先。 */
const SKILL_RANK = 600
/** dsh-client-locale lib/types/locale-settings.d.ts 的 LOCALE_SETTINGS_NAMESPACE、LOCALE_PREFERENCE_FIELD。 */
const LOCALE_NAMESPACE = 'locale'
const PREFERENCE_FIELD = 'preference'

export type CoachSkillLogger = Pick<Logger, 'warn'>

export interface CoachSkillOptions {
  /** 技能正文所在目录（里面是 SKILL.zh.md、SKILL.en.md）；默认见 resolveSkillDir。 */
  skillDir?: string
  /** dsh 页面最近一次上报的生效语言；没有页面上报过时返回 null。dsh 设置里有语言偏好时以偏好为准。 */
  getLocale: () => Locale | null
  logger?: CoachSkillLogger
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function safely<T>(read: () => T): T | undefined {
  try {
    return read()
  } catch {
    return undefined
  }
}

/** cordis 的 ctx.get 对没有类型声明的服务返回 any；统一转成 unknown，由调用处按用到的方法收窄（同 dsh-promptx）。 */
function optionalService(ctx: Context, name: string): unknown {
  return (ctx.get as (name: string) => unknown)(name)
}

/**
 * 技能正文的目录（做法照 dsh-promptx src/companion/launch.ts 的 resolveAppDir）。
 * 构建后本模块被打包进 lib/index.js，构建脚本把 src/skills 复制到 lib/skills，两者在 lib/ 下并列；
 * 从源码运行（单测、开发脚本）时本文件在 src/coach/，正文就在 src/skills/daybook-coach/。
 * 不写成 new URL('./skills/…', import.meta.url)：打包器会把这种写法当成要处理的静态资源引用。
 */
export function resolveSkillDir(override?: string, moduleUrl: string = import.meta.url): string {
  if (override !== undefined && override.trim() !== '') return resolve(override)
  const here = dirname(fileURLToPath(moduleUrl))
  if (basename(here) === 'coach' && basename(dirname(here)) === 'src') return join(dirname(here), 'skills', COACH_SKILL_NAME)
  return join(here, 'skills', COACH_SKILL_NAME)
}

/** dsh 设置里的语言偏好（locale.preference）；没有设置、认不出、读不到时返回 null。只读这一项，结果不进日志。 */
export function settingsLocale(settings: SettingsLike | undefined): Locale | null {
  if (settings === undefined) return null
  try {
    for (const row of settings.describe({ redactSecrets: true })) {
      if (row.ns !== LOCALE_NAMESPACE || !isRecord(row.value)) continue
      const preference = row.value[PREFERENCE_FIELD]
      return typeof preference === 'string' ? mapLocaleTag(preference) : null
    }
  } catch {
    // 设置服务正在卸载等：当作没有偏好。
  }
  return null
}

/** Host 进程推断的系统语言，只在 dsh 没有偏好、也没有页面上报过时兜底。 */
function systemLocale(): Locale {
  try {
    return mapLocaleTag(Intl.DateTimeFormat().resolvedOptions().locale) ?? 'en'
  } catch {
    return 'en'
  }
}

/** 正文语言：dsh 设置里的语言偏好 → 页面上报的生效语言 → 系统语言。 */
export function resolveCoachLocale(settings: SettingsLike | undefined, reported: Locale | null): Locale {
  return settingsLocale(settings) ?? reported ?? systemLocale()
}

function isNotFound(error: unknown): boolean {
  return isRecord(error) && (error.code === 'ENOENT' || error.code === 'ENOTDIR')
}

/** 技能目录里显示的固定描述：中英文各一句，不随界面语言变化（变了就要重新注册）。 */
export function coachSkillDescription(): string {
  return `${COACH_STRINGS.zh['skill.description']} ${COACH_STRINGS.en['skill.description']}`
}

/** 正文文件名。 */
export function skillFileName(locale: Locale): string {
  return `SKILL.${locale}.md`
}

/** 构造提供方（不注册）。resolveLocale 在每次 get() 时调用。 */
export function createCoachSkillProvider(options: {
  skillDir: string
  resolveLocale: () => Locale
  logger?: CoachSkillLogger
}): SkillProviderLike {
  const candidate: SkillCandidateLike = {
    name: COACH_SKILL_NAME,
    description: coachSkillDescription(),
    invocation: { modelInvocable: true, userInvocable: true },
    source: 'runtime',
    provider: COACH_SKILL_PROVIDER,
    rank: SKILL_RANK,
    locator: null,
  }

  /** 读一种语言的正文；文件不存在时返回 undefined，其他读取错误照常抛出。 */
  const readBody = async (locale: Locale, signal: AbortSignal | undefined): Promise<string | undefined> => {
    try {
      const path = join(options.skillDir, skillFileName(locale))
      return await readFile(path, signal === undefined ? { encoding: 'utf8' } : { encoding: 'utf8', signal })
    } catch (error) {
      if (isNotFound(error)) return undefined
      throw error
    }
  }

  return {
    name: COACH_SKILL_PROVIDER,
    list: () => Promise.resolve([candidate]),
    get: async (_candidate, lookup) => {
      const locale = options.resolveLocale()
      const other: Locale = locale === 'zh' ? 'en' : 'zh'
      let content = await readBody(locale, lookup.signal)
      if (content === undefined) {
        // 安装不完整：先退到另一种语言的正文（两份内容一致），日志只记文件名。
        options.logger?.warn('daybook-coach skill file missing: %s', skillFileName(locale))
        content = await readBody(other, lookup.signal)
      }
      if (content === undefined) {
        // 两份都没有：给一句看得懂的说明（会显示在 dsh 里，模型也能转述给用户）。
        options.logger?.warn('daybook-coach skill file missing: %s', skillFileName(other))
        throw new Error(tCoach(locale, 'skill.missing', { file: skillFileName(locale) }))
      }
      const { rank: _rank, locator: _locator, ...summary } = candidate
      return { ...summary, content }
    },
  }
}

/**
 * 注册 daybook-coach 技能（Host 核心在 apply 里调用一次）。注册在 ctx.inject(['skills'], …) 的子插件里，
 * skills 服务不在时不激活，服务消失或插件卸载时随子插件注销。界面语言变化不会重新注册。
 */
export function applyCoachSkill(ctx: Context, options: CoachSkillOptions): void {
  const skillDir = resolveSkillDir(options.skillDir)
  ctx.inject(['skills'], (child) => {
    const skills = optionalService(child, 'skills') as SkillRegistryLike | undefined
    if (skills === undefined) return
    // Host 核心的语言状态还没准备好、子插件正在卸载等情况下读取会抛异常：当作没有这一项，最后落到系统语言。
    const resolveLocale = (): Locale => resolveCoachLocale(
      safely(() => optionalService(child, 'settings') as SettingsLike | undefined),
      safely(() => options.getLocale()) ?? null,
    )
    const provider = createCoachSkillProvider(
      options.logger === undefined ? { skillDir, resolveLocale } : { skillDir, resolveLocale, logger: options.logger },
    )
    try {
      skills.registerProvider(() => provider)
    } catch (error) {
      // 例如同名提供方已经注册：只记错误类型，不影响插件的其他部分。
      options.logger?.warn('daybook-coach skill provider not registered: %s', error instanceof Error ? error.name : typeof error)
    }
  })
}
