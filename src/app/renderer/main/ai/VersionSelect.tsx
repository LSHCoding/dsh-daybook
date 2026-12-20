// 复盘、规划的版本切换（需求 V-04「旧版本保留，可切换查看」、P-02 修改要求再生成的新版本）：版本按钮 + 菜单列出各版本，新的在前；
// 选最新的一版记为 null（跟着最新的走，重新生成完成时自动换到新的一版）。
// 换版本期间页面留着正在显示的这一版（hooks.ts 的 useRetainedQuery），按钮一直是同一个元素，键盘焦点不丢：
// 页面要是整个换成「正在加载…」，焦点就丢到 body 上。
// 编辑框按版本挂载，换版本就没了：有未保存的改动时不跟着最新的走，也不能换版本（useVersionHold）。

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactElement } from 'react'
import type { Id } from '../../../../shared/types.ts'
import { dateTimeLabel } from '../../format.ts'
import { useT } from '../../i18n.ts'
import { ContextMenu, type MenuItem, type MenuRect } from '../../ui/ContextMenu.tsx'
import { Icon } from '../../ui/icons.tsx'
import { Tooltip } from '../../ui/Tooltip.tsx'
import { useController, useMain, useToday } from '../hooks.ts'

export interface VersionItem {
  id: Id
  versionNo: number
  generatedAt: number
}

export interface VersionSelectProps {
  versions: readonly VersionItem[]
  /** 正在显示的这一版。 */
  shown: Id
  /** 用户选的版本：null 是最新的一版。 */
  requested: Id | null
  /** 正在读（选的那一版还没显示出来时，页面先留着正在显示的这一版）。 */
  loading: boolean
  /** 有未保存的编辑：换版本编辑框就没了，保存或放弃之后才能换。 */
  locked: boolean
  /** 各版本里用户的编辑条数（菜单里最新的一项写「有 N 条编辑」）；不给就不写。 */
  editCounts?: Readonly<Record<Id, number>> | undefined
  onSelect: (id: Id | null) => void
}

/**
 * 版本按钮 + 菜单（spec 5.6）：按钮写「版本 2 / 2 · 12-08 22:44 ⌄」，菜单里新的在前、当前项打勾（menuitemradio）。
 * 按钮在换版本期间一直是同一个元素，键盘焦点不丢；有未保存的编辑时 aria-disabled 并写原因，点了只出提示。
 */
export function VersionSelect({ versions, shown, requested, loading, locked, editCounts, onSelect }: VersionSelectProps): ReactElement {
  const t = useT()
  const controller = useController()
  const tz = useMain(state => state.tz)
  const today = useToday()
  const button = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState<MenuRect | null>(null)
  const latest = versions.reduce((max, item) => Math.max(max, item.versionNo), 0)
  const wanted = requested ?? versions.find(item => item.versionNo === latest)?.id ?? shown
  // 在读选的那一版时按钮显示它；读到了、或者没读到（页面另外说明原因）时显示正在显示的这一版，和下面的内容一致。
  const switching = loading && wanted !== shown
  const current = versions.find(item => item.id === (switching ? wanted : shown))
  const text = current === undefined
    ? t('review.version')
    : t('review.versionOption', { no: current.versionNo, total: latest, time: dateTimeLabel(current.generatedAt, tz, today) })
  const sorted = [...versions].sort((a, b) => b.versionNo - a.versionNo)
  const reason = t('review.versionLockedLabel')
  return (
    <>
      <Tooltip text={locked ? reason : t('review.versionMenu')}>
        <button
          ref={button}
          type="button"
          className="db-btn db-btn-quiet"
          aria-haspopup="menu"
          aria-expanded={open !== null}
          aria-disabled={locked ? true : undefined}
          aria-label={t('review.versionButtonLabel', { text: locked ? `${text}（${reason}）` : text })}
          onClick={() => {
            if (locked) {
              controller.toast(reason)
              return
            }
            setOpen(open === null ? button.current?.getBoundingClientRect() ?? null : null)
          }}
        >
          {locked ? <Icon name="lock" className="db-icon-12" /> : null}
          {text}
          <Icon name="chevron-down" className="db-icon-12" />
        </button>
      </Tooltip>
      {/* 放在按钮外面：放在里面会算进按钮的名字。 */}
      {switching ? <span className="db-muted" data-testid="version-loading">{t('common.loading')}</span> : null}
      {open === null
        ? null
        : (
          <ContextMenu
            anchor={{ rect: open }}
            label={t('review.versionMenu')}
            triggerRef={button}
            minWidth={260}
            onClose={() => {
              setOpen(null)
            }}
            items={sorted.map((item): MenuItem => {
              const count = editCounts?.[item.id] ?? 0
              let hint: string | undefined
              if (item.versionNo === latest) hint = count > 0 ? t('review.versionLatestEdited', { count }) : t('review.versionLatest')
              return {
                key: item.id,
                label: t('review.versionItem', { no: item.versionNo, time: dateTimeLabel(item.generatedAt, tz, today) }),
                role: 'menuitemradio',
                checked: item.id === (switching ? wanted : shown),
                hint,
                onSelect: () => {
                  onSelect(item.versionNo === latest ? null : item.id)
                },
              }
            })}
          />
        )}
    </>
  )
}

