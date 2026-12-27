import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  applyPrefsPatch, defaultPrefs, parsePrefs, parseShortcut, parseUiPage, parseWindowBounds, PREFS_WRITE_DELAY_MS, PrefsStore,
} from '../../../src/app/main/prefs.ts'
import { DEFAULT_SHORTCUTS } from '../../../src/shared/accelerator.ts'
import { SEARCH_QUERY_MAX_LENGTH } from '../../../src/shared/limits.ts'
import { NO_PICK } from '../../../src/shared/model-pick.ts'
import type { ModelPick } from '../../../src/shared/types.ts'
import { MemoryLogger, trapProcessErrors, useTempDir } from './infra/helpers.ts'

trapProcessErrors()
const tempDir = useTempDir('prefs')

afterEach(() => {
  vi.useRealTimers()
})

const TASK_ID = `tsk_${'a'.repeat(32)}`
const PROJECT_ID = `prj_${'b'.repeat(32)}`

const KIMI: ModelPick = { model: { provider: 'kimi', model: 'kimi-k3', name: 'Kimi K3' }, effort: 'low' }

describe('defaultPrefs', () => {
  it('默认值：快捷键取 DEFAULT_SHORTCUTS，自启关闭，外观跟随 dsh，周一起始', () => {
    expect(defaultPrefs()).toEqual({
      version: 1,
      shortcuts: { capture: DEFAULT_SHORTCUTS.capture, main: DEFAULT_SHORTCUTS.main, compose: DEFAULT_SHORTCUTS.compose },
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
      mcp: { enabled: false, port: 39217, visibility: 'basic', writeMode: 'confirm' },
      agent: { rulesDir: null, visibility: 'full' },
      models: {},
    })
  })
})

describe('字段校验', () => {
  it('快捷键：空串表示不注册，合法写法存规范形式，不合法返回 undefined', () => {
    expect(parseShortcut('')).toBe('')
    expect(parseShortcut('  ')).toBe('')
    expect(parseShortcut('alt+ctrl+n')).toBe('Control+Alt+N')
    expect(parseShortcut('N')).toBeUndefined()
    expect(parseShortcut('Shift+N')).toBeUndefined()
    expect(parseShortcut(42)).toBeUndefined()
  })

  it('窗口位置：四个有限数，取整；坏值返回 undefined', () => {
    expect(parseWindowBounds({ x: -1200.4, y: 30.6, width: 980, height: 600.2 })).toEqual({ x: -1200, y: 31, width: 980, height: 600 })
    expect(parseWindowBounds(null)).toBeNull()
    expect(parseWindowBounds({ x: 0, y: 0, width: 0, height: 600 })).toBeUndefined()
    expect(parseWindowBounds({ x: 1e9, y: 0, width: 980, height: 600 })).toBeUndefined()
    expect(parseWindowBounds({ x: 0, y: 0, width: '980', height: 600 })).toBeUndefined()
  })

  it('UiPage 只接受固定形状（ui.show、上次页面共用）', () => {
    expect(parseUiPage({ name: 'week', date: '2026-11-09' })).toEqual({ name: 'week', date: '2026-11-09' })
    expect(parseUiPage({ name: 'task', id: TASK_ID })).toEqual({ name: 'task', id: TASK_ID })
    expect(parseUiPage({ name: 'reviews', projectId: PROJECT_ID })).toEqual({ name: 'reviews', projectId: PROJECT_ID })
    expect(parseUiPage({ name: 'proposals', tab: 'processed' })).toEqual({ name: 'proposals', tab: 'processed' })
    expect(parseUiPage({ name: 'settings' })).toEqual({ name: 'settings' })
    expect(parseUiPage({ name: 'focus' })).toEqual({ name: 'focus' })
    expect(parseUiPage({ name: 'project-tasks', view: 'inbox' })).toEqual({ name: 'project-tasks', view: 'inbox' })
    expect(parseUiPage({ name: 'project-tasks', view: 'month' })).toBeNull()
    expect(parseUiPage({ name: 'task', id: PROJECT_ID })).toBeNull()
    expect(parseUiPage({ name: 'task' })).toBeNull()
    expect(parseUiPage({ name: 'settings', extra: 1 })).toBeNull()
    expect(parseUiPage({ name: 'week', date: '11/09/2026' })).toBeNull()
    expect(parseUiPage({ name: 'admin' })).toBeNull()
    expect(parseUiPage('week')).toBeNull()
  })
})

