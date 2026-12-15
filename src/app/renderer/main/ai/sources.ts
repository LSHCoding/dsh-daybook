// 打开一条来源或一个对象的原文所在处（需求 4.7 第 3 步「查看来源原文」、X-06 快照里的来源、P-03「链接到创建的对象」）：
// 项目、任务进它们的页面；时间块打开块详情；会话进它所属任务的页面；记录进它所在的任务、项目页或收件箱。
// 快照只存引用（D19），会话和记录要先读一次才知道在哪个页面。对话记录页、待确认页、复盘页（S12）共用。

import { idKind } from '../../../../shared/ids.ts'
import type { Id, MaterialType } from '../../../../shared/types.ts'
import type { MainController } from '../controller.ts'

const MATERIAL_TYPES: readonly MaterialType[] = ['project', 'task', 'block', 'session', 'entry']

/** 按 ID 前缀认出材料类型；不是材料的 ID（对话、复盘、建议……）返回 null。 */
export function materialTypeOf(id: Id): MaterialType | null {
  const kind = idKind(id)
  return kind !== null && (MATERIAL_TYPES as readonly string[]).includes(kind) ? kind as MaterialType : null
}

async function openEntry(controller: MainController, id: Id): Promise<void> {
  const { entry } = await controller.api.call('entries.get', { id })
  if (entry.taskId !== null) controller.navigate({ name: 'task', id: entry.taskId })
  else if (entry.projectId !== null) controller.navigate({ name: 'project', id: entry.projectId })
  else controller.navigate({ name: 'inbox' })
}

/** 打开来源；读不到（已被删除）时用提示说明原因，不抛出。 */
export async function openSource(controller: MainController, type: MaterialType, id: Id): Promise<void> {
  try {
    switch (type) {
      case 'project':
        controller.navigate({ name: 'project', id })
        return
      case 'task':
        controller.navigate({ name: 'task', id })
        return
      case 'block':
        controller.openBlockDetail(id)
        return
      case 'session': {
        const detail = await controller.api.call('sessions.detail', { id })
        // 没有关联任务的独立专注（外部 Agent 补记的也可能是）没有任务页，去专注页看
        if (detail.session.taskId !== null) controller.navigate({ name: 'task', id: detail.session.taskId })
        else controller.navigate({ name: 'focus' })
        return
      }
      case 'entry':
        await openEntry(controller, id)
        return
    }
  } catch (error: unknown) {
    controller.toastError(error)
  }
}

/** 打开建议创建出来的对象（任务页、时间块详情、记录所在页、补记专注所属的任务或专注页）。 */
export async function openCreated(controller: MainController, item: { type: 'task' | 'block' | 'entry' | 'session'; id: Id }): Promise<void> {
  await openSource(controller, item.type, item.id)
}
