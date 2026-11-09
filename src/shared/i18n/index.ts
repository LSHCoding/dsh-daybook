// 文案字典的公共部分（design-spec 12）。字典按区域拆成多个文件，每个文件导出 { zh, en } 两份同键的对象，
// 由各自的写入方维护：errors.ts、common.ts（共享）、main.ts（主进程：菜单栏、对话框）、ui.ts（界面）等。
// 测试检查每份字典两种语言的键和占位符一致。

export type Locale = 'zh' | 'en'

export interface Bilingual<K extends string> {
  zh: Record<K, string>
  en: Record<K, string>
}

/** 定义一份双语字典：以中文为准推出键，英文必须有同样的键。 */
export function defineStrings<const Z extends Record<string, string>>(
  zh: Z,
  en: Record<keyof Z & string, string>,
): Bilingual<keyof Z & string> {
  return { zh, en }
}

/** 把模板里的 {name} 换成变量；没有提供的变量原样保留，便于发现漏传。 */
export function format(template: string, vars?: Readonly<Record<string, string | number>>): string {
  if (vars === undefined) return template
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (whole, name: string) => {
    const value = vars[name]
    return value === undefined ? whole : String(value)
  })
}

export type Translate<K extends string> = (locale: Locale, key: K, vars?: Readonly<Record<string, string | number>>) => string

export function makeT<K extends string>(dict: Bilingual<K>): Translate<K> {
  return (locale, key, vars) => format(dict[locale][key], vars)
}

/** 语言标签（zh-CN、en-US、zh-Hant…）映射到界面语言；认不出时返回 null。 */
export function mapLocaleTag(tag: string | null | undefined): Locale | null {
  if (typeof tag !== 'string' || tag === '') return null
  const lower = tag.toLowerCase()
  if (lower.startsWith('zh')) return 'zh'
  if (lower.startsWith('en')) return 'en'
  return null
}

/** 模板里的占位符名（测试用来核对两种语言一致）。 */
export function placeholders(template: string): string[] {
  return [...template.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map(m => m[1] ?? '').sort()
}
