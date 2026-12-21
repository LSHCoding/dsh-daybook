import { describe, expect, it } from 'vitest'
import { CLIENT_STRINGS, en, errorText, fieldErrorText, LOCALE_NS, resolveLanguage, zh } from '../../src/client/locale.ts'
import { ERROR_CODES } from '../../src/shared/errors.ts'
import { ERROR_STRINGS } from '../../src/shared/i18n/errors.ts'
import { placeholders } from '../../src/shared/i18n/index.ts'
import { MAIN_STRINGS } from '../../src/shared/i18n/main.ts'
import { UI_STRINGS } from '../../src/shared/i18n/ui.ts'
import { TOOL_STRINGS } from '../../src/tools/strings.ts'
import { tEn, tZh } from './fixtures.ts'

describe('Client 文案', () => {
  it('注册到 daybook 命名空间', () => {
    expect(LOCALE_NS).toBe('daybook')
    expect(CLIENT_STRINGS).toEqual({ zh, en })
  })

  it('中英文的键一致', () => {
    expect(Object.keys(en).sort()).toEqual(Object.keys(zh).sort())
  })

  it('中英文的占位符一致，没有空文案', () => {
    for (const key of Object.keys(zh) as Array<keyof typeof zh>) {
      expect(placeholders(en[key]), key).toEqual(placeholders(zh[key]))
      expect(zh[key].trim(), key).not.toBe('')
      expect(en[key].trim(), key).not.toBe('')
    }
  })

  it('提示里的菜单项名和小程序托盘菜单里显示的一致；设置清单列出外部 Agent（MCP）', () => {
    const trayRestart = { zh: MAIN_STRINGS.zh['tray.restart'], en: MAIN_STRINGS.en['tray.restart'] }
    expect(zh.outdatedHostNewerFromMenu).toContain(`「${trayRestart.zh}」`)
    expect(en.outdatedHostNewerFromMenu).toContain(`Choose ${trayRestart.en} `)
    expect(TOOL_STRINGS.zh['error.restartFromMenu']).toContain(`「${trayRestart.zh}」`)
    expect(TOOL_STRINGS.en['error.restartFromMenu']).toContain(`choose ${trayRestart.en} `)
    expect(zh.otherSettings).toContain(UI_STRINGS.zh['settings.group.mcp'])
    expect(en.otherSettings).toContain('external agents (MCP)')
    expect(zh.deleteAbandoned).toContain('托盘菜单')
    expect(en.deleteAbandoned).toContain('tray menu')
  })

  it('需求和方案里写定的原文', () => {
    expect(zh.companionWaitingRuntime).toBe('小程序正在准备')
    expect(zh.companionConnected).toBe('已连接小程序')
    expect(zh.companionStopped).toBe('小程序已退出')
    expect(zh.startCompanion).toBe('启动小程序')
    expect(zh.openMain).toBe('打开主窗口')
    expect(zh.restartCompanion).toBe('重启小窗')
    expect(zh.outdatedHostNewer).toContain('有新版本，重启小窗以更新')
    expect(zh.outdatedHostOlder).toContain('这个 profile 的插件版本比小程序旧，请升级插件')
    expect(zh.deleteRuntime).toBe('删除运行时')
    expect(zh.permissionWarning).toContain('数据目录的权限没能收紧')
    expect(zh.modelLine).toBe('将发送到：{profile} · {model}')
    expect(zh.chipAttached).toBe('已附加：{scopeLabel} · {entryCount} 条记录')
    expect(zh.chipViewScope).toBe('查看范围')
    expect(zh.otherSettings).toContain('登录时自动启动')
    // S-01 的小程序设置清单和 design-spec 9.8 的发送目标都要写到。
    expect(zh.otherSettings).toContain('结束会话后提示「记一条」')
    expect(zh.otherSettings).toContain('发送目标')
    expect(zh.save).toBe('保存')
    expect(zh.saving).toBe('保存中…')
  })
})

describe('错误文案', () => {
  it('错误码的文案取 shared/i18n/errors.ts，和小程序同一份', () => {
    for (const code of ERROR_CODES) {
      if (placeholders(ERROR_STRINGS.zh[code]).length > 0) continue
      expect(errorText(tZh, 'zh', { code }), code).toBe(ERROR_STRINGS.zh[code])
      expect(errorText(tEn, 'en', { code }), code).toBe(ERROR_STRINGS.en[code])
    }
  })

  it('detail 跟在后面；只有空白的 detail 不跟', () => {
    expect(errorText(tZh, 'zh', { code: 'daybook/runtime/download-failed', detail: 'ECONNRESET' })).toBe('运行时下载失败（ECONNRESET）')
    expect(errorText(tEn, 'en', { code: 'daybook/runtime/download-failed', detail: 'ECONNRESET' })).toBe('Downloading the runtime failed (ECONNRESET)')
    expect(errorText(tZh, 'zh', { code: 'daybook/runtime/download-failed', detail: '  ' })).toBe('运行时下载失败')
  })

  it('模板里带 {name} 的用 detail 填进去，不再重复', () => {
    expect(errorText(tZh, 'zh', { code: 'daybook/shortcut/system-conflict', detail: 'Spotlight' })).toBe('可能与系统快捷键冲突：Spotlight')
    expect(errorText(tEn, 'en', { code: 'daybook/shortcut/system-conflict', detail: 'Spotlight' })).toBe('May conflict with a system shortcut: Spotlight')
    expect(errorText(tZh, 'zh', { code: 'daybook/shortcut/system-conflict' })).toBe('可能与系统快捷键冲突：未知')
  })

  it('不认识的错误码显示错误码本身（例如更新版本的小程序报来的）', () => {
    expect(errorText(tZh, 'zh', { code: 'daybook/future/thing' })).toBe('错误 daybook/future/thing')
    expect(errorText(tEn, 'en', { code: 'daybook/future/thing', detail: 'x' })).toBe('Error daybook/future/thing (x)')
  })

  it('字段错误按字段给出具体要求', () => {
    const range = { min: '2,000', max: '400,000' }
    expect(fieldErrorText(tZh, 'materialBudget', 'value-invalid', range)).toBe('请填 2,000 到 400,000 之间的整数。')
    expect(fieldErrorText(tEn, 'materialBudget', 'value-invalid', range)).toBe('Enter a whole number from 2,000 to 400,000.')
    expect(fieldErrorText(tZh, 'runtimeSource', 'value-invalid', range)).toBe(zh.fieldRuntimeSourceInvalid)
  })

  it('界面语言：以 zh 开头的用中文，其余跟 dsh 一样退到英文', () => {
    expect(resolveLanguage('zh-CN')).toBe('zh')
    expect(resolveLanguage('zh-Hant-TW')).toBe('zh')
    expect(resolveLanguage('en-US')).toBe('en')
    expect(resolveLanguage('ja')).toBe('en')
    expect(resolveLanguage(undefined)).toBe('en')
  })
})
