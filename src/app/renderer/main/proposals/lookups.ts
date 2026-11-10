// 建议显示用的名字表（项目名、任务名、同一批里待确认的新任务）和编辑区的选项：待确认页、对话记录页共用。

import { useMemo } from 'react'
import type { ProposalView } from '../../../../shared/types.ts'
import { useMain, useQuery, useToday } from '../hooks.ts'
import type { ProposalLookups } from './proposal-model.ts'
import { editorOptions, type EditorOptions } from './ProposalEditor.tsx'

export function useProposalLookups(
  views: readonly ProposalView[],
  withPending: boolean,
): { lookups: ProposalLookups; editor: EditorOptions } {
  const tz = useMain(state => state.tz)
  const today = useToday()
  const projects = useQuery('projects.list', { includeArchived: true }, ['projects'])
  const tasks = useQuery('tasks.list', { includeDone: true, includeArchived: true }, ['tasks', 'projects'])
  const lookups = useMemo<ProposalLookups>(() => ({
    projects: new Map((projects.data ?? []).map(project => [project.id, project.name])),
    tasks: new Map((tasks.data ?? []).map(item => [item.task.id, item.task.title])),
    pending: new Map(withPending ? views.filter(view => view.proposal.status === 'pending').map(view => [view.proposal.id, view]) : []),
    tz,
    today,
  }), [projects.data, tasks.data, views, withPending, tz, today])
  const editor = useMemo(() => editorOptions(projects.data, tasks.data), [projects.data, tasks.data])
  return { lookups, editor }
}
