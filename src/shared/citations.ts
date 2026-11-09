// 引用校验（需求 X-05、红线 4，design-spec 10.6）。来源 ID 必须属于实际发给模型的材料：
// 对话里是「快照里实际发送的条目 ∪ 本会话经工具实际返回过的 ID」，复盘、规划是该版本实际发送的条目；
// 排除项即使出现在别的集合里也不算。引用有效不代表结论正确。

import type { Id } from './types.ts'

export interface CitationCheck {
  valid: Id[]
  invalid: Id[]
}

/** 按允许集合校验一组来源 ID；重复的 ID 只算一次，顺序保持。 */
export function checkCitations(cited: readonly Id[], allowed: ReadonlySet<Id>, excluded: ReadonlySet<Id> = new Set()): CitationCheck {
  const valid: Id[] = []
  const invalid: Id[] = []
  const seen = new Set<Id>()
  for (const id of cited) {
    if (seen.has(id)) continue
    seen.add(id)
    if (allowed.has(id) && !excluded.has(id)) valid.push(id)
    else invalid.push(id)
  }
  return { valid, invalid }
}

/** 对话里提交的建议的允许集合（D22）：快照里实际发送的 ∪ 工具实际返回过的。 */
export function conversationAllowedIds(sent: Iterable<Id>, returned: Iterable<Id>): Set<Id> {
  return new Set([...sent, ...returned])
}
