// 规划页第一次使用 AI 的说明里「这一次会发送」的清单（范围、材料、估算、发送到；修改再生成多一行修改要求）。
// 材料一行按预览的分组数条目，和教练抽屉的写法一致。

import { materialTypeName } from '../../../../shared/i18n/common.ts'
import type { Locale } from '../../../../shared/i18n/index.ts'
import type { MaterialPreview, PlanRequest } from '../../../../shared/types.ts'
import { tokenText } from '../../ai.ts'
import { shortDate } from '../../format.ts'
import type { Translate } from '../../i18n.ts'
import { itemState, type PreviewSelection } from '../ai/preview-model.ts'
import { horizonDates } from './plan-model.ts'

export function planNoticeRows(
  t: Translate,
  locale: Locale,
  input: {
    request: PlanRequest
    data: MaterialPreview | null
    selection: PreviewSelection
    basis: PreviewSelection | null
    target: string
    note?: string
  },
): Array<readonly [string, string]> {
  const { request, data, selection, basis, target, note } = input
  const dates = horizonDates(request.horizon, request.startDate)
  const range = dates.length > 1 ? t('plan.rangeText', { from: shortDate(dates[0] ?? ''), to: shortDate(dates.at(-1) ?? '') }) : shortDate(dates[0] ?? '')
  const scope = `${t(request.horizon === 'day' ? 'plan.horizon.day' : 'plan.horizon.next7')} · ${range}`
  const material = (data?.groups ?? [])
    .filter(group => group.items.length > 0)
    .map((group) => {
      const count = basis === null ? group.items.length : group.items.filter(item => itemState(item, group.type, selection, basis) === 'included').length
      const excluded = group.items.length - count
      return `${materialTypeName(locale, group.type)} ${count}${excluded > 0 ? t('aiNotice.excludedSuffix', { n: excluded }) : ''}`
    })
    .join(' · ')
  const rows: Array<readonly [string, string]> = [[t('aiNotice.scope'), scope], [t('aiNotice.material'), material]]
  if (note !== undefined) rows.push([t('plan.noteLabel'), note])
  if (data !== null) rows.push([t('aiNotice.estimate'), t('aiNotice.estimateValue', { estimated: tokenText(data.budget.estimated), limit: tokenText(data.budget.limit) })])
  rows.push([t('aiNotice.target'), target])
  return rows
}
