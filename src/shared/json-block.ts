// 从模型回复里取出 JSON 代码块（复盘、规划共用，design-spec 10.7、10.8）。

/** 取第一个 ```json 代码块；没有时取第一个代码块；再没有时，整段以 { 开头就用整段；都不是时取第一个 { 到最后一个 } 之间的文本。 */
export function extractJsonBlock(raw: string): string | null {
  const text = raw.replace(/\r\n?/g, '\n')
  const fence = /```[ \t]*([a-zA-Z0-9_-]*)[ \t]*\n([\s\S]*?)\n[ \t]*```/g
  let firstAny: string | null = null
  for (const m of text.matchAll(fence)) {
    const lang = (m[1] ?? '').toLowerCase()
    const body = m[2] ?? ''
    if (lang === 'json') return body
    if (firstAny === null) firstAny = body
  }
  if (firstAny !== null) return firstAny
  const trimmed = text.trim()
  if (trimmed.startsWith('{')) return trimmed
  // 严格匹配不上时再退一步：模型把收尾的围栏紧跟在 } 后面（```json\n{...}```）、或者 JSON 前后带了说明文字。
  // 取第一个 { 到最后一个 } 之间的文本，是不是合法 JSON 交给 JSON.parse 判断；上面的严格规则保持不变，不放宽已经能解析的情况
  const open = text.indexOf('{')
  const close = text.lastIndexOf('}')
  return open >= 0 && close > open ? text.slice(open, close + 1) : null
}

/** 解析 JSON；失败时只返回失败，不带原文片段（日志不记内容，design-spec 7.1）。 */
export function parseJsonSafe(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) as unknown }
  } catch {
    return { ok: false }
  }
}