describe('parsePrefs', () => {
  it('不是对象、版本不对时整份用默认值', () => {
    expect(parsePrefs(null)).toEqual(defaultPrefs())
    expect(parsePrefs({ version: 2, autostart: true, preferredProfile: 'web' })).toEqual(defaultPrefs())
  })

  it('坏掉的字段单独换成默认值，好的保留', () => {
    const prefs = parsePrefs({
      version: 1,
      shortcuts: { capture: 'Shift+N', main: 'Control+Alt+K' },
      autostart: 'yes',
      autostartAsked: true,
      weekStart: 0,
      locale: 'fr',
      theme: 'dark',
      lastDshAppearance: { locale: 'en', theme: 'system' },
      mainWindow: { x: 10, y: 20, width: 1000, height: 700 },
      captureWindow: { x: 'a', y: 2 },
      lastPage: { name: 'task', id: TASK_ID },
      preferredProfile: 'daybook-dev',
    })
    expect(prefs.shortcuts).toEqual({ capture: DEFAULT_SHORTCUTS.capture, main: 'Control+Alt+K', compose: DEFAULT_SHORTCUTS.compose })
    expect(prefs.autostart).toBe(false)
    expect(prefs.autostartAsked).toBe(true)
    expect(prefs.weekStart).toBe(0)
    expect(prefs.locale).toBe('dsh')
    expect(prefs.theme).toBe('dark')
    expect(prefs.lastDshAppearance).toEqual({ locale: 'en', theme: 'system' })
    expect(prefs.mainWindow).toEqual({ x: 10, y: 20, width: 1000, height: 700 })
    expect(prefs.captureWindow).toBeNull()
    expect(prefs.lastPage).toEqual({ name: 'task', id: TASK_ID })
    expect(prefs.preferredProfile).toBe('daybook-dev')
  })

  it('选定的发送目标：字符串（不超过 128 字）或 null，坏值回到 null', () => {
    expect(parsePrefs({ version: 1, preferredProfile: null }).preferredProfile).toBeNull()
    expect(parsePrefs({ version: 1, preferredProfile: 42 }).preferredProfile).toBeNull()
    expect(parsePrefs({ version: 1, preferredProfile: 'p'.repeat(129) }).preferredProfile).toBeNull()
    expect(parsePrefs({ version: 1 }).preferredProfile).toBeNull()
  })
})

describe('选的模型', () => {
  it('坏的那一条丢掉，别的 profile、另一种用途的保留', () => {
    const { models } = parsePrefs({
      version: 1,
      models: {
        web: { talk: KIMI, gen: { model: { provider: 'x' }, effort: null } },
        desktop: { talk: { model: null, effort: 3 }, gen: { model: null, effort: 'low' }, other: KIMI },
        long: { talk: { model: { provider: 'p', model: 'm', name: 'n'.repeat(201) }, effort: null } },
        empty: { talk: NO_PICK },
        broken: 'x',
        ['p'.repeat(129)]: { talk: KIMI },
      },
    })
    expect(models).toEqual({ web: { talk: KIMI }, desktop: { gen: { model: null, effort: 'low' } } })
    for (const bad of [undefined, null, [], 'x']) expect(parsePrefs({ version: 1, models: bad }).models).toEqual({})
  })
})

describe('mcp 偏好', () => {
  it('默认关闭，端口 39217，基础档，先确认', () => {
    expect(defaultPrefs().mcp).toEqual({ enabled: false, port: 39217, visibility: 'basic', writeMode: 'confirm' })
    expect(parsePrefs({ version: 1 }).mcp).toEqual(defaultPrefs().mcp)
  })

  it('读文件时坏的子字段取默认值，好的保留；整个字段不是对象时全部取默认值', () => {
    expect(parsePrefs({ version: 1, mcp: { enabled: true, port: 80, visibility: 'full', writeMode: 'x' } }).mcp)
      .toEqual({ enabled: true, port: 39217, visibility: 'full', writeMode: 'confirm' })
    expect(parsePrefs({ version: 1, mcp: { port: 1.5 } }).mcp.port).toBe(39217)
    expect(parsePrefs({ version: 1, mcp: { port: 65536 } }).mcp.port).toBe(39217)
    expect(parsePrefs({ version: 1, mcp: 'on' }).mcp).toEqual(defaultPrefs().mcp)
    expect(parsePrefs({ version: 1, mcp: { port: 1024, enabled: true } }).mcp).toMatchObject({ port: 1024, enabled: true })
  })

  it('设置页修改要给齐四个合法字段，写坏任何一个都整次拒绝', () => {
    const next = { enabled: true, port: 40000, visibility: 'full', writeMode: 'direct' }
    const result = applyPrefsPatch(defaultPrefs(), { mcp: next })
    expect(result).toMatchObject({ ok: true, changed: ['mcp'] })
    expect(result.ok && result.prefs.mcp).toEqual(next)
    for (const bad of [
      { ...next, port: 1023 }, { ...next, port: 65536 }, { ...next, port: '40000' }, { ...next, enabled: 1 },
      { ...next, visibility: 'all' }, { ...next, writeMode: 'auto' }, { enabled: true }, null, 'x',
    ]) {
      expect(applyPrefsPatch(defaultPrefs(), { mcp: bad })).toEqual({ ok: false, error: { code: 'daybook/invalid-params', detail: 'mcp' } })
    }
  })

  it('没有变化时 changed 里不带 mcp', () => {
    expect(applyPrefsPatch(defaultPrefs(), { mcp: defaultPrefs().mcp })).toMatchObject({ ok: true, changed: [] })
  })
})

