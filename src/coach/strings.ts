// 教练相关的文案：技能目录里的描述、技能文件缺失时的说明、教练会话审批闸门的理由（design-spec 10.3、10.5）。

import { defineStrings, makeT } from '../shared/i18n/index.ts'

export const COACH_STRINGS = defineStrings({
  'skill.description': 'daybook 教练：围绕用户在 daybook 小程序里附加到本会话的任务或项目做 Coaching。先调用 daybook_scope 看附加的范围，只用 daybook_* 工具读材料，建议行动只用 daybook_propose（要用户在小程序里确认）。',
  'skill.missing': 'daybook-coach 技能文件缺失（{file}）。请重新安装 dsh-daybook 插件。',
  'gate.reason': '这是从 daybook 开出的教练会话，「{tool}」不是 daybook 工具，可能读取附加范围以外的数据',
  'gate.displayReason': '这是从 daybook 开出的教练会话，这个工具可能读取附加范围以外的数据',
}, {
  'skill.description': 'daybook coach: coaching around the task or project the user attached to this session from the daybook app. Call daybook_scope first, read material only with the daybook_* tools, and suggest actions only with daybook_propose (the user confirms them in the app).',
  'skill.missing': 'The daybook-coach skill file is missing ({file}). Reinstall the dsh-daybook plugin.',
  'gate.reason': 'This is a coaching session opened from daybook; "{tool}" is not a daybook tool and may read data outside the attached scope',
  'gate.displayReason': 'This is a coaching session opened from daybook; this tool may read data outside the attached scope',
})

export const tCoach = makeT(COACH_STRINGS)
