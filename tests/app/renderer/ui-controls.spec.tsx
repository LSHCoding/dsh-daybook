// @vitest-environment jsdom

// V0.1.2 的表单类共用控件（src/app/renderer/ui/）：键盘和选中这些关键交互。

import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { useState, type ReactElement } from 'react'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { LocalDate } from '../../../src/shared/types.ts'
import { Checkbox } from '../../../src/app/renderer/ui/Checkbox.tsx'
import { ChoiceList } from '../../../src/app/renderer/ui/ChoiceList.tsx'
import { Chooser } from '../../../src/app/renderer/ui/Chooser.tsx'
import { DateField } from '../../../src/app/renderer/ui/DatePopover.tsx'
import { dateRangeText, DateRangePopover, type DateRange } from '../../../src/app/renderer/ui/DateRangePopover.tsx'
import { Segmented } from '../../../src/app/renderer/ui/Segmented.tsx'
import { SelectButton } from '../../../src/app/renderer/ui/SelectButton.tsx'
import { Switch } from '../../../src/app/renderer/ui/Switch.tsx'
import { parseTimeInput, TimeField } from '../../../src/app/renderer/ui/TimeField.tsx'
import { tUi, type UiKey } from '../../../src/shared/i18n/ui.ts'
import { installDomStubs } from './helpers.tsx'

beforeAll(installDomStubs)
afterEach(cleanup)

const TODAY: LocalDate = '2026-12-10'

describe('Segmented', () => {
  function Harness({ mode }: { mode: 'buttons' | 'tabs' | 'radio' }): ReactElement {
    const [value, setValue] = useState<'week' | 'month' | 'year'>('week')
    return (
      <Segmented
        label="视图"
        mode={mode}
        value={value}
        onChange={setValue}
        items={[{ value: 'week', label: '周' }, { value: 'month', label: '月' }, { value: 'year', label: '年' }]}
      />
    )
  }

  it('单选写法：一个 Tab 停点，方向键换一段并立即生效，Home / End 到头尾', () => {
    render(<Harness mode="radio" />)
    const group = screen.getByRole('radiogroup', { name: '视图' })
    const radios = within(group).getAllByRole('radio')
    expect(radios.map(radio => radio.tabIndex)).toEqual([0, -1, -1])
    radios[0]?.focus()
    fireEvent.keyDown(radios[0] as HTMLElement, { key: 'ArrowRight' })
    expect(screen.getByRole('radio', { name: '月' }).getAttribute('aria-checked')).toBe('true')
    expect(document.activeElement).toBe(screen.getByRole('radio', { name: '月' }))
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'End' })
    expect(screen.getByRole('radio', { name: '年' }).getAttribute('aria-checked')).toBe('true')
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'ArrowDown' })
    expect(screen.getByRole('radio', { name: '周' }).getAttribute('aria-checked')).toBe('true')
  })

  it('tablist 写法用 aria-selected，←→ 切换；按钮组写法用 aria-pressed、点了切换', () => {
    const { unmount } = render(<Harness mode="tabs" />)
    fireEvent.keyDown(screen.getByRole('tab', { name: '周' }), { key: 'ArrowLeft' })
    expect(screen.getByRole('tab', { name: '年' }).getAttribute('aria-selected')).toBe('true')
    unmount()
    render(<Harness mode="buttons" />)
    fireEvent.click(screen.getByRole('button', { name: '月' }))
    expect(screen.getByRole('button', { name: '月' }).getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByRole('button', { name: '周' }).getAttribute('aria-pressed')).toBe('false')
  })
})

describe('Checkbox、Switch', () => {
  it('复选框是 role=checkbox，点了切换；半选时点了变成选中；放在 label 里点文字也切换', () => {
    function Harness(): ReactElement {
      const [checked, setChecked] = useState(false)
      const [mixed, setMixed] = useState(true)
      return (
        <>
          <label>
            <Checkbox checked={checked} onChange={setChecked} />
            含已归档
          </label>
          <Checkbox
            label="全选"
            checked={false}
            mixed={mixed}
            onChange={(next) => {
              setMixed(!next)
            }}
          />
        </>
      )
    }
    render(<Harness />)
    const box = screen.getByRole('checkbox', { name: '含已归档' })
    expect(box.getAttribute('aria-checked')).toBe('false')
    fireEvent.click(box)
    expect(box.getAttribute('aria-checked')).toBe('true')
    fireEvent.click(screen.getByText('含已归档'))
    expect(box.getAttribute('aria-checked')).toBe('false')
    const all = screen.getByRole('checkbox', { name: '全选' })
    expect(all.getAttribute('aria-checked')).toBe('mixed')
    fireEvent.click(all)
    expect(all.getAttribute('aria-checked')).toBe('false')
  })

  it('开关是 role=switch，点了切换', () => {
    const onChange = vi.fn<(checked: boolean) => void>()
    render(<Switch label="开机时启动" checked={false} onChange={onChange} />)
    fireEvent.click(screen.getByRole('switch', { name: '开机时启动' }))
    expect(onChange).toHaveBeenCalledWith(true)
  })
})