describe('applyPrefsPatch', () => {
  it('合并合法的修改，列出变化的字段', () => {
    const result = applyPrefsPatch(defaultPrefs(), { weekStart: 0, theme: 'light', shortcuts: { capture: 'ctrl+alt+j' } })
    expect(result).toMatchObject({ ok: true, changed: ['shortcuts', 'weekStart', 'theme'] })
    if (!result.ok) return
    expect(result.prefs.shortcuts).toEqual({ capture: 'Control+Alt+J', main: DEFAULT_SHORTCUTS.main, compose: DEFAULT_SHORTCUTS.compose })
  })

  it('清空快捷键表示不注册', () => {
    const result = applyPrefsPatch(defaultPrefs(), { shortcuts: { main: '' } })
    expect(result.ok && result.prefs.shortcuts.main).toBe('')
  })

  it('快捷键写法不合法时整次拒绝，错误码 daybook/shortcut/invalid', () => {
    expect(applyPrefsPatch(defaultPrefs(), { autostart: true, shortcuts: { capture: 'N' } })).toEqual({
      ok: false,
      error: { code: 'daybook/shortcut/invalid', detail: 'shortcuts.capture' },
    })
  })

  it('不认识的字段、version、坏值都拒绝，错误里只有字段路径', () => {
    expect(applyPrefsPatch(defaultPrefs(), { version: 2 })).toEqual({ ok: false, error: { code: 'daybook/invalid-params', detail: 'version' } })
    // 发送目标只经 HostHub 切换（app.selectHost），设置页的修改里带上它整次拒绝。
    expect(applyPrefsPatch(defaultPrefs(), { autostart: true, preferredProfile: 'web' }))
      .toEqual({ ok: false, error: { code: 'daybook/invalid-params', detail: 'preferredProfile' } })
    expect(applyPrefsPatch(defaultPrefs(), { nope: 1 })).toEqual({ ok: false, error: { code: 'daybook/invalid-params', detail: 'nope' } })
    expect(applyPrefsPatch(defaultPrefs(), { weekStart: 3 })).toEqual({ ok: false, error: { code: 'daybook/invalid-params', detail: 'weekStart' } })
    expect(applyPrefsPatch(defaultPrefs(), { lastPage: { name: 'task', id: 'x' } })).toMatchObject({ ok: false })
    expect(applyPrefsPatch(defaultPrefs(), 'x')).toMatchObject({ ok: false })
  })

  it('「上次页面」记住的搜索关键词长度和搜索本身允许的最大长度一致', () => {
    // 搜索页 600 字的关键词能搜，重载时也要能回到这一页（审查 #101）
    const long = '长'.repeat(600)
    expect(parseUiPage({ name: 'search', query: long })).toEqual({ name: 'search', query: long })
    const max = '长'.repeat(SEARCH_QUERY_MAX_LENGTH)
    expect(parseUiPage({ name: 'search', query: max })).toEqual({ name: 'search', query: max })
    expect(parseUiPage({ name: 'search', query: max + '长' })).toBeNull()
  })

  it('不改动原对象', () => {
    const prefs = defaultPrefs()
    applyPrefsPatch(prefs, { autostart: true })
    expect(prefs.autostart).toBe(false)
  })
})

