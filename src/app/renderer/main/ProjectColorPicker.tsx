// 项目 12 色圆点色板（V0.1.1 方案 A）：用视觉隐藏的原生 radio 承载键盘方向键与读屏语义，界面呈现为紧凑的 6×2 圆点色板。
// 新建项目表单支持可选的「自动分配」胶囊；侧栏项目菜单和项目页标题色点浮层直接复用 ProjectColorSwatches 点选即生效。

import { useId, type ReactElement } from 'react'
import type { PROJECT_COLOR_COUNT } from '../../../shared/types.ts'
import { colorClass } from '../format.ts'
import { useT } from '../i18n.ts'
import { Icon } from '../ui/icons.tsx'

export const PROJECT_COLOR_KEYS = [
  'project.color.0', 'project.color.1', 'project.color.2', 'project.color.3', 'project.color.4', 'project.color.5',
  'project.color.6', 'project.color.7', 'project.color.8', 'project.color.9', 'project.color.10', 'project.color.11',
] as const satisfies readonly string[] & { length: typeof PROJECT_COLOR_COUNT }

export function ProjectColorSwatches({ color, onChange, automatic, disabled, autoFocusSelected }: {
  color: number | null
  onChange: (color: number | null) => void
  automatic?: boolean | undefined
  disabled?: boolean | undefined
  autoFocusSelected?: boolean | undefined
}): ReactElement {
  const t = useT()
  const group = useId()
  const selected = color === null ? null : colorClass(color)
  return (
    <div className="db-swatch-picker">
      {automatic === true ? (
        <label className={`db-swatch-auto${color === null ? ' db-swatch-auto-checked' : ''}`}>
          <input
            className="db-sr-only"
            type="radio"
            name={group}
            checked={color === null}
            disabled={disabled}
            onChange={() => {
              onChange(null)
            }}
          />
          <span className="db-swatch-auto-dot" aria-hidden="true" />
          <span>{t('project.color.auto')}</span>
          {color === null ? <Icon name="check" /> : null}
        </label>
      ) : null}
      <div className="db-swatch-grid">
        {PROJECT_COLOR_KEYS.map((key, index) => {
          const swatch = colorClass(index)
          const checked = selected === swatch
          const label = t(key)
          return (
            <label className="db-swatch-label" key={key} title={label}>
              <input
                className="db-sr-only"
                type="radio"
                name={group}
                checked={checked}
                disabled={disabled}
                data-autofocus={autoFocusSelected === true && checked ? '' : undefined}
                onChange={() => {
                  onChange(index)
                }}
              />
              <span className={`db-swatch-circle ${swatch}`} aria-hidden="true">
                {checked ? <Icon name="check" /> : null}
              </span>
              <span className="db-sr-only">{label}</span>
            </label>
          )
        })}
      </div>
    </div>
  )
}

export function ProjectColorPicker({ color, onChange, automatic, disabled }: {
  color: number | null
  onChange: (color: number | null) => void
  automatic?: boolean
  disabled?: boolean
}): ReactElement {
  const t = useT()
  return (
    <fieldset className="db-field" disabled={disabled}>
      <legend className="db-field-label">{t('project.color')}</legend>
      <ProjectColorSwatches
        color={color}
        onChange={onChange}
        automatic={automatic}
        disabled={disabled}
        autoFocusSelected={automatic !== true}
      />
    </fieldset>
  )
}
