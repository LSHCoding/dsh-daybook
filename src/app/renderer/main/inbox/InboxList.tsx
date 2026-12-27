// 收件箱的记录列表（V0.1.2 inbox 组 L1～L19、N2～N7）：可多选的行，批量条（全选、删除、指定归属），行菜单，拖到侧栏项目上。
// 选择：单击只选这一条，⌘ 点击追加 / 取消，⇧ 点击连选，勾选框单击是累加；键盘空格、⇧↑↓、⌘A、Esc（ui/use-list-selection.ts）。
// 整个列表一个 Tab 停点（roving，↑↓ Home End 移动）；行里的勾选框、工具按钮、来源链接都是 tabIndex=-1。
// 处理掉几行（指定、删除、拖走）以后，焦点交给同位置的下一行，没有下一行给上一行；列表空了由页面把焦点给页标题。

import { useEffect, useLayoutEffect, useMemo, useRef, useState, type DragEvent, type KeyboardEvent, type MouseEvent as ReactMouseEvent, type ReactElement } from 'react'
import { createPortal } from 'react-dom'
import { sourceKindName } from '../../../../shared/i18n/common.ts'
import type { EntryView, Id } from '../../../../shared/types.ts'
import { showTalk, useSaidIds } from '../../agent/client.ts'
import { EntryOrigin } from '../../agent/Things.tsx'
import { run } from '../../api.ts'
import { isComposingKey } from '../../appearance.ts'
import { dateTimeLabel } from '../../format.ts'
import { useLocale, useT, useTalkT } from '../../i18n.ts'
import { formatShortcut, isEditableTarget, matchesShortcut } from '../../shortcuts.ts'
import { Sparkle } from '../../ui/AiMark.tsx'
import { Button } from '../../ui/Button.tsx'
import { Checkbox } from '../../ui/Checkbox.tsx'
import { ContextMenu, type MenuAnchor, type MenuEntry } from '../../ui/ContextMenu.tsx'
import { Icon } from '../../ui/icons.tsx'
import { MarkdownView } from '../../ui/MarkdownView.tsx'
import { Tooltip } from '../../ui/Tooltip.tsx'
import { useListSelection } from '../../ui/use-list-selection.ts'
import { ReassignDialog } from '../dialogs/ReassignDialog.tsx'
import { deleteEntries, ENTRY_DRAG_TYPE, snapshotOf } from '../entry-actions.ts'
import { EntryEditor, EntryMeta, hasEntrySource, openEntrySource } from '../entry-parts.tsx'
import { useController, useMain, useToday } from '../hooks.ts'

const ASSIGN_KEYS = 'CommandOrControl+Shift+M'
const SOURCE_KEYS = 'CommandOrControl+O'

interface MenuState {
  id: Id
  anchor: MenuAnchor
}

