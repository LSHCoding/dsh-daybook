// 对象 ID 的前缀（design-spec 7.2）。ID = <前缀>_<32 位小写十六进制>，由小程序主进程用 node:crypto 生成。
// 前缀让人和程序一眼认出对象类型，也让材料包、引用校验能按前缀判断「这是什么」。

export const ID_PREFIX = {
  project: 'prj',
  projectFolder: 'pfd',
  task: 'tsk',
  block: 'blk',
  session: 'wss',
  focusItem: 'fci',
  entry: 'ent',
  conversation: 'cnv',
  review: 'rev',
  reviewVersion: 'rvv',
  plan: 'pln',
  planVersion: 'plv',
  proposal: 'prp',
  note: 'nte',
  talk: 'tlk',
} as const

export type IdKind = keyof typeof ID_PREFIX

const BY_PREFIX = new Map<string, IdKind>(Object.entries(ID_PREFIX).map(([kind, prefix]) => [prefix, kind as IdKind]))

/** ID 的对象类型；不是 daybook 的 ID 时返回 null。 */
export function idKind(id: string): IdKind | null {
  const m = /^([a-z]{3})_[0-9a-f]{32}$/.exec(id)
  if (m === null) return null
  return BY_PREFIX.get(m[1] ?? '') ?? null
}

export function isIdOf(kind: IdKind, value: unknown): value is string {
  return typeof value === 'string' && idKind(value) === kind
}
