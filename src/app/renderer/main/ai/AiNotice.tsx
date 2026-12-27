// 第一次使用 AI 的说明（需求 X-01、N-03、AT-41，design-spec 10.11；V0.1.2 spec 4.19）：就地的一屏，不再是叠在上面的确认框。
// ✦ 圆标、标题、一句说明（发到哪个 profile 的哪个模型）、下沉底的「这一次会发送」清单、一句提示。
// 教练、复盘的抽屉里是抽屉自己的一屏（按钮在底栏，不传 actions）；规划页放在生成按钮上方，actions 把两个按钮放进块里。
// 确认状态是偏好 aiNoticeAcknowledged（controller.needsAiNotice / acknowledgeAiNotice）；和内置 Agent 说话的那份另记（needsAgentNotice）。

import { useId, type ReactElement, type ReactNode } from 'react'
import { isComposingKey } from '../../appearance.ts'
import { useT } from '../../i18n.ts'
import { Sparkle } from '../../ui/AiMark.tsx'

export interface AiNoticeProps {
  /** 「这一次会发送」清单：[键, 值]，键用 aiNotice.scope / material / question / estimate / target。 */
  rows: ReadonlyArray<readonly [string, string]>
  profile: string
  model: string
  /** 换掉默认的说明（和 Agent 商量时发的不是选好的材料）。 */
  text?: string | undefined
  /** 换掉默认的提示句。 */
  hint?: string | undefined
  /** 按钮放进块里（规划页）；抽屉里按钮在底栏，不传。 */
  actions?: ReactNode
  /** 规划页：Esc 等于「取消」（V0.1.2 spec 4.17 逐层关闭）。说明自己接住 Esc，不再冒泡到外层表单把整个表单关掉。 */
  onCancel?: (() => void) | undefined
}

export function AiNotice({ rows, profile, model, text, hint, actions, onCancel }: AiNoticeProps): ReactElement {
  const t = useT()
  const titleId = useId()
  return (
    <section className={`db-firstuse${actions === undefined ? '' : ' db-firstuse-inline'}`} role="region" aria-labelledby={titleId}
      onKeyDown={onCancel === undefined
        ? undefined
        : (event) => {
          // 输入法组字中的 Esc 是取消组字，跳过
          if (event.key !== 'Escape' || event.defaultPrevented || isComposingKey(event.nativeEvent)) return
          event.preventDefault()
          event.stopPropagation()
          onCancel()
        }}
    >
      <div className="db-firstuse-icon"><Sparkle className="db-icon-20" /></div>
      <h3 className="db-firstuse-title" id={titleId}>{t('aiNotice.title')}</h3>
      <p className="db-firstuse-text">{text ?? t('aiNotice.message', { profile, model })}</p>
      {rows.length === 0
        ? null
        : (
          <div className="db-firstuse-box">
            <div className="db-firstuse-sub">{t('aiNotice.summary')}</div>
            <dl className="db-firstuse-sent">
              {rows.map(([key, value]) => (
                <div key={key} style={{ display: 'contents' }}>
                  <dt>{key}</dt>
                  <dd>{value}</dd>
                </div>
              ))}
            </dl>
          </div>
        )}
      <p className="db-firstuse-hint">{hint ?? t('aiNotice.hint')}</p>
      {actions === undefined ? null : <div className="db-firstuse-actions">{actions}</div>}
    </section>
  )
}