describe('ChoiceList', () => {
  it('单选卡片：一个 Tab 停点，方向键换一张并选中；选中项的附加控件画在整组下面', () => {
    function Harness(): ReactElement {
      const [value, setValue] = useState<'now' | 'manual'>('now')
      return (
        <ChoiceList
          label="怎么结束"
          value={value}
          onChange={setValue}
          items={[
            { value: 'now', title: '按现在结束', sub: '记到 22:58' },
            { value: 'manual', title: '手动填写结束时间', extra: <span>结束于</span> },
          ]}
        />
      )
    }
    render(<Harness />)
    const group = screen.getByRole('radiogroup', { name: '怎么结束' })
    const first = within(group).getByRole('radio', { name: /按现在结束/ })
    expect(first.getAttribute('aria-checked')).toBe('true')
    expect(within(group).getAllByRole('radio').map(radio => radio.tabIndex)).toEqual([0, -1])
    expect(screen.queryByText('结束于')).toBeNull()
    fireEvent.keyDown(first, { key: 'ArrowDown' })
    const second = within(group).getByRole('radio', { name: /手动填写/ })
    expect(second.getAttribute('aria-checked')).toBe('true')
    expect(document.activeElement).toBe(second)
    expect(group.contains(screen.getByText('结束于'))).toBe(false)
  })
})

describe('Chooser', () => {
  it('焦点留在搜索框，↑↓ 只移高亮并首尾循环，键入后回到第一项，回车选高亮项；没有匹配时回车不做事', () => {
    const onChoose = vi.fn()
    render(
      <Chooser
        label="项目"
        placeholder="搜索项目"
        empty="没有匹配的项目"
        current="b"
        onChoose={onChoose}
        options={[{ value: 'a', label: '方案验证' }, { value: 'b', label: '论文写作' }, { value: 'c', label: '论文投稿' }]}
      />,
    )
    const search = screen.getByRole('combobox', { name: '搜索项目' })
    const selected = (): string[] => screen.getAllByRole('option').filter(option => option.getAttribute('aria-selected') === 'true').map(option => option.textContent)
    expect(selected()).toEqual(['论文写作'])
    fireEvent.keyDown(search, { key: 'ArrowDown' })
    fireEvent.keyDown(search, { key: 'ArrowDown' })
    expect(selected()).toEqual(['方案验证'])
    expect(onChoose).not.toHaveBeenCalled()
    fireEvent.change(search, { target: { value: '论文' } })
    expect(selected()).toEqual(['论文写作'])
    fireEvent.keyDown(search, { key: 'ArrowUp' })
    fireEvent.keyDown(search, { key: 'Enter' })
    expect(onChoose).toHaveBeenCalledWith(expect.objectContaining({ value: 'c' }))
    fireEvent.change(search, { target: { value: 'zzz' } })
    expect(screen.getByText('没有匹配的项目')).toBeTruthy()
    fireEvent.keyDown(search, { key: 'Enter' })
    expect(onChoose).toHaveBeenCalledTimes(1)
  })
})

