// 版本号比较（semver.org 2.0.0 第 11 条）。两处用到：引导目录挑最新的安装副本（design-spec 5.3），
// 握手时比较 Host 与小程序的版本和构建哈希（5.8）。
// 引导目录的 main.cjs（installer.ts 的 BOOT_MAIN_SOURCE）是生成出来给 Electron 直接加载的 CommonJS，不能 import 这里，
// 里面有一份同样规则的 JavaScript 实现；tests/companion/installer.spec.ts 用同一组用例核对两份实现选出的副本一致。

const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/
const NUMERIC = /^\d+$/

export interface SemVer {
  core: [number, number, number]
  /** 预发布标识（`-` 之后按 `.` 分开），没有时为空数组。构建元数据（`+` 之后）不参与比较，不保留。 */
  prerelease: string[]
}

/** 解析 SemVer；不合法（含数字标识的前导零、超出安全整数）时返回 null。 */
export function parseSemver(text: string): SemVer | null {
  const match = SEMVER.exec(text)
  if (match === null) return null
  const core: [number, number, number] = [Number(match[1]), Number(match[2]), Number(match[3])]
  if (!core.every(part => Number.isSafeInteger(part))) return null
  const prerelease = match[4] === undefined ? [] : match[4].split('.')
  // 数字标识不能有前导零（规范第 9 条）。
  if (prerelease.some(id => NUMERIC.test(id) && id.length > 1 && id.startsWith('0'))) return null
  return { core, prerelease }
}

/** 比较两个预发布标识：数字按数值（先比长度，避免超出安全整数），字母数字按 ASCII，数字低于字母数字。 */
function compareIdentifier(a: string, b: string): number {
  const aNumeric = NUMERIC.test(a)
  const bNumeric = NUMERIC.test(b)
  if (aNumeric && bNumeric) {
    if (a.length !== b.length) return a.length < b.length ? -1 : 1
    if (a === b) return 0
    return a < b ? -1 : 1
  }
  if (aNumeric) return -1
  if (bNumeric) return 1
  if (a === b) return 0
  return a < b ? -1 : 1
}

/** 比较两个已解析的版本：a 更新返回正数，更旧返回负数，相同返回 0。 */
export function compareParsed(a: SemVer, b: SemVer): number {
  for (let i = 0; i < 3; i++) {
    const x = a.core[i] ?? 0
    const y = b.core[i] ?? 0
    if (x !== y) return x < y ? -1 : 1
  }
  if (a.prerelease.length === 0 || b.prerelease.length === 0) {
    // 正式版高于同号的预发布版。
    if (a.prerelease.length === b.prerelease.length) return 0
    return a.prerelease.length === 0 ? 1 : -1
  }
  const length = Math.min(a.prerelease.length, b.prerelease.length)
  for (let i = 0; i < length; i++) {
    const order = compareIdentifier(a.prerelease[i] ?? '', b.prerelease[i] ?? '')
    if (order !== 0) return order
  }
  if (a.prerelease.length === b.prerelease.length) return 0
  return a.prerelease.length < b.prerelease.length ? -1 : 1
}

/** 比较两个版本字符串；任一个不是合法 SemVer 时返回 null。 */
export function compareSemver(a: string, b: string): number | null {
  const left = parseSemver(a)
  const right = parseSemver(b)
  if (left === null || right === null) return null
  return compareParsed(left, right)
}

/** 握手时 Host 和小程序谁新（design-spec 5.8）。 */
export type VersionRelation = 'same' | 'host-newer' | 'host-older'

/**
 * - 版本号更大，或版本号相同但构建哈希不同（开发中的新构建）：host-newer，提示「重启小窗以更新」；
 * - 版本号更小（别的 profile 装了新版本）：host-older，提示「请升级插件」，不降级；
 * - 版本号和构建哈希都相同：same。
 * 版本号不是合法 SemVer 时没法比较：字面相同再看构建哈希，否则按 same 处理（不给出错误的升级提示）。
 * Host 不知道自己的构建哈希（build 为空串：插件包里没有 lib/app/build.json，例如开发时还没构建）时只比版本号，
 * 说不出是不是新构建，也就不提示「重启小窗以更新」。
 */
export function compareHostToApp(host: { version: string; build: string }, app: { version: string; build: string }): VersionRelation {
  const order = compareSemver(host.version, app.version)
  const buildDiffers = host.build !== '' && host.build !== app.build
  if (order === null) return host.version === app.version && buildDiffers ? 'host-newer' : 'same'
  if (order > 0) return 'host-newer'
  if (order < 0) return 'host-older'
  return buildDiffers ? 'host-newer' : 'same'
}
