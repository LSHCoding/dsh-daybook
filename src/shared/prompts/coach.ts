// 从小程序开对话时发给 dsh 会话的第一条消息（design-spec 10.3）。
// 第一行只有 `/daybook-coach`：dsh-tool-skill 扫描整条用户消息里的 `/名字` 手势，所以材料块里的 `/` 已经转义，
// 整条消息里只有这一处是真正的手势（审查 SEC-02）。开场问题是用户本人的输入，不做转义（界面有提示）。

import type { ConversationMode, ModelMaterialPayload } from '../types.ts'
import { wrapMaterials } from '../materials.ts'

export const COACH_SKILL_NAME = 'daybook-coach'

export interface CoachMessageInput {
  mode: ConversationMode
  question: string
  locale: 'zh' | 'en'
  /** materials 模式是完整载荷；scope-only 模式只放范围标签、日期边界和统计（items 为空）。 */
  payload: ModelMaterialPayload
}

const TEXT = {
  zh: {
    defaultQuestion: '请先看看附加的范围，再问我这次想梳理什么。',
    attached: '本会话已附加 daybook 范围。',
    materials: '材料如下：',
    scopeOnly: '需要材料时用 daybook_materials、daybook_search 读取。',
  },
  en: {
    defaultQuestion: 'Please look at the attached scope first, then ask me what I want to think through this time.',
    attached: 'A daybook scope is attached to this session.',
    materials: 'The material follows:',
    scopeOnly: 'Read material with daybook_materials and daybook_search when you need it.',
  },
} as const

export function buildCoachFirstMessage(input: CoachMessageInput): string {
  const t = TEXT[input.locale]
  const question = input.question.trim() === '' ? t.defaultQuestion : input.question.trim()
  const payload: ModelMaterialPayload = input.mode === 'scope-only' ? { ...input.payload, items: [] } : input.payload
  const tail = input.mode === 'scope-only' ? t.scopeOnly : t.materials
  return [`/${COACH_SKILL_NAME}`, question, '', `${t.attached}${tail}`, wrapMaterials(payload, input.locale)].join('\n')
}
