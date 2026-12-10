// 第一次使用 AI 的说明（V0.1.2 spec 4.19，原型 DB.ui.aiFirstUse）：抽屉里的一屏（不另起对话框），✦ 圆标、标题、一句说明、
// 「这一次会发送」的清单、一句提示。按钮在抽屉底栏（取消 / 知道了，继续），这里不画。
// 确认以后记进偏好（prefs.aiNoticeAcknowledged），教练、复盘、规划共用。

import { useId, type ReactElement } from 'react'
import { useT } from '../i18n.ts'
import { Sparkle } from './AiMark.tsx'

export interface AiFirstUseProps {
  /** 「这一次会发送」清单：[键, 值]。 */
  rows: ReadonlyArray<readonly [string, string]>
  profile: string
  model: string
}

export function AiFirstUse({ rows, profile, model }: AiFirstUseProps): ReactElement {
  const t = useT()
  const titleId = useId()
  return (
    <section className="db-firstuse" role="region" aria-labelledby={titleId}>
      <div className="db-firstuse-icon"><Sparkle className="db-icon-20" /></div>
      <h3 className="db-firstuse-title" id={titleId}>{t('aiNotice.title')}</h3>
      <p className="db-firstuse-text">{t('aiNotice.message', { profile, model })}</p>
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
      <p className="db-firstuse-hint">{t('aiNotice.hint')}</p>
    </section>
  )
}
