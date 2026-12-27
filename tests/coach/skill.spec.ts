// 教练技能 daybook-coach 的运行时提供方（design-spec 4.1 第 4 点、10.5、D13）。

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context, Service } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it } from 'vitest'
import {
  applyCoachSkill, COACH_SKILL_PROVIDER, coachSkillDescription, createCoachSkillProvider, resolveCoachLocale, resolveSkillDir,
  settingsLocale, type SettingsLike, type SkillProviderLike,
} from '../../src/coach/skill.ts'
import { COACH_STRINGS, tCoach } from '../../src/coach/strings.ts'
import type { Locale } from '../../src/shared/i18n/index.ts'
import { COACH_SKILL_NAME } from '../../src/shared/prompts/coach.ts'
import { TOOL_NAMES } from '../../src/shared/tools.ts'
import { provideService, recordingLogger, settle } from '../tools/fakes.ts'

import { CLIENT_STRINGS } from '../../src/client/locale.ts'
import { tAi } from '../../src/app/main/domain/ai/strings.ts'
import { tUi } from '../../src/shared/i18n/ui.ts'
import { TOOL_DESCRIPTIONS } from '../../src/tools/schemas.ts'
import { TOOL_STRINGS } from '../../src/tools/strings.ts'

const SOURCE_SKILL_DIR = resolve(import.meta.dirname, '..', '..', 'src', 'skills', 'daybook-coach')
/** dsh-skill 的技能名规则（lib/index.js 的 SKILL_NAME）与 dsh-tool-skill 目录描述的默认上限。 */
const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const CATALOG_DESCRIPTION_MAX_LENGTH = 500

const contexts: Context[] = []
const temps: string[] = []

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  await Promise.all(temps.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
  FakeSkills.reset()
})

/** skills 服务替身：和真的 SkillRegistry 一样把提供方挂在调用方的 fiber 上，记下注册了几次。 */
class FakeSkills extends Service {
  static providers: SkillProviderLike[] = []
  static registerCalls = 0
  static failNext = false

  constructor(ctx: Context) {
    super(ctx, 'skills')
  }

  registerProvider(create: (control: { signal: AbortSignal; invalidate: () => void }) => SkillProviderLike): () => Promise<void> {
    FakeSkills.registerCalls += 1
    if (FakeSkills.failNext) throw new Error('provider "dsh-daybook" is already registered')
    const lifecycle = new AbortController()
    const provider = create({ signal: lifecycle.signal, invalidate: () => {} })
    return this.ctx.effect(() => {
      FakeSkills.providers.push(provider)
      return () => {
        FakeSkills.providers = FakeSkills.providers.filter(p => p !== provider)
        lifecycle.abort()
      }
    }, 'fake skills.registerProvider()')
  }

  static reset(): void {
    FakeSkills.providers = []
    FakeSkills.registerCalls = 0
    FakeSkills.failNext = false
  }
}

function settingsWith(preference: unknown): SettingsLike {
  return { describe: () => [{ ns: 'ui-theme', value: { preference: 'dark' } }, { ns: 'locale', value: { preference } }] }
}

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'daybook-skill-'))
  temps.push(dir)
  return dir
}

async function sourceBody(locale: Locale): Promise<string> {
  return readFile(join(SOURCE_SKILL_DIR, `SKILL.${locale}.md`), 'utf8')
}

/** 加载 FakeSkills，再按给定的语言来源注册技能，返回唯一的提供方。 */
async function registered(options: { getLocale: () => Locale | null; settings?: SettingsLike; skillDir?: string }) {
  const ctx = new Context()
  contexts.push(ctx)
  if (options.settings !== undefined) provideService(ctx, 'settings', options.settings)
  await ctx.plugin(FakeSkills)
  const log = recordingLogger()
  applyCoachSkill(ctx, {
    getLocale: options.getLocale,
    logger: log.logger,
    ...options.skillDir === undefined ? {} : { skillDir: options.skillDir },
  })
  await settle()
  expect(FakeSkills.providers).toHaveLength(1)
  const provider = FakeSkills.providers[0]
  if (provider === undefined) throw new Error('no provider')
  return { ctx, provider, log }
}

