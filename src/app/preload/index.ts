// 预加载脚本：只用 contextBridge 暴露白名单接口（S4 实现）。
import { contextBridge } from 'electron'

contextBridge.exposeInMainWorld('daybook', {})
