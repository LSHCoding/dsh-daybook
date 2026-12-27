// 每一轮交给内置 Agent 的话（V0.1.9 design-spec 1、3）：<daybook_data> + <daybook_state> + 用户的话。写法照
// Dev-Docs/V0.1.9/reference/model-trial/lib/state.mjs，真实模型试过之后只改这个文件。
// - state 每句都带：现在几点、日期和星期的对照、在看哪天、指着什么、现在的预览、上一段写了什么。星期由程序算好，不让模型推。
// - data 是项目、昨天到后 7 天的日程、没完成的任务，都带 ID，省得模型为一句话先查好几次。什么时候带由 agent-link.ts 定。
// - 可见范围是「标题与日程」时和 MCP 读工具一个口径：不带项目意图，日常块只写「日常」；说明、备注、想法哪一档都不带，要看就用工具查。
// 标题是用户存的文字，不能让它把外面的标签提前关掉（见 safe）。

import { addDays, dayRange, localDateOf, startOfWeek, toLocalDateTime, weekdayOf } from '../../shared/time.ts'
import type { TalkField, TalkQuestion } from '../../shared/talk.ts'
import type { AgentPrefs, LocalDate } from '../../shared/types.ts'
import { capText } from './domain/proposals.ts'
import type { PreviewItemArgs, TalkPromptState } from './domain/talks/ports.ts'
import type { McpServices } from './mcp/tool-kit.ts'

/** 每一类最多列这么多条：多了说一声，让模型用工具查。 */
export const DATA_LIMITS = { projects: 60, blocks: 150, sessions: 60, tasks: 120, intent: 200 } as const

const DAY_NAMES = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'] as const

function dayName(date: LocalDate): string {
  return DAY_NAMES[weekdayOf(date)] ?? ''
}

/** 一行里的用户文字：换行并成空格；像 </daybook_data> 这样的写法换掉尖括号。 */
function safe(text: string): string {
  return text.replace(/\s+/g, ' ').trim().replace(/<(?=\/?daybook_)/gi, '‹')
}

/** 一条预览写成 JSON；尖括号换成等价的转义，模型照抄回来还是原文。 */
function asJson(item: PreviewItemArgs): string {
  return JSON.stringify(item).replaceAll('<', `${String.fromCharCode(92)}u003c`)
}

function clock(ms: number, tz: string): string {
  return toLocalDateTime(ms, tz).slice(11, 16)
}

/** 14:00–15:00；在零点结束写 24:00，跨到第二天的带上日期。 */
function span(startAt: number, endAt: number, tz: string): string {
  const start = localDateOf(startAt, tz)
  const end = localDateOf(endAt, tz)
  const endClock = clock(endAt, tz)
  if (end === start) return `${clock(startAt, tz)}–${endClock}`
  return end === addDays(start, 1) && endClock === '00:00' ? `${clock(startAt, tz)}–24:00` : `${clock(startAt, tz)}–${end} ${endClock}`
}

function dated(startAt: number | null, endAt: number | null, tz: string): string {
  if (startAt === null) return '没定时间'
  const date = localDateOf(startAt, tz)
  return `${date} ${dayName(date)} ${endAt === null ? `${clock(startAt, tz)} 起` : span(startAt, endAt, tz)}`
}

// ───────────────────────────── <daybook_state> ─────────────────────────────

/** 上周一到下周日，每天的星期。 */
function dayTable(today: LocalDate): string {
  const relative = new Map([[-2, '前天'], [-1, '昨天'], [0, '今天'], [1, '明天'], [2, '后天']].map(([offset, name]) => [addDays(today, offset as number), name as string]))
  const monday = startOfWeek(today, 1)
  return Array.from({ length: 21 }, (_, index) => {
    const date = addDays(monday, index - 7)
    const near = relative.get(date)
    return `${['上', '本', '下'][Math.floor(index / 7)] ?? ''}${dayName(date)} ${date.slice(5)}${near === undefined ? '' : `（${near}）`}`
  }).join('，')
}

const FIELD_NAMES: Record<TalkField, string> = {
  kind: '种类', startAt: '开始', endAt: '结束', title: '标题', project: '项目', due: '截止', done: '完成', body: '正文', target: '归属', status: '状态',
}

function questionText(question: TalkQuestion): string {
  switch (question.kind) {
    case 'model': {
      const options = question.options.map(option => `${option.id}. ${safe(option.label)}${option.detail === undefined ? '' : `（${safe(option.detail)}）`}`)
      return `${safe(question.text)}${options.length === 0 ? '' : ` 选项：${options.join('；')}`}`
    }
    case 'duration': return `第 ${question.items[0]} 条大概多久`
    case 'title': return `第 ${question.items[0]} 条是什么事`
    case 'late': return `第 ${question.items.join('、')} 条晚于任务的截止，截止要不要一起改`
    case 'which-talk': return '说的是哪一段对话'
    case 'undo': return '写进去之后手改过，还要不要撤回'
  }
}