describe('PrefsStore', () => {
  const file = (): string => join(tempDir(), 'prefs.json')

  it('文件不存在时用默认值且不报警', () => {
    const logger = new MemoryLogger()
    const store = new PrefsStore({ file: file(), logger })
    expect(store.load()).toEqual(defaultPrefs())
    expect(logger.entries).toEqual([])
  })

  it('不是 JSON 时用默认值，日志里只有类别和偏移量', () => {
    writeFileSync(file(), '{"autostart": true, "secret": "DAYBOOK_SENTINEL"')
    const logger = new MemoryLogger()
    const store = new PrefsStore({ file: file(), logger })
    expect(store.load()).toEqual(defaultPrefs())
    expect(logger.find('prefs.invalid-json')?.fields).toMatchObject({ category: 'prefs' })
    expect(logger.dump()).not.toContain('SENTINEL')
  })

  it('update 立即写盘（0600、原子写入），返回变化的字段', () => {
    const store = new PrefsStore({ file: file(), logger: new MemoryLogger() })
    store.load()
    const result = store.update({ autostart: true, autostartAsked: true })
    expect(result).toMatchObject({ ok: true, update: { changed: ['autostart', 'autostartAsked'], saved: true } })
    const saved = JSON.parse(readFileSync(file(), 'utf8')) as Record<string, unknown>
    expect(saved).toMatchObject({ version: 1, autostart: true, autostartAsked: true, preferredProfile: null })
    if (process.platform !== 'win32') expect(statSync(file()).mode & 0o777).toBe(0o600)
    expect(new PrefsStore({ file: file(), logger: new MemoryLogger() }).load().autostart).toBe(true)
  })

  it('update 不合法时不改任何东西', () => {
    const store = new PrefsStore({ file: file(), logger: new MemoryLogger() })
    store.load()
    expect(store.update({ autostart: true, weekStart: 9 })).toMatchObject({ ok: false })
    expect(store.get().autostart).toBe(false)
  })

  it('写盘失败时修改仍在本次运行里生效，并报告没保存', () => {
    const blocked = join(tempDir(), 'blocked')
    mkdirSync(join(blocked, 'prefs.json'), { recursive: true })
    const logger = new MemoryLogger()
    const store = new PrefsStore({ file: join(blocked, 'prefs.json'), logger })
    store.load()
    expect(store.update({ autostart: true })).toMatchObject({ ok: true, update: { saved: false } })
    expect(store.get().autostart).toBe(true)
    expect(logger.events('warn')).toContain('prefs.write-failed')
  })

  it.each(['flush', 'update'])('写盘中断恢复后用 %s 写回内存中的偏好', (retry) => {
    mkdirSync(file())
    const store = new PrefsStore({ file: file(), logger: new MemoryLogger() })
    store.load()
    expect(store.update({ autostart: true })).toMatchObject({ ok: true, update: { saved: false } })
    if (retry === 'update') {
      expect(store.update({ autostart: true })).toMatchObject({ ok: true, update: { changed: [], saved: false } })
    }

    rmSync(file(), { recursive: true })
    if (retry === 'flush') store.flushSync()
    else expect(store.update({ autostart: true })).toMatchObject({ ok: true, update: { changed: [], saved: true } })
    expect(existsSync(file())).toBe(true)
    expect(new PrefsStore({ file: file(), logger: new MemoryLogger() }).load().autostart).toBe(true)
  })

  it('窗口位置、上次页面延后合并写入，flushSync 立即写掉', () => {
    vi.useFakeTimers()
    const store = new PrefsStore({ file: file(), logger: new MemoryLogger() })
    store.load()
    store.setMainWindow({ x: 1, y: 2, width: 960, height: 600 })
    store.setMainWindow({ x: 5, y: 6, width: 960, height: 600 })
    store.setLastPage({ name: 'inbox' })
    store.setCaptureWindow({ x: 100, y: 200, width: 640.4, height: 300 })
    expect(() => readFileSync(file())).toThrow()
    vi.advanceTimersByTime(PREFS_WRITE_DELAY_MS)
    const saved = JSON.parse(readFileSync(file(), 'utf8')) as Record<string, unknown>
    expect(saved.mainWindow).toEqual({ x: 5, y: 6, width: 960, height: 600 })
    expect(saved.lastPage).toEqual({ name: 'inbox' })
    expect(saved.captureWindow).toEqual({ x: 100, y: 200, width: 640, height: 300 })
    // 宽、高可选（旧偏好只有位置）；给了就必须是正数。
    store.setCaptureWindow({ x: 1, y: 2 })
    store.setCaptureWindow({ x: 3, y: 4, width: -5 })
    expect(store.get().captureWindow).toEqual({ x: 1, y: 2 })

    store.setLastDshAppearance({ locale: 'zh', theme: 'dark' })
    store.flushSync()
    expect((JSON.parse(readFileSync(file(), 'utf8')) as Record<string, unknown>).lastDshAppearance).toEqual({ locale: 'zh', theme: 'dark' })
    store.dispose()
  })

  it('坏的窗口位置、页面被忽略', () => {
    const store = new PrefsStore({ file: file(), logger: new MemoryLogger() })
    store.load()
    store.setMainWindow({ x: 'a' })
    store.setLastPage({ name: 'nope' })
    expect(store.get().mainWindow).toBeNull()
    expect(store.get().lastPage).toBeNull()
    store.dispose()
  })

  it('选定的发送目标是 Prefs.preferredProfile：经 HostHub 的存取接口立即写盘，设置页改不了', () => {
    const store = new PrefsStore({ file: file(), logger: new MemoryLogger() })
    store.load()
    const preferred = store.preferredProfileStore()
    expect(preferred.get()).toBeNull()
    preferred.set('daybook-dev')
    expect(store.preferredProfile()).toBe('daybook-dev')
    expect(store.get().preferredProfile).toBe('daybook-dev')
    expect(JSON.parse(readFileSync(file(), 'utf8'))).toMatchObject({ preferredProfile: 'daybook-dev' })
    expect(store.update({ preferredProfile: 'web' })).toMatchObject({ ok: false, error: { detail: 'preferredProfile' } })
    preferred.set('p'.repeat(129))
    expect(preferred.get()).toBe('daybook-dev')
    const reloaded = new PrefsStore({ file: file(), logger: new MemoryLogger() })
    reloaded.load()
    expect(reloaded.preferredProfile()).toBe('daybook-dev')
    expect(reloaded.get().preferredProfile).toBe('daybook-dev')
  })

  it('reset 换成默认值并清掉选定的 profile（全量清除勾了偏好）', () => {
    const store = new PrefsStore({ file: file(), logger: new MemoryLogger() })
    store.load()
    store.update({ autostart: true })
    store.setPreferredProfile('web')
    expect(store.preferredProfile()).toBe('web')
    expect(store.reset()).toBe(true)
    expect(store.get()).toEqual(defaultPrefs())
    expect(store.preferredProfile()).toBeNull()
    expect(JSON.parse(readFileSync(file(), 'utf8'))).toMatchObject({ autostart: false, preferredProfile: null })
  })

  it('选的模型：按 profile 和用途分开存，立即写盘；都回到默认就删掉；设置页改不了', () => {
    const store = new PrefsStore({ file: file(), logger: new MemoryLogger() })
    store.load()
    expect(store.modelPick('web', 'talk')).toEqual(NO_PICK)
    expect(store.setModelPick('web', 'talk', KIMI)).toBe(true)
    expect(store.setModelPick('web', 'gen', { model: null, effort: 'high' })).toBe(true)
    expect(store.modelPick('web', 'talk')).toEqual(KIMI)
    expect(store.modelPick('web', 'gen')).toEqual({ model: null, effort: 'high' })
    expect(store.modelPick('desktop', 'talk')).toEqual(NO_PICK)
    const reloaded = new PrefsStore({ file: file(), logger: new MemoryLogger() })
    reloaded.load()
    expect(reloaded.modelPick('web', 'talk')).toEqual(KIMI)
    expect(store.update({ models: {} })).toMatchObject({ ok: false, error: { code: 'daybook/invalid-params', detail: 'models' } })
    expect(store.modelPick('web', 'talk')).toEqual(KIMI)
    store.setModelPick('web', 'talk', NO_PICK)
    expect(store.get().models).toEqual({ web: { gen: { model: null, effort: 'high' } } })
    store.setModelPick('web', 'gen', NO_PICK)
    expect(JSON.parse(readFileSync(file(), 'utf8'))).toMatchObject({ models: {} })
  })

  it('选的模型记满了：刚选的留着，重新读入之后也在', () => {
    const store = new PrefsStore({ file: file(), logger: new MemoryLogger() })
    store.load()
    for (let i = 0; i <= 50; i++) store.setModelPick(`p${i}`, 'talk', KIMI)
    const reloaded = new PrefsStore({ file: file(), logger: new MemoryLogger() })
    reloaded.load()
    expect(Object.keys(reloaded.get().models)).toHaveLength(50)
    expect(reloaded.modelPick('p50', 'talk')).toEqual(KIMI)
    expect(reloaded.modelPick('p0', 'talk')).toEqual(NO_PICK)
  })

  it('选的模型没写成盘：返回 false，这次运行里照样用它', () => {
    const store = new PrefsStore({ file: join(file(), 'nope', 'prefs.json'), logger: new MemoryLogger() })
    expect(store.setModelPick('web', 'talk', KIMI)).toBe(false)
    expect(store.modelPick('web', 'talk')).toEqual(KIMI)
  })

  it('get() 返回副本', () => {
    const store = new PrefsStore({ file: file(), logger: new MemoryLogger() })
    store.load()
    store.get().shortcuts.capture = 'x'
    expect(store.get().shortcuts.capture).toBe(DEFAULT_SHORTCUTS.capture)
  })
})

