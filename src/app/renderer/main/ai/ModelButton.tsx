// 选模型和推理强度的按钮（V0.1.9 design/model-pick.md）：输入框底下、复盘抽屉的底栏、规划的发送条三处共用，主窗口和小窗都用。
// 按钮上写此刻会用的（app.status.models，主进程算好）；清单在点开时现读：dsh 里刚加的模型不用重启就能选到。
// 模型和密钥都在 dsh 里配，这里只在配好的里面挑；选的那个用不了了就写明白，不替用户换成另一家。

import { useEffect, useLayoutEffect, useRef, useState, type ReactElement } from 'react'
import type { AppResult } from '../../../../shared/app-api.ts'
import { optionOf, pickModel, sourceRank, twinSource } from '../../../../shared/model-pick.ts'
import type { ModelEffort, ModelNow, ModelPick, ModelUse } from '../../../../shared/types.ts'
import { call, listModels, saveModel } from '../../agent/client.ts'
import { labelOf, sourceName } from '../../ai.ts'
import { run } from '../../api.ts'
import { useT, type Translate } from '../../i18n.ts'
import { ContextMenu, type MenuAnchor, type MenuEntry } from '../../ui/ContextMenu.tsx'
import { Icon } from '../../ui/icons.tsx'

type Listed = AppResult<'models.list'>

/** dsh 刚启动、清单还没读到时，菜单开着就隔这么久再问一次。 */
const RELOAD_MS = 1_000

const EFFORT_KEYS = {
  off: 'model.effort.off', minimal: 'model.effort.minimal', low: 'model.effort.low', medium: 'model.effort.medium',
  high: 'model.effort.high', xhigh: 'model.effort.xhigh', max: 'model.effort.max',
} as const
/** 档位名：认识的用界面的说法，不认识的照 dsh 给的写。 */
function effortName(t: Translate, effort: ModelEffort): string {
  return Object.hasOwn(EFFORT_KEYS, effort.id) ? t(EFFORT_KEYS[effort.id as keyof typeof EFFORT_KEYS]) : effort.name
}

/** 「自动」右边写的话。说话用「低」，没有这一档就用它最少的一档（llm/selection.ts）：写成实际会用的那档。 */
function autoHint(t: Translate, use: ModelUse, pick: ModelPick, efforts: readonly ModelEffort[]): string {
  if (use === 'gen') return t(pick.model === null ? 'model.effort.auto.dsh' : 'model.effort.auto.gen')
  const [least] = efforts
  return least === undefined || efforts.some(item => item.id === 'low') ? t('model.effort.auto.talk') : effortName(t, least)
}

/** 「推理强度」不是选项，也画上（看不见的）对勾占位，字和下面的选项对得齐。 */
const check = <Icon name="check" className="db-menu-check" />

function entriesOf(t: Translate, use: ModelUse, list: Listed, choose: (pick: ModelPick) => void): MenuEntry[] {
  const { options, fallback } = list, pick = list.picks[use]
  const current = optionOf(options, pick.model ?? fallback)
  const entries: MenuEntry[] = []
  if (current !== undefined && current.efforts.length > 0) {
    const effort = current.efforts.find(item => item.id === pick.effort)
    entries.push({
      key: 'effort',
      label: t('model.effort'),
      icon: check,
      hint: effort === undefined ? t('model.effort.auto') : effortName(t, effort),
      items: [
        { key: 'auto', label: t('model.effort.auto'), hint: autoHint(t, use, pick, current.efforts), checked: effort === undefined, onSelect: () => { choose({ ...pick, effort: null }) } },
        ...current.efforts.map(item => ({ key: `effort-${item.id}`, label: effortName(t, item), checked: item === effort, onSelect: () => { choose({ ...pick, effort: item.id }) } })),
      ],
    }, { separator: true })
  }
  const byDefault = optionOf(options, fallback)
  entries.push({
    key: 'follow',
    label: t('model.follow'),
    clipHint: true,
    ...(byDefault === undefined ? {} : { hint: labelOf(t, byDefault.name, twinSource(options, byDefault)) }),
    checked: pick.model === null,
    onSelect: () => { choose(pickModel(pick, null, list)) },
  })
  const groups = [...Map.groupBy(options ?? [], option => option.provider)].sort(([a], [b]) => sourceRank(a) - sourceRank(b))
  for (const [, group] of groups) {
    entries.push({ heading: group[0] === undefined ? '' : sourceName(t, group[0]) })
    for (const option of group) {
      // 关不掉思考的，说话时每句都要等它想完，选「不思考」也不行，先说一声
      const thinks = use === 'talk' && option.efforts.length > 0 && !option.efforts.some(item => item.id === 'off')
      // 同名的两项只靠上面的分组标题区分，读屏听不到标题：念的和悬停的都带上是哪一家
      const twin = twinSource(options, option), full = labelOf(t, option.name, twin)
      entries.push({
        key: `model-${option.provider}/${option.model}`,
        label: option.name,
        title: full,
        ...(twin === undefined ? {} : { ariaLabel: thinks ? t('common.withNote', { text: full, note: t('model.thinks') }) : full }),
        ...(thinks ? { hint: t('model.thinks') } : {}),
        checked: pick.model?.provider === option.provider && pick.model.model === option.model,
        onSelect: () => { choose(pickModel(pick, option, list)) },
      })
    }
  }
  if (options === null) entries.push({ note: t('model.loading') })
  else if (options.length === 0) entries.push({ note: t('model.empty') })
  entries.push({ note: t(`model.note.${use}`) })
  return entries
}