describe('SelectButton', () => {
  function Harness({ onChange }: { onChange: (value: string) => void }): ReactElement {
    const [value, setValue] = useState('v2')
    return (
      <SelectButton
        label="版本"
        value={value}
        onChange={(next) => {
          setValue(next)
          onChange(next)
        }}
        options={[{ value: 'v1', label: '第 1 版' }, { value: 'v2', label: '第 2 版' }, { value: 'v3', label: '第 3 版' }]}
      />
    )
  }

  it('role=combobox、读屏名是字段名；打开时焦点在当前项，方向键只移焦点，回车才选，选完焦点回按钮', () => {
    const onChange = vi.fn<(value: string) => void>()
    render(<Harness onChange={onChange} />)
    const button = screen.getByRole('combobox', { name: '版本' })
    expect(button.textContent).toBe('第 2 版')
    fireEvent.click(button)
    expect(button.getAttribute('aria-expanded')).toBe('true')
    const current = screen.getByRole('option', { name: '第 2 版' })
    expect(current.getAttribute('aria-selected')).toBe('true')
    expect(document.activeElement).toBe(current)
    fireEvent.keyDown(current, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(screen.getByRole('option', { name: '第 3 版' }))
    expect(onChange).not.toHaveBeenCalled()
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'Enter' })
    expect(onChange).toHaveBeenCalledWith('v3')
    expect(screen.queryByRole('listbox')).toBeNull()
    expect(document.activeElement).toBe(button)
    expect(button.textContent).toBe('第 3 版')
  })

  it('关着时按 ↓ 打开；Esc 关闭、焦点回按钮', () => {
    render(<Harness onChange={() => {}} />)
    const button = screen.getByRole('combobox', { name: '版本' })
    button.focus()
    fireEvent.keyDown(button, { key: 'ArrowDown' })
    expect(screen.getByRole('listbox', { name: '版本' })).toBeTruthy()
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'Escape' })
    expect(screen.queryByRole('listbox')).toBeNull()
    expect(document.activeElement).toBe(button)
  })
})

