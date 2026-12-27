// 打开一条来源或一个对象的原文所在处（需求 4.7 第 3 步「查看来源原文」、X-06 快照里的来源、P-03「链接到创建的对象」）：
// 项目、任务进它们的页面；时间块打开块详情；会话进它所属任务的页面；记录进它所在的任务、项目页或收件箱。
// 快照只存引用（D19），会话和记录要先读一次才知道在哪个页面。对话记录页、待确认页、复盘页（S12）共用。

import { idKind } from '../../../../shared/ids.ts'
import type { Id, MaterialType } from '../../../../shared/types.ts'
import { errorInfoOf, isErrorCode } from '../../api.ts'
import { describeError } from '../../i18n.ts'
import type { MainController } from '../controller.ts'
import { landOn } from '../search-model.ts'

const MATERIAL_TYPES: readonly MaterialType[] = ['project', 'task', 'block', 'session', 'entry']

/** 按 ID 前缀认出材料类型；不是材料的 ID（对话、复盘、建议……）返回 null。 */
export function materialTypeOf(id: Id): MaterialType | null {
  const kind = idKind(id)
  return kind !== null && (MATERIAL_TYPES as readonly string[]).includes(kind) ? kind as MaterialType : null
}

/**
 * 记录所在的页面：有任务的是任务（Sheet），没有任务的是项目页或收件箱。要高亮的就是这一条。
 * 和搜索结果（pageForHit）同一个去处，所以高亮和展开时间线也同一个做法（landOn）。
 */
async function openEntry(controller: MainController, id: Id, backLabel: string | null): Promise<void> {
  const { entry } = await controller.api.call('entries.get', { id })
  if (entry.taskId !== null) landOn(controller, { name: 'task', id: entry.taskId }, id, backLabel)
  else if (entry.projectId !== null) landOn(controller, { name: 'project', id: entry.projectId }, id, backLabel)
  else landOn(controller, { name: 'inbox' }, id, backLabel)
}

/**
 * 打开来源；读不到时用提示说明原因，不抛出。已经删掉的只是说一声，不算出错。
 * backLabel 是来源所在页面的名字：引用原文算跳出去，换页的分支把现在这页压进返回栈，新页面页头出现「‹ 返回」（spec 4.11）；
 * 不给时（创建结果的「查看」）是普通换页。任务、时间块是叠在当前页上的 Sheet 和浮层，不压返回栈。
 */
export async function openSource(controller: MainController, type: MaterialType, id: Id, backLabel?: string): Promise<void> {
  const label = backLabel ?? null
  try {
    switch (type) {
      case 'project':
        landOn(controller, { name: 'project', id }, null, label)
        return
      case 'task':
        controller.navigate({ name: 'task', id })
        return
      case 'block':
        // 先看还在不在：直接打开的话，浮层里是一行「加载失败」，看着像坏了
        await controller.api.call('blocks.get', { id })
        controller.openBlockDetail(id)
        return
      case 'session': {
        const detail = await controller.api.call('sessions.detail', { id })
        // 没有关联任务的独立专注（外部 Agent 补记的也可能是）没有任务页，去专注页看
        if (detail.session.taskId !== null) controller.navigate({ name: 'task', id: detail.session.taskId })
        else landOn(controller, { name: 'focus' }, null, label)
        return
      }
      case 'entry':
        await openEntry(controller, id, label)
        return
    }
  } catch (error: unknown) {
    if (isErrorCode(error, 'daybook/not-found')) controller.toast(describeError(controller.state.locale, errorInfoOf(error)))
    else controller.toastError(error)
  }
}

/** 打开建议创建出来的对象（任务页、时间块详情、记录所在页、补记专注所属的任务或专注页）。 */
export async function openCreated(controller: MainController, item: { type: 'task' | 'block' | 'entry' | 'session'; id: Id }): Promise<void> {
  await openSource(controller, item.type, item.id)
}