describe('V0.1.9：到「今天」输入的快捷键和内置 Agent 的偏好', () => {
  it('旧偏好没有 compose：默认 ⌃⌥O；和用户已经设的另外两个撞上时留空', () => {
    expect(parsePrefs({ version: 1, shortcuts: { capture: 'Control+Alt+N', main: 'Control+Alt+M' } }).shortcuts.compose).toBe('Control+Alt+O')
    expect(parsePrefs({ version: 1, shortcuts: { capture: 'Control+Alt+O', main: 'Control+Alt+M' } }).shortcuts.compose).toBe('')
    // 写法不同、物理按键相同也算撞上
    expect(parsePrefs({ version: 1, shortcuts: { capture: 'Control+Alt+N', main: 'Alt+Control+o' } }).shortcuts.compose).toBe('')
    // 用户清空过的保持清空，设过的保持原样
    expect(parsePrefs({ version: 1, shortcuts: { compose: '' } }).shortcuts.compose).toBe('')
    expect(parsePrefs({ version: 1, shortcuts: { compose: 'Control+Alt+K' } }).shortcuts.compose).toBe('Control+Alt+K')
  })

  it('旧版答应过的是复盘、规划那份说明，不算看过内置 Agent 的', () => {
    expect(parsePrefs({ version: 1, aiNoticeAcknowledged: true }))
      .toMatchObject({ aiNoticeAcknowledged: true, agentNoticeAcknowledged: false })
    expect(parsePrefs({ version: 1, agentNoticeAcknowledged: true }).agentNoticeAcknowledged).toBe(true)
  })

  it('设置页能改 compose；lastPage 认 home', () => {
    const result = applyPrefsPatch(defaultPrefs(), { shortcuts: { compose: 'ctrl+alt+k' }, lastPage: { name: 'home' } })
    expect(result.ok && result.prefs.shortcuts.compose).toBe('Control+Alt+K')
    expect(result.ok && result.prefs.lastPage).toEqual({ name: 'home' })
    expect(parseUiPage({ name: 'home', date: '2026-11-09' })).toEqual({ name: 'home', date: '2026-11-09' })
    expect(parseUiPage({ name: 'home', date: 'x' })).toBeNull()
  })

  it('agent：没有时补默认值，写坏的子字段单独换掉，规则文件夹只认绝对路径', () => {
    expect(parsePrefs({ version: 1 }).agent).toEqual({ rulesDir: null, visibility: 'full' })
    expect(parsePrefs({ version: 1, agent: { rulesDir: '/tmp/rules', visibility: 'all' } }).agent).toEqual({ rulesDir: '/tmp/rules', visibility: 'full' })
    expect(parsePrefs({ version: 1, agent: { rulesDir: 'rules', visibility: 'basic' } }).agent).toEqual({ rulesDir: null, visibility: 'basic' })
  })

  it('设置页只能改可见范围：带来的 rulesDir 不生效（路径只能来自系统的选文件夹窗口）', () => {
    const result = applyPrefsPatch(defaultPrefs(), { agent: { visibility: 'basic', rulesDir: '/' } })
    expect(result).toMatchObject({ ok: true, changed: ['agent'] })
    expect(result.ok && result.prefs.agent).toEqual({ rulesDir: null, visibility: 'basic' })
    expect(applyPrefsPatch(defaultPrefs(), { agent: { visibility: 'all' } })).toEqual({ ok: false, error: { code: 'daybook/invalid-params', detail: 'agent' } })
    expect(applyPrefsPatch(defaultPrefs(), { agent: 'x' })).toMatchObject({ ok: false })
  })
})
