// 对象 ID 的生成（design-spec 7.2）：<前缀>_<32 位小写十六进制>，前缀来自 shared/ids.ts。
// 用 node:crypto 的 randomBytes(16)，不用 crypto.randomUUID（lint 禁用，见 .oxlintrc.json）。

import { randomBytes } from 'node:crypto'
import { ID_PREFIX, type IdKind } from '../../../shared/ids.ts'

export function newId(kind: IdKind): string {
  return `${ID_PREFIX[kind]}_${randomBytes(16).toString('hex')}`
}