describe('TimeField', () => {
  const zh = (key: UiKey, vars?: Record<string, string>): string => tUi('zh', key, vars)

  it('认 930、9:30、9.30、21、全角，结束认 24:00；分钟一位、超范围、开始写 24:00 都报原因', () => {
    const ok = (raw: string, end = false): number | null => {
      const result = parseTimeInput(raw, { end })
      return result.ok ? result.minutes : null
    }
    expect([ok('930'), ok('0930'), ok('9:30'), ok('9.30'), ok('９：３０'), ok('21'), ok('2130')]).toEqual([570, 570, 570, 570, 570, 1260, 1290])
    expect([ok('24', true), ok('2400', true), ok('24:00', true)]).toEqual([1440, 1440, 1440])
    const error = (raw: string, options = {}): string | null => {
      const result = parseTimeInput(raw, options)
      return result.ok ? null : tUi('zh', result.key, result.vars)
    }
    expect(error('')).toBe(zh('ctl.time.error.empty'))
    expect(error('abc')).toBe('看不懂「abc」，可以写 930、9:30、9.30 或 21')
    expect(error('9.5')).toBe(zh('ctl.time.error.minuteDigits'))
    expect(error('9:75')).toBe(zh('ctl.time.error.minuteRange'))
    expect(error('25')).toBe(zh('ctl.time.error.hourRange'))
    expect(error('25', { end: true })).toBe(zh('ctl.time.error.hourRangeEnd'))
    expect(error('24:00')).toBe(zh('ctl.time.error.startMidnight'))
    expect(error('22:00', { min: '22:16', max: '22:58' })).toBe('要在 22:16–22:58 之间')
  })

  function Pair({ onEnd, onError }: { onEnd?: (value: string) => void; onError?: (error: string | null) => void }): ReactElement {
    const [start, setStart] = useState('14:00')
    const [end, setEnd] = useState('16:00')
    return (
      <>
        <TimeField label="开始" value={start} onChange={setStart} />
        <TimeField
          label="结束"
          end
          value={end}
          startValue={start}
          onChange={(value) => {
            setEnd(value)
            onEnd?.(value)
          }}
          {...(onError === undefined ? {} : { onErrorChange: onError })}
        />
        <button type="button">添加</button>
      </>
    )
  }

  it('键入后回车生效并规范成 HH:MM；结束写 24 存成 00:00、显示 24:00', () => {
    const onEnd = vi.fn<(value: string) => void>()
    render(<Pair onEnd={onEnd} />)
    const start = screen.getByRole('combobox', { name: '开始 14:00' })
    fireEvent.change(start, { target: { value: '930' } })
    fireEvent.keyDown(start, { key: 'Enter' })
    expect(start.getAttribute('aria-label')).toBe('开始 09:30')
    expect((start as HTMLInputElement).value).toBe('09:30')
    const end = screen.getByRole('combobox', { name: '结束 16:00' })
    fireEvent.change(end, { target: { value: '24' } })
    fireEvent.blur(end)
    expect(onEnd).toHaveBeenLastCalledWith('00:00')
    expect((end as HTMLInputElement).value).toBe('24:00')
  })

  it('解析不了时不改值，标红写原因（aria-invalid + aria-describedby）；结束等于开始也是错误', () => {
    const onEnd = vi.fn<(value: string) => void>()
    const onError = vi.fn<(error: string | null) => void>()
    render(<Pair onEnd={onEnd} onError={onError} />)
    const end = screen.getByRole('combobox', { name: '结束 16:00' })
    fireEvent.change(end, { target: { value: '14' } })
    fireEvent.blur(end)
    expect(onEnd).not.toHaveBeenCalled()
    expect(end.getAttribute('aria-invalid')).toBe('true')
    const reason = document.getElementById(end.getAttribute('aria-describedby') ?? '')
    expect(reason?.textContent).toBe(zh('ctl.time.error.sameAsStart'))
    expect(end.closest('.db-timefield')?.hasAttribute('data-invalid')).toBe(true)
    expect(onError).toHaveBeenLastCalledWith(zh('ctl.time.error.sameAsStart'))
    fireEvent.change(end, { target: { value: '17:15' } })
    fireEvent.keyDown(end, { key: 'Enter' })
    expect(end.getAttribute('aria-invalid')).toBeNull()
    expect(onError).toHaveBeenLastCalledWith(null)
    expect(onEnd).toHaveBeenLastCalledWith('17:15')
  })

  it('↓ 打开列表、焦点在当前值那一项；↑↓ 移动、回车选定并回到输入框；Esc 只关列表；点进输入框打开时焦点留在输入框', () => {
    render(<Pair />)
    const end = screen.getByRole('combobox', { name: '结束 16:00' })
    end.focus()
    fireEvent.keyDown(end, { key: 'ArrowDown' })
    const list = screen.getByRole('listbox', { name: '结束' })
    const current = within(list).getByRole('option', { name: /^16:00/ })
    expect(current.getAttribute('aria-selected')).toBe('true')
    expect(document.activeElement).toBe(current)
    // 结束时刻从开始之后列起，写时长，末项是「24:00 当天结束」。
    const options = within(list).getAllByRole('option')
    expect(options[0]?.textContent).toBe('14:1515 分')
    expect(options.at(-1)?.textContent).toBe(`24:00${zh('ctl.time.endOfDay')}`)
    fireEvent.keyDown(current, { key: 'ArrowDown' })
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'Enter' })
    expect((end as HTMLInputElement).value).toBe('16:15')
    expect(screen.queryByRole('listbox')).toBeNull()
    expect(document.activeElement).toBe(end)

    fireEvent.keyDown(end, { key: 'ArrowDown' })
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'Escape' })
    expect(screen.queryByRole('listbox')).toBeNull()
    expect(document.activeElement).toBe(end)

    const start = screen.getByRole('combobox', { name: '开始 14:00' })
    start.focus()
    fireEvent.click(start)
    expect(screen.getByRole('listbox', { name: '开始' })).toBeTruthy()
    expect(document.activeElement).toBe(start)
    expect(start.getAttribute('aria-expanded')).toBe('true')
  })
})

describe('DateField、DatePopover', () => {
  function Harness({ min }: { min?: LocalDate }): ReactElement {
    const [value, setValue] = useState<LocalDate | null>('2026-12-10')
    return <DateField label="日期" value={value} onChange={setValue} today={TODAY} clearLabel={null} {...(min === undefined ? {} : { min })} />
  }

  it('点一天写进去并关浮层、焦点回按钮；方向键在月历里移动', () => {
    render(<Harness />)
    const button = screen.getByRole('combobox', { name: '日期' })
    fireEvent.click(button)
    const grid = screen.getByRole('grid', { name: '2026 年 12 月' })
    const selected = within(grid).getByRole('button', { name: '12 月 10 日' })
    expect(selected.getAttribute('aria-selected')).toBe('true')
    expect(selected.tabIndex).toBe(0)
    act(() => {
      selected.focus()
    })
    fireEvent.keyDown(selected, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(within(grid).getByRole('button', { name: '12 月 17 日' }))
    fireEvent.click(document.activeElement as HTMLElement)
    expect(screen.queryByRole('grid')).toBeNull()
    expect(document.activeElement).toBe(button)
    expect(button.textContent).toContain('12-17')
  })

  it('min 之前的日子 aria-disabled、点了不选，快捷项也按它过滤', () => {
    render(<Harness min="2026-12-11" />)
    fireEvent.click(screen.getByRole('combobox', { name: '日期' }))
    const dialog = screen.getByRole('dialog', { name: '日期' })
    expect(within(dialog).queryByRole('button', { name: /今天/ })).toBeNull()
    const past = within(dialog).getByRole('button', { name: '12 月 9 日' })
    expect(past.getAttribute('aria-disabled')).toBe('true')
    fireEvent.click(past)
    expect(screen.getByRole('dialog', { name: '日期' })).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: /明天/ }))
    expect(screen.getByRole('combobox', { name: '日期' }).textContent).toContain('12-11')
  })
})