async function load(provider: SkillProviderLike, signal?: AbortSignal): Promise<string | undefined> {
  const [candidate] = await provider.list({})
  if (candidate === undefined) throw new Error('no candidate')
  const definition = await provider.get(candidate, signal === undefined ? {} : { signal })
  return definition?.content
}

describe('技能目录里的条目', () => {
  it.each(['技能页名', '工具说明', '取消结果', '请求结果未知', '配置说明'])('英文指引使用实际界面名称（%s）', async (surface) => {
    const skill = await sourceBody('en')
    const nav = tUi('en', 'nav.proposals')
    const text = {
      技能页名: skill,
      工具说明: TOOL_DESCRIPTIONS.daybook_propose,
      取消结果: TOOL_STRINGS.en['error.cancelledAfterSendPropose'],
      请求结果未知: TOOL_STRINGS.en['error.proposeResultUnknown'],
      配置说明: CLIENT_STRINGS.en.proposalRule,
    }
    expect(text[surface as keyof typeof text]).toContain(nav)
  })

  // V0.1.9 起任务页、项目页上没有「和教练聊」了：模型照着说，用户会找不到。
  it.each(['zh', 'en'] as const)('没有附加范围时指的路是界面上现在有的入口（%s）', async (locale) => {
    const texts = {
      技能正文: await sourceBody(locale),
      工具返回: tAi(locale, 'tool.unattached'),
      配置说明: CLIENT_STRINGS[locale].scopeRule,
    }
    for (const [surface, text] of Object.entries(texts)) {
      expect(text, surface).toContain(tUi(locale, 'nav.today'))
      expect(text, surface).toContain(tUi(locale, 'coach.discuss'))
      expect(text, surface).not.toContain(locale === 'zh' ? '和教练聊' : 'Chat with the coach')
    }
    expect(COACH_STRINGS[locale]['skill.description']).toContain(tUi(locale, 'nav.today'))
  })

  it('一个候选：名字、来源 runtime、提供方、固定的双语描述，满足 dsh-skill 的检查', async () => {
    const { provider } = await registered({ getLocale: () => 'zh' })
    expect(provider.name).toBe(COACH_SKILL_PROVIDER)
    expect(provider.name).not.toBe('runtime')
    const candidates = await provider.list({ cwd: '/anywhere' })
    expect(candidates).toEqual([{
      name: COACH_SKILL_NAME,
      description: coachSkillDescription(),
      invocation: { modelInvocable: true, userInvocable: true },
      source: 'runtime',
      provider: COACH_SKILL_PROVIDER,
      rank: 600,
      locator: null,
    }])
    const [candidate] = candidates
    expect(candidate?.name).toMatch(SKILL_NAME)
    expect(candidate?.description).toContain(COACH_STRINGS.zh['skill.description'])
    expect(candidate?.description).toContain(COACH_STRINGS.en['skill.description'])
    expect(candidate?.description.length).toBeLessThanOrEqual(CATALOG_DESCRIPTION_MAX_LENGTH)
  })

  it('get() 返回的定义与候选一致（dsh 按名字核对），不带 rank 和 locator', async () => {
    const { provider } = await registered({ getLocale: () => 'en' })
    const [candidate] = await provider.list({})
    const definition = await provider.get(candidate!, {})
    expect(definition).toEqual({
      name: COACH_SKILL_NAME,
      description: coachSkillDescription(),
      invocation: { modelInvocable: true, userInvocable: true },
      source: 'runtime',
      provider: COACH_SKILL_PROVIDER,
      content: await sourceBody('en'),
    })
  })
})

