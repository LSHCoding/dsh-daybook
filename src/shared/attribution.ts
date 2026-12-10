// 快速记录的默认归属（需求 R-02，design-spec 9.6）。优先级：
//   1. 用户在本小窗明确选择的目标；
//   2. 当前运行中的工作会话及其任务（暂停的会话不算，避免把休息时的记录挂到旧任务）；
//   3. 呼出那一刻主窗口在前台且正打开任务或项目详情页时，该页面的上下文；
//   4. 以上都没有：收件箱。
// 纯函数：调用方把三类事实查好传进来。

import type { EntryTarget, TargetLabel } from './types.ts'

export interface LabeledTarget {
  target: EntryTarget
  title: string
  projectName: string | null
  /** 选择器里选的项目色（只有小窗里明确选过才有，底栏的色点用）；默认归属没有。 */
  projectColor?: number | null | undefined
}

export interface AttributionInput {
  /** 用户在小窗里明确选的目标（含已经查好的显示信息）。 */
  explicit: LabeledTarget | null
  /** 当前未结束的会话；status 为 paused 时不作为自动归属。 */
  session: { id: string; status: 'running' | 'paused'; taskTitle: string; projectName: string | null } | null
  /** 呼出时主窗口的页面上下文；只有主窗口在前台且正打开详情页时才传。 */
  pageContext: LabeledTarget | null
}

export function resolveCaptureTarget(input: AttributionInput): TargetLabel {
  if (input.explicit !== null) return { ...input.explicit, rule: 'explicit' }
  if (input.session !== null && input.session.status === 'running') {
    return {
      target: { kind: 'session', id: input.session.id },
      title: input.session.taskTitle,
      projectName: input.session.projectName,
      rule: 'running-session',
    }
  }
  if (input.pageContext !== null && input.pageContext.target.kind !== 'inbox') return { ...input.pageContext, rule: 'page-context' }
  return { target: { kind: 'inbox' }, title: '', projectName: null, rule: 'inbox' }
}

/** 两个归属目标是否相同。 */
export function sameTarget(a: EntryTarget | null, b: EntryTarget | null): boolean {
  if (a === null || b === null) return a === b
  if (a.kind !== b.kind) return false
  if (a.kind === 'inbox') return true
  return (b as { id: string }).id === a.id
}