/** useVersionHold 要读的那部分详情：复盘和规划的详情都有。 */
interface VersionedDetail {
  version: { id: Id; versionNo: number }
  versions: readonly VersionItem[]
}

export type ReportDirty = (key: string, dirty: boolean) => void

export interface VersionHold {
  /** 有改动没保存的编辑框。 */
  dirty: boolean
  /** 新版本是在编辑时生成的、还没换上去：用户切到最新的一版时结束（保存、放弃之后也还在，靠下拉框切过去）。 */
  held: boolean
  /** 编辑框报告自己有没有未保存的改动，见 useDirtyReport。 */
  report: ReportDirty
  /**
   * 所有「换版本」的入口（版本菜单、旧版本提示里的「看最新版」）都经它：有未保存的编辑时不换，只出提示，编辑框和文字保留；
   * 否则调 apply。锁只放在版本按钮上拦不住提示条上的按钮，那一点编辑框随版本重新挂载，打的字就没了。
   */
  requestVersion: (next: Id | null, apply: (next: Id | null) => void) => void
}

/**
 * 复盘页、规划页跟着最新版本走，但不能盖掉用户正在改的内容：
 * - 没有未保存的编辑时和原来一样，版本数变多（重新生成完成）就回到最新的一版，打开着但没改过的编辑框随版本关闭；
 * - 有未保存的编辑时把 versionId 固定到正在显示的这一版。要在新版本到来之前就固定：查询参数是「最新」的话，
 *   新版本一读到页面内容就换了，等发现版本数变多再改已经晚了，编辑框和文字都没了；
 * - 新版本在编辑期间到达时不跳转，记下 held，页面写明；完成的任务也不记为看过（用户还没看到，总控经 setVersionHold 知道），
 *   保存或放弃之后留在这一版，用户自己用下拉框切到最新的一版时才算看到。
 * 上报、固定、发现新版本都用 layout effect，和这次输入在同一轮里同步做完。passive effect 排在之后的任务里，
 * 第一次输入（或一次粘贴）之后「最新」的读取回包只要先到，页面就换成新版本，这次输入连同编辑框一起没了。
 */
export function useVersionHold(
  kind: 'review' | 'plan',
  id: Id,
  detail: VersionedDetail | null,
  requested: Id | null,
  setVersionId: (id: Id | null) => void,
): VersionHold {
  const controller = useController()
  const t = useT()
  const [dirtyKeys, setDirtyKeys] = useState<ReadonlySet<string>>(() => new Set())
  const [held, setHeld] = useState(false)
  const dirty = dirtyKeys.size > 0
  const shown = detail?.version.id ?? null
  const count = detail?.versions.length ?? null
  const atLatest = detail !== null && detail.version.versionNo === detail.versions.reduce((max, item) => Math.max(max, item.versionNo), 0)
  const lastCount = useRef<number | null>(null)

  const report = useCallback<ReportDirty>((key, value) => {
    setDirtyKeys((prev) => {
      if (prev.has(key) === value) return prev
      const next = new Set(prev)
      if (value) next.add(key)
      else next.delete(key)
      return next
    })
  }, [])

  useLayoutEffect(() => {
    if (!dirty || shown === null) return
    // 要的是最新的、显示的还是旧的（跳到最新的读取还在路上）时开始改：这次跳转作废，用户没看到新版本，和编辑期间到达的一样写明。
    if (requested === null && !atLatest) setHeld(true)
    setVersionId(shown)
    // requested、atLatest 只在开始固定的这一刻看一次：固定之后 requested 就是这一版。
  }, [dirty, shown, setVersionId])

  useLayoutEffect(() => {
    if (!dirty) return undefined
    controller.setVersionHold({ kind, id })
    return () => {
      controller.setVersionHold(null)
    }
  }, [controller, dirty, kind, id])

  useLayoutEffect(() => {
    if (count === null) return
    if (lastCount.current !== null && count > lastCount.current) {
      if (dirty) setHeld(true)
      else setVersionId(null)
    }
    lastCount.current = count
  }, [count, dirty, setVersionId])

  useEffect(() => {
    if (held && atLatest) setHeld(false)
  }, [held, atLatest])

  const requestVersion = useCallback<VersionHold['requestVersion']>((next, apply) => {
    if (dirty) {
      controller.toast(t('review.versionLockedLabel'))
      return
    }
    apply(next)
  }, [controller, dirty, t])

  return { dirty, held: held && !atLatest, report, requestVersion }
}

/**
 * 编辑框报告有没有未保存的改动：有改动时报告，改回去、保存、放弃、卸载时撤销。key 是这一版里的条目。
 * 用 layout effect：第一次输入的这次提交里就报告到页面，固定才赶得在新版本的读取回包之前（useVersionHold）。
 */
export function useDirtyReport(key: string, dirty: boolean, report: ReportDirty): void {
  useLayoutEffect(() => {
    if (!dirty) return undefined
    report(key, true)
    return () => {
      report(key, false)
    }
  }, [key, dirty, report])
}
