// 主进程 ↔ 预加载脚本的 IPC 通道名和窗口标识参数（design-spec 8.2）。
// 这个文件只放常量、不 import 任何运行时模块：预加载脚本会把它内联进 preload.cjs，而沙箱预加载只能 require 'electron'
// （scripts/build-app.mjs 在构建时检查）。

export const IPC = {
  /** invoke：(method, params) → IpcResult。主进程核对来源窗口、方法白名单和参数形状。 */
  call: 'daybook:call',
  /** 主进程 → 渲染进程：webContents.send(event, 事件名, 载荷)。 */
  event: 'daybook:event',
  /** send：隐藏快速记录小窗并交还焦点（只接受小窗自己发来的）。 */
  hideCapture: 'daybook:window.hideCapture',
  /** send：按内容调整小窗高度（只接受小窗自己发来的）。 */
  resizeCapture: 'daybook:window.resizeCapture',
  /** send：打开主窗口，可带要跳到的页面。 */
  openMain: 'daybook:window.openMain',
  /** send：小窗的输入框拿到了焦点。预加载脚本自己监听 DOM 的 focusin 发出，不依赖界面配合；冒烟模式据此量呼出耗时。 */
  captureFocused: 'daybook:capture.focused',
} as const

/**
 * 主进程经 webPreferences.additionalArguments 告诉预加载脚本「这是哪个窗口」：页面改不了它，
 * 预加载脚本据此决定暴露完整方法表还是只暴露 CAPTURE_METHODS（审查加固 5）。
 */
export const VIEW_ARG_PREFIX = '--daybook-view='

export type WindowKind = 'main' | 'capture'