export interface ModelButtonProps {
  /** 用在哪：说话，还是复盘和规划。两处各记各的。 */
  use: ModelUse
  now: ModelNow
  /** 菜单关掉以后焦点去哪；不给就回到打开之前的地方。 */
  onClosed?: () => void
}

export function ModelButton({ use, now, onClosed }: ModelButtonProps): ReactElement {
  const t = useT()
  const root = useRef<HTMLSpanElement>(null), button = useRef<HTMLButtonElement>(null)
  const [menu, setMenu] = useState<{ anchor: MenuAnchor; list: Listed } | null>(null)
  const name = now.name === null ? t('ai.modelUnknown') : labelOf(t, now.name, now.source)
  const text = now.gone ? t('model.gone', { name }) : now.effort === null ? name : t('model.with', { name, effort: effortName(t, now.effort) })
  // 地方不够只截模型名：是哪一家、哪一档都在后面，截掉就又分不出来了
  const head = now.gone || now.name === null ? text : now.name
  const waiting = menu !== null && menu.list.options === null

  /** 换了清单就重新量一次按钮：菜单按新的高度再摆。 */
  const shown = (list: Listed): { anchor: MenuAnchor; list: Listed } | null => {
    const rect = button.current?.getBoundingClientRect()
    return rect === undefined ? null : { anchor: { rect }, list }
  }
  const open = async (): Promise<void> => {
    const list = await listModels()
    if (list !== null) setMenu(shown(list))
  }
  useEffect(() => {
    if (!waiting) return undefined
    const timer = setInterval(() => {
      // 菜单可能在问的时候关掉了，不能又弹出来；读不到就等下一次，不反复报错
      call('models.list', {}).then((list) => { if (list.options !== null) setMenu(was => (was === null ? null : shown(list))) }, () => {})
    }, RELOAD_MS)
    return () => { clearInterval(timer) }
  }, [waiting])

  const closed = useRef(onClosed)
  useLayoutEffect(() => { closed.current = onClosed })
  // 菜单开着时 dsh 断开，按钮连菜单一起拆掉：这时焦点还在里面，不交出去就掉到 body 上
  useLayoutEffect(() => () => { if (root.current?.contains(document.activeElement) === true) closed.current?.() }, [])

  return (
    <span ref={root} className="db-model">
      <button
        ref={button}
        type="button"
        className="db-model-btn"
        data-gone={now.gone ? '' : undefined}
        aria-haspopup="menu"
        aria-expanded={menu !== null}
        title={now.gone ? t('model.goneTip', { name }) : `${text}\n${t(`model.tip.${use}`)}`}
        onClick={() => {
          if (menu === null) { run(open()); return }
          // 焦点在菜单项上，输入框那一行又不让按钮抢焦点：和按 Esc 关一样，自己还回去
          setMenu(null)
          if (onClosed === undefined) button.current?.focus()
          else onClosed()
        }}
      >
        <span className="db-truncate">{head}</span>
        {head === text ? null : <span className="db-model-tail">{text.slice(head.length)}</span>}
        <Icon name="chevron-down" className="db-icon-12" />
      </button>
      {menu === null
        ? null
        : (
          <ContextMenu
            anchor={menu.anchor}
            alignStart
            triggerRef={button}
            label={t('model.menu')}
            items={entriesOf(t, use, menu.list, (pick) => { run(saveModel(use, pick)) })}
            onClose={() => { setMenu(null); onClosed?.() }}
          />
        )}
    </span>
  )
}
