// 路径 A 的领域服务组装（design-spec 8.1「一个写入路径」）。
// createDomain 返回两样东西：
// - handlers：AppApi 里 projects.*、tasks.*、blocks.*、sessions.*、focus.*、entries.*、search.query 的处理函数，主进程外壳把它们接到 IPC；
// - services：同一套方法的内部形式，外壳与其他服务（快速记录、行动建议确认、Host 工具）直接调用，
//   比如 entries.create 可以带来源类型、tasks.create 与 blocks.create 可以带 source = 'ai' 和建议 ID。
// 两者调用的是同一份实现，参数校验在服务里做，界面新建和建议确认走同一条写入路径。

import type { AppHandler, AppMethod } from '../../../shared/app-api.ts'
import { v } from '../../../shared/validate.ts'
import { blockService } from './blocks.ts'
import type { DomainContext } from './context.ts'
import { entryService } from './entries.ts'
import { focusService } from './focus.ts'
import { noteService } from './notes.ts'
import { ensure, idOf } from './params.ts'
import { projectService } from './projects.ts'
import { searchService } from './search.ts'
import { sessionService } from './sessions.ts'
import { taskService } from './tasks.ts'
import { timelineService } from './timeline.ts'

export type { DomainContext, DomainLog, LogFields } from './context.ts'
export { RECONCILE_GAP_MS, type AttributionSession } from './sessions.ts'
export { PROJECT_COLOR_COUNT } from '../../../shared/types.ts'
export type { BlockCheckOptions, BlockWriteOptions } from './blocks.ts'
export type { EntryCreateOptions, EntryCreateParams } from './entries.ts'
export type { TaskCreateOptions, TaskCreateParams, TaskUpdateParams } from './tasks.ts'

/** 领域服务负责的 AppApi 方法。 */
export type DomainMethod = Extract<
  AppMethod,
  `projects.${string}` | `notes.${string}` | `tasks.${string}` | `blocks.${string}` | `sessions.${string}` | `focus.${string}` | `entries.${string}` | 'search.query'
>

export type DomainHandlers = { [M in DomainMethod]: AppHandler<M> }

export function createServices(ctx: DomainContext) {
  const sessions = sessionService(ctx)
  const blocks = blockService(ctx)
  return {
    projects: projectService(ctx),
    notes: noteService(ctx),
    tasks: taskService(ctx, sessions, blocks),
    blocks,
    sessions,
    focus: focusService(ctx, sessions),
    entries: entryService(ctx, sessions),
    search: searchService(ctx),
    timeline: timelineService(ctx),
  }
}

export type DomainServices = ReturnType<typeof createServices>

// 时间块的三个方法在 AppApi 里把草稿包在外层对象里；外层先查形状，草稿的字段由服务自己校验
const BLOCK_CHECK_PARAMS = v.object({ draft: v.any(), ignoreBlockId: v.optional(idOf('block')) })
const BLOCK_CREATE_PARAMS = v.object({ draft: v.any(), acceptOverlap: v.boolean() })
const BLOCK_UPDATE_PARAMS = v.object({ id: idOf('block'), draft: v.any(), acceptOverlap: v.boolean(), expectedTimes: v.any() })

export interface Domain {
  handlers: DomainHandlers
  services: DomainServices
}

export function createDomain(ctx: DomainContext): Domain {
  const services = createServices(ctx)
  const { projects, notes, tasks, blocks, sessions, focus, entries, search } = services
  const handlers: DomainHandlers = {
    'projects.list': params => projects.list(params),
    'projects.get': params => projects.get(params),
    'projects.create': params => projects.create(params),
    'projects.update': params => projects.update(params),
    'projects.archive': params => projects.archive(params),
    'projects.unarchive': params => projects.unarchive(params),
    'projects.listFolders': params => projects.listFolders(params),
    'projects.createFolder': params => projects.createFolder(params),
    'projects.renameFolder': params => projects.renameFolder(params),
    'projects.deleteFolder': params => projects.deleteFolder(params),
    'projects.routineDefault': params => projects.routineDefault(params),
    'notes.list': params => notes.list(params),
    'notes.get': params => notes.get(params),
    'notes.create': params => notes.create(params),
    'notes.update': params => notes.update(params),
    'notes.remove': params => notes.remove(params),
    'tasks.list': params => tasks.list(params),
    'tasks.forProjectView': params => tasks.forProjectView(params),
    'tasks.detail': params => tasks.detail(params),
    // 界面新建的任务来源一律是用户；AI 来源只能经行动建议确认（services.tasks.create 的选项）写入
    'tasks.create': params => tasks.create(params),
    'tasks.update': params => tasks.update(params),
    'tasks.setStatus': params => tasks.setStatus(params),
    'tasks.archive': params => tasks.archive(params),
    'tasks.unarchive': params => tasks.unarchive(params),
    'tasks.move': params => tasks.move(params),
    'tasks.removeInfo': params => tasks.removeInfo(params),
    'tasks.remove': params => tasks.remove(params),
    'blocks.range': params => blocks.range(params),
    'blocks.get': params => blocks.get(params),
    'blocks.check': (params) => {
      ensure(BLOCK_CHECK_PARAMS, params)
      return blocks.check(params.draft, params.ignoreBlockId === undefined ? {} : { ignoreBlockId: params.ignoreBlockId })
    },
    'blocks.create': (params) => {
      ensure(BLOCK_CREATE_PARAMS, params)
      return blocks.create(params.draft, { acceptOverlap: params.acceptOverlap })
    },
    'blocks.update': (params) => {
      ensure(BLOCK_UPDATE_PARAMS, params)
      return blocks.update(params.id, params.draft, {
        acceptOverlap: params.acceptOverlap,
        ...(params.expectedTimes === undefined ? {} : { expectedTimes: params.expectedTimes }),
      })
    },
    'blocks.remove': params => blocks.remove(params),
    'sessions.current': params => sessions.current(params),
    'sessions.range': params => sessions.range(params),
    'sessions.forBlocks': params => sessions.forBlocks(params),
    'sessions.detail': params => sessions.detail(params),
    'sessions.start': params => sessions.start(params),
    'sessions.pause': params => sessions.pause(params),
    'sessions.resume': params => sessions.resume(params),
    'sessions.end': params => sessions.end(params),
    'sessions.rename': params => sessions.rename(params),
    'sessions.setProject': params => sessions.setProject(params),
    'sessions.correct': params => sessions.correct(params),
    'sessions.add': params => sessions.add(params),
    'sessions.remove': params => sessions.remove(params),
    'sessions.pendingReconcile': params => sessions.pendingReconcile(params),
    'sessions.reconcile': params => sessions.reconcile(params),
    'focus.listItems': params => focus.listItems(params),
    'focus.createItem': params => focus.createItem(params),
    'focus.removeItem': params => focus.removeItem(params),
    'focus.overview': params => focus.overview(params),
    'focus.history': params => focus.history(params),
    'focus.month': params => focus.month(params),
    // 渲染进程只能写用户手写的记录；来源类型和来源引用只由行动建议确认经 services 传入
    'entries.create': params => entries.create(params),
    'entries.update': params => entries.update(params),
    'entries.reassign': params => entries.reassign(params),
    'entries.remove': params => entries.remove(params),
    'entries.references': params => entries.references(params),
    'entries.get': params => entries.get(params),
    'entries.inbox': params => entries.inbox(params),
    'entries.inboxCount': params => entries.inboxCount(params),
    'search.query': params => search.query(params),
  }
  return { handlers, services }
}
