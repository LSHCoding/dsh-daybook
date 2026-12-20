// 项目 12 色色块（V0.1.2 spec 5.10）：6 × 2 的 .db-swatch，role=radio 的按钮组成一个 radiogroup，选中带勾，色名做读屏名和悬停提示。
// 新建项目表单有可选的「自动分配」胶囊（.db-projects-auto），和色块在同一个单选组里；项目页标题色点浮层复用 ProjectColorSwatches 点选即生效。
// 键盘：一个 Tab 停点（选中的那一个）；←→ 前后移动，↑↓ 换行（6 列）；selectOnMove 时移动即选定（新建项目表单），否则回车 / 空格才选定（浮层）。

import { useId, type KeyboardEvent, type ReactElement } from 'react'
import type { PROJECT_COLOR_COUNT } from '../../../shared/types.ts'
import { isComposingKey } from '../appearance.ts'
import { colorClass } from '../format.ts'
import { useT } from '../i18n.ts'
import { Icon } from '../ui/icons.tsx'
import { Tooltip } from '../ui/Tooltip.tsx'

export const PROJECT_COLOR_KEYS = [
  'project.color.0', 'project.color.1', 'project.color.2', 'project.color.3', 'project.color.4', 'project.color.5',
  'project.color.6', 'project.color.7', 'project.color.8', 'project.color.9', 'project.color.10', 'project.color.11',
] as const satisfies readonly string[] & { length: typeof PROJECT_COLOR_COUNT }

const COLUMNS = 6

export function ProjectColorSwatches({ color, onChange, automatic, disabled, autoFocusSelected, selectOnMove = false, label }: {
  color: number | null
  onChange: (color: number | null) => void
  automatic?: boolean | undefined
  disabled?: boolean | undefined
  autoFocusSelected?: boolean | undefined
  /** 方向键移动即选定（新建项目表单）；默认只移动焦点。 */
  selectOnMove?: boolean | undefined
  /** 单选组的读屏名；默认「项目颜色」。 */
  label?: string | undefined
}): ReactElement {
  const t = useT()
  const group = useId()
  // 自动分配排在最前，下标 -1；Tab 停点是选中的那一个（没有选中色块时是第一块）。
  const stop = color === null ? (automatic === true ? -1 : 0) : color

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (isComposingKey(event.nativeEvent) || disabled === true) return
    const target = event.target
    if (!(target instanceof HTMLElement) || target.getAttribute('role') !== 'radio') return
    const current = Number(target.dataset.index)
    let next = current
    if (event.key === 'ArrowRight') next = current + 1
    else if (event.key === 'ArrowLeft') next = current - 1
    else if (event.key === 'ArrowDown') next = current < 0 ? current : current + COLUMNS
    else if (event.key === 'ArrowUp') next = current < 0 ? current : current - COLUMNS
    else return
    event.preventDefault()
    const lowest = automatic === true ? -1 : 0
    if (next < lowest || next >= PROJECT_COLOR_KEYS.length) return
    event.currentTarget.querySelector<HTMLElement>(`[data-index="${next}"]`)?.focus()
    if (selectOnMove) onChange(next < 0 ? null : next)
  }

  return (
    <div className="db-projects-colors" role="radiogroup" aria-label={label ?? t('project.color')} onKeyDown={onKeyDown}>
      {automatic === true
        ? (
          <button
            type="button"
            className="db-projects-auto"
            role="radio"
            aria-checked={color === null}
            tabIndex={stop === -1 ? 0 : -1}
            data-index={-1}
            disabled={disabled}
            onClick={() => {
              onChange(null)
            }}
          >
            <span className="db-projects-auto-ring" aria-hidden="true" />
            <span>{t('project.color.auto')}</span>
            {color === null ? <Icon name="check" className="db-icon-12" /> : null}
          </button>
        )
        : null}
      <div className="db-menu-swatches db-projects-np-swatches" id={group}>
        {PROJECT_COLOR_KEYS.map((key, index) => {
          const checked = color === index
          const name = t(key)
          return (
            <Tooltip key={key} text={name}>
              <button
                type="button"
                className={`db-swatch ${colorClass(index)}`}
                role="radio"
                aria-checked={checked}
                aria-label={name}
                tabIndex={stop === index ? 0 : -1}
                data-index={index}
                disabled={disabled}
                {...(autoFocusSelected === true && stop === index ? { 'data-autofocus': '' } : {})}
                onClick={() => {
                  onChange(index)
                }}
              >
                {checked ? <Icon name="check" className="db-icon-12" /> : null}
              </button>
            </Tooltip>
          )
        })}
      </div>
    </div>
  )
}

export function ProjectColorPicker({ color, onChange, automatic, disabled, hint }: {
  color: number | null
  onChange: (color: number | null) => void
  automatic?: boolean
  disabled?: boolean
  /** 色块下面的一行说明（自动分配时写这次轮到的颜色）。 */
  hint?: string | undefined
}): ReactElement {
  const t = useT()
  return (
    <div className="db-field">
      <span className="db-field-label">{t('projects.np.color')}</span>
      <ProjectColorSwatches
        color={color}
        onChange={onChange}
        automatic={automatic}
        disabled={disabled}
        autoFocusSelected={automatic !== true}
        selectOnMove
      />
      {hint === undefined || hint === '' ? null : <span className="db-field-hint">{hint}</span>}
    </div>
  )
}
