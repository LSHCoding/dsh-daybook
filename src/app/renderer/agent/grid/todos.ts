// 能安排的任务：周视图的待办栏、「今天」页的「没定时间」共用。
// 一页只调一次：每处各读一份的话，任务一变就要把整个待办列表读两遍。

import { useEffect, useMemo } from 'react'
import type { TaskListItem } from '../../../../shared/types.ts'
import type { ErrorInfo } from '../../../../shared/errors.ts'
import { useController, useMain, useQuery } from '../../main/hooks.ts'

export interface TodoItems { items: readonly TaskListItem[]; loaded: boolean; error: ErrorInfo | null }

/** 能安排的任务：没完成、没归档。 */
export function useTodoItems(): TodoItems {
  const controller = useController()
  const selected = useMain(state => state.selectedTodo)
  const todos = useQuery('tasks.list', { includeDone: false, includeArchived: false }, ['tasks', 'projects'])
  const items = useMemo(() => (todos.data ?? []).filter(item => item.task.status !== 'done' && item.task.archivedAt === null && !item.projectArchived), [todos.data])
  useEffect(() => {
    // 选中的任务离开了待办列表（在别处完成、归档）：取消选中，免得点时段时还用它预填。
    // 只在读到新的列表时核对（依赖是列表本身）：刚新建并选中的任务要等列表重新读回来，旧列表里没有它不算离开。
    if (todos.data === null || selected === null || todos.data.some(item => item.task.id === selected)) return
    controller.selectTodo(null)
  }, [todos.data])
  return { items, loaded: todos.data !== null, error: todos.error }
}