/** 只给看标题与日程时，日常块的标题不给出去：用户没说出来、是从库里取的都写「日常」（同 dataText）。 */
function routineTitle(title: string, isRoutine: boolean, visibility: AgentPrefs['visibility']): string {
  return isRoutine && visibility !== 'full' ? '日常' : safe(title)
}

/** 这一条的标题是从日历上的日常块取来的；新记的日常块是用户在对话里说的，不算。 */
function fromRoutine({ kind, taskId }: { kind: string; taskId: string | null }): boolean {
  return taskId === null && (kind === 'move' || kind === 'edit_routine')
}

function pointingText(state: TalkPromptState, visibility: AgentPrefs['visibility']): string[] {
  const { pointing, tz } = state
  if (pointing === null) return []
  const what = [
    ...(pointing.range === null ? [] : [`${dated(pointing.range.startAt, pointing.range.endAt, tz)} 这一段时间`]),
    ...pointing.blocks.map(block => `日历上的「${routineTitle(block.title, block.taskId === null, visibility)}」${dated(block.startAt, block.endAt, tz)}（${block.blockId}${block.taskId === null ? '，日常' : `，任务 ${block.taskId}`}）`),
    ...(pointing.task === null ? [] : [`任务「${safe(pointing.task.title)}」（${pointing.task.id}，${pointing.task.status}）`]),
    ...(pointing.project === null ? [] : [`项目「${safe(pointing.project.name)}」（${pointing.project.id}）`]),
  ]
  return what.length === 0 ? [] : [`用户指着：${what.join('；')}。话里的「这个」「它」和没说是哪件事的话都指它`]
}

function previewText(state: TalkPromptState): string[] {
  const { preview } = state
  if (preview === null || preview.items.length === 0) return ['现在的预览：没有']
  const out = [`现在的预览（还没确认）：\n${preview.items.map(asJson).join('\n')}`]
  if (preview.removed.length > 0) out.push(`已经从预览里去掉、可以恢复的：\n${preview.removed.map(asJson).join('\n')}`)
  if (preview.byUser.length > 0) {
    const edits = preview.byUser.map(({ n, fields }) => `第 ${n} 条的${fields.map(field => FIELD_NAMES[field]).join('、')}`)
    out.push(`用户刚才在界面上自己改过：${edits.join('；')}。上面已经是改后的样子，以它为准`)
  }
  if (preview.missing.length > 0) {
    out.push(`还缺：${preview.missing.map(({ n, what }) => `第 ${n} 条的${what === 'duration' ? '时长' : '标题'}`).join('；')}。由 daybook 问用户`)
  }
  return out
}

export function stateText(state: TalkPromptState, visibility: AgentPrefs['visibility']): string {
  const { now, tz, today } = state
  const out = [`现在：${today} ${dayName(today)} ${clock(now, tz)}（${tz}）`, `日期：${dayTable(today)}`]
  if (state.viewing !== null) out.push(`用户正在看：${state.viewing} ${dayName(state.viewing)}，没说日期的话指这一天`)
  out.push(...pointingText(state, visibility), ...previewText(state))
  if (state.question !== null) out.push(`问了用户、还没有回答的：${questionText(state.question)}`)
  if (state.chosen !== null) {
    out.push(`用户这句是在选选项：${safe(state.chosen.label)}${state.chosen.detail === undefined ? '' : `（${safe(state.chosen.detail)}）`}`)
  }
  if (state.previous.length > 0) {
    const rows = state.previous.map(x => `- 第 ${x.n} 条 ${x.kind} ${routineTitle(x.title, fromRoutine(x), visibility)}，${dated(x.startAt, x.endAt, tz)}${[x.taskId, x.blockId].filter(id => id !== null).map(id => ` ${id}`).join('')}`)
    out.push(`上一段刚写入的（「第 N 条」「刚才那条」没有别的所指时指它们）：\n${rows.join('\n')}`)
  }
  if (state.others.length > 0) {
    const rows = state.others.map(x => `- ${routineTitle(x.title, fromRoutine(x), visibility)}，${dated(x.startAt, x.endAt, tz)}${x.taskId === null ? '' : ` ${x.taskId}`}`)
    out.push(`别的几段里还没确认的预览，算占用，不要重复提出：\n${rows.join('\n')}`)
  }
  return `<daybook_state>\n${out.join('\n')}\n</daybook_state>`
}

// ───────────────────────────── <daybook_data> ─────────────────────────────

