import { useId, type ReactElement } from 'react'
import type { PROJECT_COLOR_COUNT } from '../../../shared/types.ts'
import { colorClass } from '../format.ts'
import { useT } from '../i18n.ts'

const COLORS = [
  'project.color.0', 'project.color.1', 'project.color.2', 'project.color.3', 'project.color.4', 'project.color.5',
  'project.color.6', 'project.color.7', 'project.color.8', 'project.color.9', 'project.color.10', 'project.color.11',
] as const satisfies readonly string[] & { length: typeof PROJECT_COLOR_COUNT }

export function ProjectColorPicker({ color, onChange, automatic, disabled }: {
  color: number | null
  onChange: (color: number | null) => void
  automatic?: boolean
  disabled?: boolean
}): ReactElement {
  const t = useT()
  const group = useId()
  const selected = colorClass(color)
  return (
    <fieldset className="db-field" disabled={disabled}>
      <legend className="db-field-label">{t('project.color')}</legend>
      <div className="db-project-colors">
        {automatic === true ? (
          <label className="db-project-color db-project-color-auto">
            <input type="radio" name={group} checked={color === null} onChange={() => {
              onChange(null)
            }} />
            {t('project.color.auto')}
          </label>
        ) : null}
        {COLORS.map((key, index) => {
          const swatch = colorClass(index)
          const checked = selected === swatch
          return (
            <label className="db-project-color" key={key}>
              <input
                type="radio"
                name={group}
                checked={checked}
                data-autofocus={automatic !== true && checked ? '' : undefined}
                onChange={() => {
                  onChange(index)
                }}
              />
              <span className={`db-dot ${swatch}`} aria-hidden="true" />
              {t(key)}
            </label>
          )
        })}
      </div>
    </fieldset>
  )
}