export function InboxList({ entries }: { entries: readonly EntryView[] }): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const tt = useTalkT()
  // 在「今天」里只记下的想法写来处（V0.1.9）
  const said = useSaidIds()
  const platform = useMain(state => state.platform)
  const tz = useMain(state => state.tz)
  const today = useToday()
  const order = useMemo(() => entries.map(view => view.entry.id), [entries])
  const selection = useListSelection(order, platform)
  const [stop, setStop] = useState<Id | null>(null)
  const [editing, setEditing] = useState<Id | null>(null)
  const [menu, setMenu] = useState<MenuState | null>(null)
  const [assigning, setAssigning] = useState<EntryView[] | null>(null)
  const [dragging, setDragging] = useState<Id[]>([])
  const highlight = useMain(state => state.highlightEntry)
  const rows = useRef(new Map<Id, HTMLElement>())
  const scrolled = useRef<Id | null>(null)
  const before = useRef<Id[]>([])
  const previousOrder = useRef<readonly Id[]>(order)
  const viewOf = (id: Id): EntryView | undefined => entries.find(view => view.entry.id === id)
  const tabStop = stop !== null && order.includes(stop) ? stop : order[0]
  const focusRow = (id: Id): void => {
    rows.current.get(id)?.focus()
  }

  // 行被处理掉以后焦点还在原来那一行上会落到 body：交给同位置的下一行，没有就给上一行。
  useLayoutEffect(() => {
    const prev = previousOrder.current
    previousOrder.current = order
    const gone = prev.filter(id => !order.includes(id))
    if (gone.length === 0) return
    const active = document.activeElement
    if (active !== null && active !== document.body && active.isConnected) return
    const first = prev.findIndex(id => gone.includes(id))
    const after = prev.slice(first + 1).find(id => order.includes(id))
    const target = after ?? prev.slice(0, Math.max(0, first)).reverse().find(id => order.includes(id))
    if (target !== undefined) rows.current.get(target)?.focus()
  }, [order])

  // 搜索结果打开的那一条：滚到视口中间，每个高亮只滚一次（行是读完数据才有的，所以跟着 order 重试；之后删别的行不再把列表拉回来）。
  useEffect(() => {
    if (highlight === null) {
      scrolled.current = null
      return
    }
    if (scrolled.current === highlight) return
    const row = rows.current.get(highlight)
    if (row === undefined) return
    scrolled.current = highlight
    row.scrollIntoView({ block: 'center' })
  }, [highlight, order])

  // 操作的对象：这一行在选区里（且选区多于一条）就是整个选区，否则只是这一行。
  const targetsOf = (id: Id): EntryView[] => {
    const ids = selection.isSelected(id) && selection.selected.length > 1 ? selection.selected : [id]
    return ids.map(viewOf).filter((view): view is EntryView => view !== undefined)
  }
  const assign = (id: Id): void => {
    const views = targetsOf(id)
    if (views.length > 0) setAssigning(views)
  }
  const remove = (id: Id): void => {
    run(deleteEntries(controller, t, targetsOf(id)))
  }

  const showSaid = async (id: Id): Promise<void> => {
    try {
      const origin = await controller.api.call('talk.origin', { objectId: id })
      if (origin !== null) showTalk(origin.talkId, origin.date)
    } catch (error: unknown) {
      controller.toastError(error)
    }
  }

  const openMenu = (id: Id, anchor: MenuAnchor): void => {
    setMenu({ id, anchor })
  }

  const onRowKeyDown = (event: KeyboardEvent<HTMLElement>, view: EntryView): void => {
    // 只处理行自己的按键；编辑框、工具按钮里的按键交给它们。
    if (event.target !== event.currentTarget || isComposingKey(event.nativeEvent)) return
    const id = view.entry.id
    if (selection.onKeyDown(event, id, focusRow)) return
    const index = order.indexOf(id)
    const move = (to: number): void => {
      event.preventDefault()
      const next = order[Math.max(0, Math.min(order.length - 1, to))]
      if (next !== undefined) focusRow(next)
    }
    if (event.key === 'ArrowDown' && !event.shiftKey) move(index + 1)
    else if (event.key === 'ArrowUp' && !event.shiftKey) move(index - 1)
    else if (event.key === 'Home') move(0)
    else if (event.key === 'End') move(order.length - 1)
    else if (event.key === 'Enter' && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) {
      event.preventDefault()
      setEditing(id)
    } else if ((event.key === 'Backspace' || event.key === 'Delete') && !event.metaKey && !event.ctrlKey && !event.altKey) {
      event.preventDefault()
      remove(id)
    } else if (matchesShortcut(event, ASSIGN_KEYS, platform)) {
      event.preventDefault()
      assign(id)
    } else if (matchesShortcut(event, SOURCE_KEYS, platform)) {
      if (!hasEntrySource(view)) return
      event.preventDefault()
      openEntrySource(controller, view, t('inbox.menu.label'))
    } else if ((event.key === 'F10' && event.shiftKey) || event.key === 'ContextMenu') {
      event.preventDefault()
      openMenu(id, { rect: event.currentTarget.getBoundingClientRect() })
    }
  }

  const onRowClick = (event: ReactMouseEvent<HTMLElement>, id: Id): void => {
    const target = event.target
    if (!(target instanceof Element)) return
    // 勾选框、工具按钮、来源链接、编辑块里的点击各管各的。
    if (target.closest('button, a, textarea, [role="link"], [role="checkbox"], .db-inbox-edit') !== null) return
    // 在正文上拖选了文字：不改选区，留着要复制的字。
    const picked = window.getSelection()
    if (picked !== null && !picked.isCollapsed && event.currentTarget.contains(picked.anchorNode) && event.detail <= 1) return
    if (event.detail <= 1) before.current = selection.selected
    const mod = platform === 'darwin' ? event.metaKey : event.ctrlKey
    if (mod) selection.toggle(id)
    else if (event.shiftKey) selection.range(id, false)
    else selection.only(id)
  }

  const onDragStart = (event: DragEvent<HTMLElement>, view: EntryView): void => {
    const id = view.entry.id
    const views = targetsOf(id)
    const transfer = event.dataTransfer
    transfer.effectAllowed = 'move'
    transfer.setData(ENTRY_DRAG_TYPE, JSON.stringify(views.map(snapshotOf)))
    transfer.setData('text/plain', views.map(item => item.entry.body).join('\n'))
    // 跟着指针的小牌：一条时是正文开头，多条写「N 条记录」。
    const host = document.querySelector('.db-app')
    if (host !== null) {
      const chip = document.createElement('div')
      chip.className = 'db-inbox-dragchip'
      const label = document.createElement('span')
      label.textContent = views.length === 1 ? (views[0]?.entry.body.slice(0, 18) ?? '') : t('inbox.dragChip', { n: views.length })
      chip.append(label)
      host.append(chip)
      try {
        transfer.setDragImage(chip, 14, 14)
      } catch {
        // 合成事件里没有拖动图。
      }
      setTimeout(() => {
        chip.remove()
      }, 0)
    }
    setDragging(views.map(item => item.entry.id))
  }

  const menuItems = (id: Id): MenuEntry[] => {
    const view = viewOf(id)
    const multi = selection.isSelected(id) && selection.selected.length > 1
    const n = selection.selected.length
    return [
      { key: 'edit', label: t('inbox.menu.edit'), icon: <Icon name="pencil" />, hint: '↩', disabled: multi, onSelect: () => { setEditing(id) } },
      {
        key: 'assign',
        label: multi ? t('inbox.menu.assignN', { n }) : t('inbox.menu.assign'),
        icon: <Icon name="moveIn" />,
        hint: formatShortcut(ASSIGN_KEYS, platform),
        onSelect: () => { assign(id) },
      },
      ...(view !== undefined && hasEntrySource(view) && !multi
        ? [{
          key: 'source',
          label: t('inbox.menu.source'),
          icon: <Sparkle />,
          hint: formatShortcut(SOURCE_KEYS, platform),
          onSelect: () => { openEntrySource(controller, view, t('inbox.menu.label')) },
        }]
        : []),
      // 行里的链接不进 Tab 顺序，键盘从行菜单走
      ...(said.has(id) && !multi
        ? [{
          key: 'said',
          label: tt('talk.origin.show'),
          icon: <Icon name="note" />,
          onSelect: () => { run(showSaid(id)) },
        }]
        : []),
      { separator: true },
      {
        key: 'delete',
        label: multi ? t('inbox.menu.deleteN', { n }) : t('inbox.menu.delete'),
        icon: <Icon name="trash" />,
        hint: '⌫',
        danger: true,
        onSelect: () => { remove(id) },
      },
    ]
  }

  const count = selection.selected.length
  const all = count === order.length && count > 0
  // 「已选 N 条」里的 N 加粗：先用占位符取到前后两段文字。
  const selectedText = t('proposals.selectedCount', { count: '\u0000' }).split('\u0000')
  const assignKeys = platform === 'darwin' ? 'Shift+Meta+M' : 'Shift+Control+M'
  const sourceKeys = platform === 'darwin' ? 'Meta+O' : 'Control+O'
  // 弹框要盖住整个窗口：挂到 .db-app 上（遮罩是 absolute 定位）。
  const host = assigning === null ? null : document.querySelector('.db-app')

  return (
    <>
      <div className="db-batchbar db-inbox-batchbar">
        <Checkbox
          checked={all}
          mixed={count > 0 && !all}
          label={t('proposals.selectAll')}
          onChange={selection.setAll}
        />
        <span className="db-batchbar-text">
          {count === 0 ? t('proposals.selectAll') : <>{selectedText[0]}<b>{count}</b>{selectedText[1]}</>}
        </span>
        <span style={{ flex: 1 }} />
        <Button
          variant="quiet"
          label={count === 0 ? t('inbox.deleteSel') : t('inbox.deleteSelC', { n: count })}
          aria-label={count === 0 ? t('inbox.deleteSel') : t(count === 1 ? 'inbox.deleteSel1' : 'inbox.deleteSelN', { n: count })}
          keys="Backspace"
          disabled={count === 0}
          onClick={() => {
            const views = selection.selected.map(viewOf).filter((view): view is EntryView => view !== undefined)
            run(deleteEntries(controller, t, views))
          }}
        />
        <Button
          variant="primary"
          label={count === 0 ? t('inbox.assignSel') : t('inbox.assignSelC', { n: count })}
          aria-label={count === 0 ? t('inbox.assignSel') : t(count === 1 ? 'inbox.assignSel1' : 'inbox.assignSelN', { n: count })}
          keys={assignKeys}
          disabled={count === 0}
          onClick={() => {
            setAssigning(selection.selected.map(viewOf).filter((view): view is EntryView => view !== undefined))
          }}
        />
      </div>
      <div className="db-inbox-list" role="list" aria-label={t('inbox.list')}>
        {entries.map((view) => {
          const { entry } = view
          const id = entry.id
          const selected = selection.isSelected(id)
          const ai = entry.sourceKind !== 'user'
          const isEditing = editing === id
          const kind = [entry.sessionId === null ? '' : t('entry.session'), sourceKindName(locale, entry.sourceKind)].filter(Boolean).join(' · ')
          const short = entry.body.length > 40 ? `${entry.body.slice(0, 40)}…` : entry.body
          const label = t('inbox.rowLabel', { at: dateTimeLabel(entry.recordedAt, tz, today), kind, text: short }) + (selected ? t('inbox.rowSel') : '')
          const keys = ['Space', 'Enter', 'Backspace', assignKeys, 'Shift+F10', hasEntrySource(view) ? sourceKeys : ''].filter(Boolean).join(' ')
          return (
            <div
              key={id}
              ref={(element) => {
                if (element === null) rows.current.delete(id)
                else rows.current.set(id, element)
              }}
              className="db-inbox-row"
              role="listitem"
              tabIndex={tabStop === id ? 0 : -1}
              data-roving="inbox-rows"
              data-entry={id}
              data-source={entry.sourceKind}
              data-selected={selected ? '' : undefined}
              data-ai={ai ? '' : undefined}
              data-highlight={highlight === id ? '' : undefined}
              data-dragging={dragging.includes(id) ? '' : undefined}
              data-menu-open={menu?.id === id ? '' : undefined}
              aria-label={label}
              aria-keyshortcuts={keys}
              onFocus={(event) => {
                if (event.target === event.currentTarget) setStop(id)
              }}
              onMouseDown={(event) => {
                // ⇧ 点击是连选，不让浏览器顺带选出一段文字。
                if (event.shiftKey && !isEditing && !isEditableTarget(event.target)) event.preventDefault()
              }}
              onClick={(event) => {
                onRowClick(event, id)
              }}
              onContextMenu={(event) => {
                // 编辑框（Markdown 编辑框是 contenteditable）里的右键留给系统菜单（剪切、粘贴）。
                if (isEditableTarget(event.target)) return
                event.preventDefault()
                openMenu(id, { x: event.clientX, y: event.clientY })
              }}
              onKeyDown={(event) => {
                onRowKeyDown(event, view)
              }}
            >
              {isEditing
                ? null
                : (
                  <span
                    className="db-inbox-grip"
                    draggable
                    aria-hidden="true"
                    title={t('inbox.dragHandle')}
                    onDragStart={(event) => {
                      onDragStart(event, view)
                    }}
                    onDragEnd={() => {
                      setDragging([])
                    }}
                  >
                    <svg className="db-icon db-icon-12" width="12" height="12" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
                      <path d="M5.5 3.5v.01M10.5 3.5v.01M5.5 8v.01M10.5 8v.01M5.5 12.5v.01M10.5 12.5v.01" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" />
                    </svg>
                  </span>
                )}
              <Checkbox
                tabIndex={-1}
                checked={selected}
                label={t('inbox.pickRow', { text: short })}
                onClick={(event) => {
                  // 勾选框单击是累加（⇧ 单击把锚点到这一条加进选区），不走行的单击选择。
                  event.stopPropagation()
                  if (event.shiftKey) {
                    event.preventDefault()
                    selection.range(id, true)
                  }
                }}
                onChange={() => {
                  selection.toggle(id)
                }}
              />
              <div className="db-inbox-main">
                <div
                  className="db-inbox-meta"
                  draggable={!isEditing}
                  onDragStart={(event) => {
                    onDragStart(event, view)
                  }}
                  onDragEnd={() => {
                    setDragging([])
                  }}
                >
                  <EntryMeta view={view} showTarget={false} backLabel={t('inbox.menu.label')} tabbable={false} />
                </div>
                {isEditing
                  ? (
                    <EntryEditor
                      view={view}
                      onClose={() => {
                        setEditing(null)
                        // 编辑框拆掉以后焦点落到 body：回到这一行。
                        queueMicrotask(() => {
                          focusRow(id)
                        })
                      }}
                    />
                  )
                  : (
                    <div
                      className="db-inbox-body"
                      onDoubleClick={() => {
                        // 双击进编辑：选区还原成双击之前的样子（第一下单击改的不留下），双击顺带选中的词清掉。
                        selection.restore(before.current)
                        window.getSelection()?.removeAllRanges()
                        setEditing(id)
                      }}
                    >
                      <MarkdownView text={entry.body} />
                    </div>
                  )}
                {!isEditing && said.has(id) ? <EntryOrigin id={id} tabbable={false} /> : null}
              </div>
              {isEditing
                ? null
                : (
                  <span className="db-inbox-tools">
                    <Tooltip text={t('common.edit')} keys="↩">
                      <Button
                        iconOnly
                        size="sm"
                        icon="pencil"
                        label={t('common.edit')}
                        tabIndex={-1}
                        onClick={() => {
                          setEditing(id)
                        }}
                      />
                    </Tooltip>
                    <Tooltip text={t('inbox.assign')} keys={formatShortcut(ASSIGN_KEYS, platform)}>
                      <Button
                        iconOnly
                        size="sm"
                        icon="moveIn"
                        label={t('inbox.assign')}
                        tabIndex={-1}
                        onClick={() => {
                          setAssigning([view])
                        }}
                      />
                    </Tooltip>
                    <Tooltip text={t('common.delete')} keys="⌫">
                      <Button
                        iconOnly
                        size="sm"
                        icon="trash"
                        label={t('common.delete')}
                        tabIndex={-1}
                        onClick={() => {
                          run(deleteEntries(controller, t, [view]))
                        }}
                      />
                    </Tooltip>
                  </span>
                )}
            </div>
          )
        })}
      </div>
      {menu === null
        ? null
        : (
          <ContextMenu
            anchor={menu.anchor}
            items={menuItems(menu.id)}
            label={t('inbox.menu.label')}
            onClose={() => {
              setMenu(null)
            }}
          />
        )}
      {assigning === null || host === null
        ? null
        : createPortal(
          <ReassignDialog
            entries={assigning}
            title={assigning.length === 1 ? t('inbox.assign') : t('reassign.titleBatch', { n: assigning.length })}
            fromInbox
            onClose={() => {
              setAssigning(null)
            }}
          />,
          host,
        )}
    </>
  )
}