describe('DateRangePopover', () => {
  function Harness({ initial }: { initial: DateRange }): ReactElement {
    const [range, setRange] = useState<DateRange>(initial)
    const [open, setOpen] = useState(false)
    const t = (key: UiKey, vars?: Record<string, string | number>): string => tUi('zh', key, vars)
    return (
      <DateRangePopover
        open={open}
        onClose={() => {
          setOpen(false)
        }}
        from={range.from}
        to={range.to}
        onChange={setRange}
        today={TODAY}
        note="按记录的日期过滤"
        quick={[
          { key: 'any', label: '不限', from: null, to: null },
          { key: 'today', label: '今天', from: TODAY, to: TODAY },
          { key: '7d', label: '最近 7 天', from: '2026-12-04', to: TODAY },
        ]}
        trigger={(
          <button
            type="button"
            aria-expanded={open}
            onClick={() => {
              setOpen(was => !was)
            }}
          >
            {`日期 ${dateRangeText(t, range)}`}
          </button>
        )}
      />
    )
  }

  it('快捷项是 listbox 里的 option：焦点落在当前项，↑↓ 移动，回车选了写好起止、关浮层、焦点回触发控件', () => {
    render(<Harness initial={{ from: TODAY, to: TODAY }} />)
    const trigger = screen.getByRole('button', { name: '日期 12-10 – 12-10' })
    fireEvent.click(trigger)
    const today = screen.getByRole('option', { name: '今天' })
    expect(today.getAttribute('aria-selected')).toBe('true')
    expect(document.activeElement).toBe(today)
    fireEvent.keyDown(today, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(screen.getByRole('option', { name: '最近 7 天' }))
    fireEvent.click(document.activeElement as HTMLElement)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(trigger.textContent).toBe('日期 12-04 – 12-10')
    expect(document.activeElement).toBe(trigger)
  })

  it('自定义：点「从」才展开月历，晚于「到」的日子不可选；选一天写进那一端、收起月历、焦点回那个按钮', () => {
    render(<Harness initial={{ from: '2026-12-04', to: TODAY }} />)
    fireEvent.click(screen.getByRole('button', { name: '日期 12-04 – 12-10' }))
    expect(screen.queryByRole('grid')).toBeNull()
    expect(screen.getByText('按记录的日期过滤')).toBeTruthy()
    const from = screen.getByRole('combobox', { name: '从：12-04' })
    fireEvent.click(from)
    expect(from.getAttribute('aria-expanded')).toBe('true')
    const grid = screen.getByRole('grid')
    expect(document.activeElement).toBe(within(grid).getByRole('button', { name: '12 月 4 日' }))
    expect(within(grid).getByRole('button', { name: '12 月 11 日' }).getAttribute('aria-disabled')).toBe('true')
    expect(within(grid).getByRole('button', { name: '12 月 10 日' }).hasAttribute('data-range-end')).toBe(true)
    fireEvent.click(within(grid).getByRole('button', { name: '12 月 11 日' }))
    expect(screen.getByRole('grid')).toBeTruthy()
    fireEvent.click(within(grid).getByRole('button', { name: '12 月 1 日' }))
    expect(screen.queryByRole('grid')).toBeNull()
    const updated = screen.getByRole('combobox', { name: '从：12-01' })
    expect(document.activeElement).toBe(updated)
    expect(screen.getByRole('dialog', { name: '日期范围' })).toBeTruthy()
  })
})
