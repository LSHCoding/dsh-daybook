// 从模型回复里取出 JSON 代码块（复盘、规划共用，design-spec 10.7、10.8）。

/** 取第一个 ```json 代码块；没有时取第一个代码块；再没有时，整段以 { 开头就用整段。 */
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
  return trimmed.startsWith('{') ? trimmed : null
}

/** 解析 JSON；失败时只返回失败，不带原文片段（日志不记内容，design-spec 7.1）。 */
export function parseJsonSafe(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) as unknown }
  } catch {
    return { ok: false }
  }
}
