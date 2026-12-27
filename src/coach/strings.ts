// 教练相关的文案：技能目录里的描述、技能文件缺失时的说明、教练会话审批闸门的理由（design-spec 10.3、10.5）。

import { defineStrings, makeT } from '../shared/i18n/index.ts'

export const COACH_STRINGS = defineStrings({
  'skill.description': 'daybook 教练：只用于以前从 daybook 小程序开出、附加了任务或项目的 dsh 对话。先调用 daybook_scope 看范围，只用 daybook_* 工具读材料，建议行动只用 daybook_propose（要用户在小程序里确认）。没有附加范围时请用户到 daybook 的「今天」里商量。',
  'skill.missing': 'daybook-coach 技能文件缺失（{file}）。请重新安装 dsh-daybook 插件。',
  'gate.reason': '这是从 daybook 开出的教练会话，「{tool}」不是 daybook 工具，可能读取附加范围以外的数据',
  'gate.displayReason': '这是从 daybook 开出的教练会话，这个工具可能读取附加范围以外的数据',
  'gate.noPage': '「{tool}」要用户在 dsh 页面里批准，现在没有打开的 dsh 页面。能直接调用 daybook_* 工具就改用它们，否则请用户打开 dsh 页面后再试',
}, {
  'skill.description': 'daybook coach: only for earlier dsh conversations opened from the daybook app with a task or project attached. Call daybook_scope first, read only with daybook_* tools, suggest actions only with daybook_propose (the user confirms them in the app). With no scope attached, send the user to Today in daybook.',
  'skill.missing': 'The daybook-coach skill file is missing ({file}). Reinstall the dsh-daybook plugin.',
  'gate.reason': 'This is a coaching session opened from daybook; "{tool}" is not a daybook tool and may read data outside the attached scope',
  'gate.displayReason': 'This is a coaching session opened from daybook; this tool may read data outside the attached scope',
  'gate.noPage': '"{tool}" needs the user\'s approval in a dsh page, and no dsh page is open right now. If you can call the daybook_* tools directly, use them instead; otherwise ask the user to open a dsh page and try again',
})

export const tCoach = makeT(COACH_STRINGS)