describe('按 dsh 界面语言选正文', () => {
  it('dsh 设置里有语言偏好时以偏好为准', async () => {
    const zh = await registered({ getLocale: () => 'en', settings: settingsWith('zh-CN') })
    expect(await load(zh.provider)).toBe(await sourceBody('zh'))
    FakeSkills.reset()
    const en = await registered({ getLocale: () => 'zh', settings: settingsWith('en-US') })
    expect(await load(en.provider)).toBe(await sourceBody('en'))
  })

  it('没有偏好（跟随浏览器）时用页面上报的生效语言', async () => {
    const zh = await registered({ getLocale: () => 'zh', settings: settingsWith('') })
    expect(await load(zh.provider)).toBe(await sourceBody('zh'))
    FakeSkills.reset()
    const en = await registered({ getLocale: () => 'en' })
    expect(await load(en.provider)).toBe(await sourceBody('en'))
  })

  it('都不知道时按系统语言选一份（不会失败）', async () => {
    const { provider } = await registered({
      getLocale: () => {
        throw new Error('locale state not ready')
      },
      settings: {
        describe: () => {
          throw new Error('settings unloading')
        },
      },
    })
    expect([await sourceBody('zh'), await sourceBody('en')]).toContain(await load(provider))
  })

  it('语言变了不重新注册，下一次 get() 直接换正文', async () => {
    let locale: Locale = 'zh'
    const { provider } = await registered({ getLocale: () => locale })
    expect(await load(provider)).toBe(await sourceBody('zh'))
    locale = 'en'
    expect(await load(provider)).toBe(await sourceBody('en'))
    locale = 'zh'
    expect(await load(provider)).toBe(await sourceBody('zh'))
    expect(FakeSkills.registerCalls).toBe(1)
    expect(FakeSkills.providers).toEqual([provider])
  })
})

describe('技能文件缺失', () => {
  it('两份都没有：给出看得懂的说明，日志只记文件名', async () => {
    const empty = await tempDir()
    const { provider, log } = await registered({ getLocale: () => 'zh', skillDir: empty })
    await expect(load(provider)).rejects.toThrow(tCoach('zh', 'skill.missing', { file: 'SKILL.zh.md' }))
    expect(log.calls).toEqual([
      { level: 'warn', args: ['daybook-coach skill file missing: %s', 'SKILL.zh.md'] },
      { level: 'warn', args: ['daybook-coach skill file missing: %s', 'SKILL.en.md'] },
    ])
    const en = createCoachSkillProvider({ skillDir: empty, resolveLocale: () => 'en' })
    await expect(load(en)).rejects.toThrow(/The daybook-coach skill file is missing \(SKILL\.en\.md\)\. Reinstall the dsh-daybook plugin\./)
  })

  it('只缺当前语言那一份：退到另一种语言的正文', async () => {
    const dir = await tempDir()
    await writeFile(join(dir, 'SKILL.en.md'), '# english only\n')
    const log = recordingLogger()
    const provider = createCoachSkillProvider({ skillDir: dir, resolveLocale: () => 'zh', logger: log.logger })
    expect(await load(provider)).toBe('# english only\n')
    expect(log.calls).toEqual([{ level: 'warn', args: ['daybook-coach skill file missing: %s', 'SKILL.zh.md'] }])
  })

  it('读取被取消时照常以取消结束，不说成文件缺失', async () => {
    const provider = createCoachSkillProvider({ skillDir: SOURCE_SKILL_DIR, resolveLocale: () => 'zh' })
    const controller = new AbortController()
    controller.abort()
    await expect(load(provider, controller.signal)).rejects.toThrow(/abort/i)
  })
})