/** 取前几条；多出来的说一声。 */
function limited<T>(items: readonly T[], limit: number, more: string): { items: readonly T[]; note: string[] } {
  return items.length <= limit ? { items, note: [] } : { items: items.slice(0, limit), note: [`（只列了前 ${limit} 条，其余用 ${more} 查）`] }
}

export interface DataTextInput {
  services: Pick<McpServices, 'projects' | 'tasks' | 'blocks' | 'sessions'>
  visibility: AgentPrefs['visibility']
  now: number
  tz: string
}

/** 只写会影响安排的东西，不写随时在变的（进行中的专注已经多久）：agent-link.ts 靠前后两次的文字比较日程变没变。 */
export function dataText({ services, visibility, now, tz }: DataTextInput): string {
  const full = visibility === 'full'
  const today = localDateOf(now, tz)
  const from = addDays(today, -1)
  const to = addDays(today, 7)
  const range = dayRange(from, to, tz)
  const routine = services.projects.routineDefault().projectId

  const projects = limited(services.projects.list({}), DATA_LIMITS.projects, 'daybook_list_projects')
  const out = ['项目：', ...projects.items.map((project) => {
    const intent = full ? safe(project.intent) : ''
    return `- ${project.id} ${safe(project.name)}${project.id === routine ? '（默认的日常项目）' : ''}${intent === '' ? '' : `：${capText(intent, DATA_LIMITS.intent)}${intent.length > DATA_LIMITS.intent ? '…' : ''}`}`
  }), ...projects.note]

  const calendar = services.blocks.range({ from: range.start, to: range.end }).blocks.filter(item => !item.archived)
  const blocks = limited(calendar, DATA_LIMITS.blocks, 'daybook_get_schedule')
  const sessions = limited(services.sessions.range({ from: range.start, to: range.end }), DATA_LIMITS.sessions, 'daybook_get_schedule')
  // 前一天开始、跨过零点的专注算在列出来的第一天
  const dayOf = (ms: number): LocalDate => {
    const date = localDateOf(ms, tz)
    return date < from ? from : date
  }
  out.push(`日程，${from} 到 ${to}（没列出来的时间是空的）：`)
  for (let date = from; date <= to; date = addDays(date, 1)) {
    const rows = [
      ...blocks.items.filter(item => dayOf(item.block.startAt) === date).map(({ block, taskTitle, taskStatus, projectName }) => {
        const isRoutine = block.kind === 'routine'
        const title = isRoutine ? (full && block.title !== '' ? block.title : '日常') : taskTitle ?? ''
        const facts = [safe(projectName ?? '无项目'), isRoutine ? '日常' : taskStatus === 'done' ? '已完成' : '未完成']
        return `  ${span(block.startAt, block.endAt, tz)} ${safe(title)}（${facts.join('，')}）${block.id}${block.taskId === null ? '' : ` ${block.taskId}`}`
      }),
      ...sessions.items.filter(item => dayOf(item.startAt) === date).map((item) => {
        const time = item.endAt === null ? `${clock(item.startAt, tz)} 起，进行中` : span(item.startAt, item.endAt, tz)
        return `  专注 ${time} ${safe(item.taskTitle ?? item.focusTitle ?? '')}`.trimEnd()
      }),
    ]
    out.push(`${date} ${dayName(date)}${rows.length === 0 ? '：空' : ''}`, ...rows)
  }
  out.push(...new Set([...blocks.note, ...sessions.note]))

  const tasks = limited(services.tasks.list({}), DATA_LIMITS.tasks, 'daybook_list_tasks')
  out.push('没完成的任务：', ...tasks.items.map(({ task, projectName, overdue }) => {
    const due = task.dueDate === null
      ? null
      : `截止 ${task.dueDate} ${dayName(task.dueDate)}${task.dueTime === null ? '' : ` ${task.dueTime}`}${overdue ? '，已逾期' : ''}`
    const facts = [safe(projectName ?? '无项目'), task.status === 'doing' ? '进行中' : null, due, task.estimateMinutes === null ? null : `预计 ${task.estimateMinutes} 分钟`]
    return `- ${task.id} ${safe(task.title)}（${facts.filter(fact => fact !== null).join('，')}）`
  }), ...tasks.note)
  return out.join('\n')
}

/** replaces：这段对话里前面给过一份，现在的日程和那份不一样了。 */
export function turnText(input: { data: string | null; replaces: boolean; state: string; text: string }): string {
  const { data, replaces, state, text } = input
  const block = data === null ? [] : [`<daybook_data>\n${replaces ? '（日程有变化，这一份替换前面给过的。）\n' : ''}${data}\n</daybook_data>`]
  return [...block, state, text].join('\n\n')
}
