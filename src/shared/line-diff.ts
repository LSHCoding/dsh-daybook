// 逐行比对（最长公共子序列）：设置里看协作规则改了哪些、恢复初始版本前的对照（V0.1.9）。纯函数，不 import node:*、DOM。

export interface DiffLine {
  type: 'add' | 'del' | 'same'
  text: string
}

/** 两边掐掉相同的头尾之后，中间部分的格子数超过这个就不逐行对了：整段标成去掉、加上。免得大文件把界面卡住。 */
const MAX_CELLS = 4_000_000

/** before 变成 after：去掉的行 del，新增的行 add，没动的 same，按出现顺序。 */
export function diffLines(before: string, after: string): DiffLine[] {
  const a = before.split('\n')
  const b = after.split('\n')
  let head = 0
  while (head < a.length && head < b.length && a[head] === b[head]) head++
  let tail = 0
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++
  const same = (text: string): DiffLine => ({ type: 'same', text })
  return [
    ...a.slice(0, head).map(same),
    ...middle(a.slice(head, a.length - tail), b.slice(head, b.length - tail)),
    ...a.slice(a.length - tail).map(same),
  ]
}

function middle(a: readonly string[], b: readonly string[]): DiffLine[] {
  const del = (text: string): DiffLine => ({ type: 'del', text })
  const add = (text: string): DiffLine => ({ type: 'add', text })
  if (a.length * b.length > MAX_CELLS) return [...a.map(del), ...b.map(add)]
  const width = b.length + 1
  // table[i * width + j]：a 从第 i 行、b 从第 j 行起的最长公共子序列长度
  const table = new Int32Array((a.length + 1) * width)
  const at = (i: number, j: number): number => table[i * width + j] ?? 0
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      table[i * width + j] = a[i] === b[j] ? at(i + 1, j + 1) + 1 : Math.max(at(i + 1, j), at(i, j + 1))
    }
  }
  const out: DiffLine[] = []
  let i = 0
  let j = 0
  while (i < a.length || j < b.length) {
    const left = a[i]
    const right = b[j]
    if (left !== undefined && left === right) {
      out.push({ type: 'same', text: left })
      i++
      j++
    } else if (left !== undefined && (right === undefined || at(i + 1, j) >= at(i, j + 1))) {
      out.push(del(left))
      i++
    } else if (right !== undefined) {
      out.push(add(right))
      j++
    }
  }
  return out
}