describe('注册的生命周期', () => {
  it('没有 skills 服务时不注册；服务出现后注册，插件卸载时注销', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    const plugin = await ctx.plugin((child: Context) => {
      applyCoachSkill(child, { getLocale: () => 'zh' })
    })
    await settle()
    expect(FakeSkills.registerCalls).toBe(0)
    const skills = await ctx.plugin(FakeSkills)
    await settle()
    expect(FakeSkills.providers).toHaveLength(1)
    await skills.dispose()
    await settle()
    expect(FakeSkills.providers).toHaveLength(0)
    await ctx.plugin(FakeSkills)
    await settle()
    expect(FakeSkills.providers).toHaveLength(1)
    await plugin.dispose()
    await settle()
    expect(FakeSkills.providers).toHaveLength(0)
  })

  it('注册被拒绝（例如同名提供方）时只记错误类型，不抛出', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(FakeSkills)
    FakeSkills.failNext = true
    const log = recordingLogger()
    applyCoachSkill(ctx, { getLocale: () => 'zh', logger: log.logger })
    await settle()
    expect(log.calls).toEqual([{ level: 'warn', args: ['daybook-coach skill provider not registered: %s', 'Error'] }])
  })
})

describe('辅助函数', () => {
  it('resolveSkillDir：构建产物在 lib/ 旁边找，从源码运行时找 src/skills，可以显式指定', () => {
    const root = resolve('/opt', 'pkg')
    expect(resolveSkillDir(undefined, pathToFileURL(join(root, 'lib', 'index.js')).href)).toBe(join(root, 'lib', 'skills', 'daybook-coach'))
    expect(resolveSkillDir(undefined, pathToFileURL(join(root, 'src', 'coach', 'skill.ts')).href))
      .toBe(join(root, 'src', 'skills', 'daybook-coach'))
    expect(resolveSkillDir('relative/skills')).toBe(resolve('relative/skills'))
    expect(resolveSkillDir('  ', pathToFileURL(join(root, 'lib', 'index.js')).href)).toBe(join(root, 'lib', 'skills', 'daybook-coach'))
    // 测试从源码运行：默认目录就是仓库里的 src/skills/daybook-coach。
    expect(resolveSkillDir()).toBe(SOURCE_SKILL_DIR)
  })

  it('settingsLocale：只认 locale.preference，认不出的语言当作没有偏好', () => {
    expect(settingsLocale(undefined)).toBeNull()
    expect(settingsLocale(settingsWith('zh-TW'))).toBe('zh')
    expect(settingsLocale(settingsWith('en'))).toBe('en')
    expect(settingsLocale(settingsWith('ja'))).toBeNull()
    expect(settingsLocale(settingsWith(''))).toBeNull()
    expect(settingsLocale(settingsWith(42))).toBeNull()
    expect(settingsLocale({ describe: () => [{ ns: 'locale', value: 'zh' }] })).toBeNull()
    expect(settingsLocale({ describe: () => [] })).toBeNull()
    expect(resolveCoachLocale(settingsWith('ja'), 'zh')).toBe('zh')
  })

  it('settingsLocale 请求的是脱敏后的设置', () => {
    const seen: unknown[] = []
    settingsLocale({
      describe: (options) => {
        seen.push(options)
        return []
      },
    })
    expect(seen).toEqual([{ redactSecrets: true }])
  })
})

describe('技能正文与文案', () => {
  it('中英文两份正文都在，结构一致，都提到五个 daybook 工具', async () => {
    const zh = await sourceBody('zh')
    const en = await sourceBody('en')
    const sections = (text: string) => text.split('\n').filter(line => line.startsWith('## ')).length
    expect(sections(zh)).toBe(sections(en))
    expect(sections(zh)).toBeGreaterThan(0)
    for (const name of TOOL_NAMES) {
      expect(zh).toContain(name)
      expect(en).toContain(name)
    }
  })

  it('文案字典中英文的键和占位符一致', () => {
    expect(Object.keys(COACH_STRINGS.en).sort()).toEqual(Object.keys(COACH_STRINGS.zh).sort())
    const placeholders = (text: string) => [...text.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map(m => m[1]).sort()
    for (const key of Object.keys(COACH_STRINGS.zh) as Array<keyof typeof COACH_STRINGS.zh>) {
      expect(COACH_STRINGS.zh[key], key).not.toBe('')
      expect(COACH_STRINGS.en[key], key).not.toBe('')
      expect(placeholders(COACH_STRINGS.en[key]), key).toEqual(placeholders(COACH_STRINGS.zh[key]))
    }
  })
})
