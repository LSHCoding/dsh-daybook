// 把一段文字写进剪贴板（设置页接入片段的「复制」）。只写不读：daybook 不读剪贴板（红线 8）。
// 坑：主进程对默认会话设了 setPermissionCheckHandler(() => false)（electron-platform.ts），navigator.clipboard 在 Electron 里
// 可能因此被拒；被拒或没有这个接口时退到 execCommand('copy')，它在用户点击里不需要权限。

export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    // 被拒绝或没有这个接口：落到下面的兜底写法
  }
  const field = document.createElement('textarea')
  field.value = text
  field.setAttribute('readonly', '')
  field.style.position = 'fixed'
  field.style.opacity = '0'
  document.body.appendChild(field)
  const active = document.activeElement
  try {
    field.select()
    // execCommand 已被标为废弃，但 Electron（Chromium）里仍可用，且是没有权限时唯一不依赖主进程的写法，所以放过这条 lint
    // oxlint-disable-next-line typescript/no-deprecated
    return document.execCommand('copy')
  } catch {
    return false
  } finally {
    field.remove()
    if (active instanceof HTMLElement) active.focus()
  }
}
