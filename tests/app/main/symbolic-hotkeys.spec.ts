// macOS 系统快捷键的读取与冲突判断（design-spec 9.2）。用例改编自 dsh-promptx 的 tests/app/main/symbolic-hotkeys.spec.ts（同一维护者，MIT）。
import { describe, expect, it } from 'vitest'
import {
  DEFAULT_SYMBOLIC_HOTKEYS,
  enabledSystemHotkeys,
  findSystemConflict,
  parsePlistXml,
  physicalShortcutKey,
  readSymbolicEntries,
  symbolicHotkeyKey,
  systemConflictFromXml,
} from '../../../src/app/main/symbolic-hotkeys.ts'
import { systemHotkeyName } from '../../../src/shared/i18n/main.ts'

/** 手写的样例，形状同 `defaults export com.apple.symbolichotkeys -` 的输出。 */
const FIXTURE = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<!-- 注释会被跳过 -->
<plist version="1.0">
<dict>
  <key>AppleSymbolicHotKeys</key>
  <dict>
    <key>15</key><dict><key>enabled</key><false/></dict>
    <key>60</key><dict><key>enabled</key><false/><key>value</key><dict>
      <key>parameters</key><array><integer>32</integer><integer>49</integer><integer>262144</integer></array>
      <key>type</key><string>standard</string></dict></dict>
    <key>61</key><dict><key>enabled</key><true/><key>value</key><dict>
      <key>parameters</key><array><integer>32</integer><integer>49</integer><integer>786432</integer></array>
      <key>type</key><string>standard</string></dict></dict>
    <key>64</key><dict><key>enabled</key><true/><key>value</key><dict>
      <key>parameters</key><array><integer>32</integer><integer>49</integer><integer>1048576</integer></array>
      <key>type</key><string>standard</string></dict></dict>
    <key>65</key><dict><key>enabled</key><true/></dict>
    <key>164</key><dict><key>enabled</key><true/><key>value</key><dict>
      <key>parameters</key><array><integer>65535</integer><integer>65535</integer><integer>0</integer></array>
      <key>type</key><string>modifier</string></dict></dict>
  </dict>
  <key>Note</key><string>Tom &amp; Jerry &lt;3 中文</string>
</dict>
</plist>`

describe('physicalShortcutKey', () => {
  it('CommandOrControl 在 macOS 上是 ⌘、在其他平台上是 Ctrl；Super 在 macOS 上也是 ⌘', () => {
    expect(physicalShortcutKey('CommandOrControl+Shift+P', 'darwin')).toBe('Command+Shift+P')
    expect(physicalShortcutKey('Super+P', 'darwin')).toBe('Command+P')
    expect(physicalShortcutKey('CommandOrControl+P', 'win32')).toBe('Control+P')
    expect(physicalShortcutKey('Command+P', 'linux')).toBe('Super+P')
    expect(physicalShortcutKey('P', 'darwin')).toBeNull()
  })
})

describe('parsePlistXml', () => {
  it('读出字典、数组、数字、字符串和布尔，解码实体，跳过注释和 DOCTYPE', () => {
    const xml = `<?xml version="1.0"?><plist version="1.0"><dict>
      <key>a</key><integer>-3</integer><key>b</key><real>1.5</real><key>c</key><string>x &lt; y</string>
      <key>d</key><true/><key>e</key><false/><key>f</key><array><integer>1</integer><string/></array><key>g</key><dict/>
    </dict></plist>`
    expect(parsePlistXml(xml)).toEqual({ a: -3, b: 1.5, c: 'x < y', d: true, e: false, f: [1, ''], g: {} })
    expect((parsePlistXml(FIXTURE) as Record<string, unknown>).Note).toBe('Tom & Jerry <3 中文')
  })

  it('读不懂的文档返回 null', () => {
    expect(parsePlistXml('')).toBeNull()
    expect(parsePlistXml('not xml')).toBeNull()
    expect(parsePlistXml('<plist><dict><key>a</key>')).toBeNull()
    expect(parsePlistXml('<plist><integer>abc</integer></plist>')).toBeNull()
  })
})

describe('系统快捷键', () => {
  it('读出每一项的启用状态、参数和类型', () => {
    const entries = readSymbolicEntries(FIXTURE)
    expect(entries?.get(15)).toEqual({ id: 15, enabled: false, parameters: null, type: null })
    expect(entries?.get(64)).toEqual({ id: 64, enabled: true, parameters: [32, 49, 1048576], type: 'standard' })
    expect(entries?.get(164)?.type).toBe('modifier')
    expect(readSymbolicEntries('<?xml version="1.0"?><plist version="1.0"><dict/></plist>')?.size).toBe(0)
    expect(readSymbolicEntries('garbage')).toBeNull()
  })

  it('参数换成物理按键组合', () => {
    expect(symbolicHotkeyKey([32, 49, 1048576])).toBe('Command+Space')
    expect(symbolicHotkeyKey([65535, 126, 8650752])).toBe('Control+Up')
    expect(symbolicHotkeyKey([65535, 999, 1048576])).toBeNull()
  })

  it('用户关掉的不算冲突；没改过的按默认值算；只按修饰键的那类不算', () => {
    const hotkeys = enabledSystemHotkeys(readSymbolicEntries(FIXTURE))
    const keys = new Map(hotkeys.map(hotkey => [hotkey.id, hotkey.key]))
    expect(keys.has(60)).toBe(false)
    expect(keys.get(61)).toBe('Control+Alt+Space')
    expect(keys.get(65)).toBe('Command+Alt+Space')
    expect(keys.get(32)).toBe('Control+Up')
    expect(keys.has(164)).toBe(false)
    expect(findSystemConflict('Command+Space', hotkeys)).toBe(64)
    expect(findSystemConflict('Control+Alt+N', hotkeys)).toBeNull()
    expect(DEFAULT_SYMBOLIC_HOTKEYS.has(64)).toBe(true)
  })

  it('读不到 plist 时不提示冲突；daybook 的默认快捷键不和默认的系统快捷键冲突', () => {
    expect(systemConflictFromXml('Command+Space', null)).toBeNull()
    const empty = '<?xml version="1.0"?><plist version="1.0"><dict/></plist>'
    expect(systemConflictFromXml('Command+Space', empty)).toBe(64)
    for (const accelerator of ['Control+Alt+N', 'Control+Alt+M']) {
      expect(systemConflictFromXml(physicalShortcutKey(accelerator, 'darwin') ?? '', empty)).toBeNull()
    }
  })

  it('系统快捷键的名称：认识的取设置里的叫法，切换桌面带编号，不认识的写「系统快捷键」', () => {
    expect(systemHotkeyName('zh', 64)).toBe('显示“聚焦”搜索')
    expect(systemHotkeyName('en', 64)).toBe('Show Spotlight search')
    expect(systemHotkeyName('zh', 120)).toBe('切换到桌面 3')
    expect(systemHotkeyName('en', 9999)).toBe('a system shortcut')
  })
})
