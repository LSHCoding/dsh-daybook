// 复盘与规划在主进程里生成的文案（design-spec 10.7、10.8）：导出 Markdown 的保存对话框、规划预览里已有安排的说明。
// 按小程序当前的界面语言取；中英两份键和占位符必须一致（测试检查）。规划的范围标签沿用 AI 链路的字典（ai/strings.ts 的 origin.plan*）。

import { defineStrings, makeT } from '../../../../shared/i18n/index.ts'

export const GEN_STRINGS = defineStrings({
  // 复盘导出（V-06、S-04）：保存对话框的标题和顶部提示（只有 macOS 显示提示）。界面在调用之前已经提示过一次敏感内容。
  'export.title': '导出复盘',
  'export.message': '复盘可能含敏感工作内容，请妥善保存导出的文件。',
  'export.filter': 'Markdown 文本',
  // 规划预览（10.8）：未选任务的块和忙碌块只发起止，不带标题（D16）。
  'plan.busy': '已有安排（只发送起止时间，不发送标题）',
}, {
  'export.title': 'Export reviews',
  'export.message': 'Reviews may contain sensitive work content. Keep the exported file safe.',
  'export.filter': 'Markdown text',
  'plan.busy': 'Existing plan (only its start and end are sent, never its title)',
})

export type GenStringKey = keyof typeof GEN_STRINGS.zh

export const tGen = makeT(GEN_STRINGS)
