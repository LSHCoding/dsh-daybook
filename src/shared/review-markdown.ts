// 复盘导出为 Markdown（需求 V-06，design-spec 10.7）：范围、生成时间、覆盖说明、六部分正文、来源列表。
// 来源列表只写类型、标题或时间和当前状态，不重复记录正文。

import type { Id, MaterialRef, ReviewSection, ReviewVersion, SourceStatus } from './types.ts'
import { formatLocalDateTime } from './time.ts'

export interface ReviewMarkdownInput {
  locale: 'zh' | 'en'
  scopeLabel: string
  status: 'draft' | 'saved'
  tz: string
  version: ReviewVersion
  /** 来源的当前状态（按快照的更新时间比对）。 */
  sources: Readonly<Record<Id, { ref: MaterialRef; status: SourceStatus }>>
}

const T = {
  zh: {
    title: '复盘', generated: '生成时间', status: '状态', draft: '草稿', saved: '已保存', version: '版本', model: '模型',
    coverage: '覆盖', excluded: '排除', truncated: '未覆盖', edited: '已编辑',
    goal: '目标与范围', facts: '事实回顾', practices: '有效做法与阻碍', explanations: '可能解释与未知', questions: '反思问题', nextSteps: '可选下一步',
    observed: '想法里的', interpretation: '解读', hypothesis: '待核实', unknown: '未知', goalMissing: '（项目意图缺失）',
    sourceList: '来源', modified: '已修改', deleted: '已删除', invalid: '来源无效：不在这次的材料里', none: '（无）',
    types: { project: '项目', task: '任务', block: '时间块', session: '专注', entry: '想法' },
    counts: (s: ReviewVersion['snapshot']['stats']) => `任务 ${s.tasks.total} · 计划 ${s.blocks.count} 次 · 专注 ${s.sessions.count} 次 · 想法 ${s.entries.total} 条`,
  },
  en: {
    title: 'Review', generated: 'Generated', status: 'Status', draft: 'Draft', saved: 'Saved', version: 'Version', model: 'Model',
    coverage: 'Coverage', excluded: 'excluded', truncated: 'not covered', edited: 'edited',
    goal: 'Goal and scope', facts: 'What happened', practices: 'What worked and what got in the way', explanations: 'Possible explanations and unknowns',
    questions: 'Questions to reflect on', nextSteps: 'Optional next steps',
    observed: 'noted', interpretation: 'interpretation', hypothesis: 'to check', unknown: 'unknown', goalMissing: '(no project intent)',
    sourceList: 'Sources', modified: 'modified', deleted: 'deleted', invalid: 'invalid source: not in this material', none: '(none)',
    types: { project: 'Project', task: 'Task', block: 'Time block', session: 'Focus', entry: 'Note' },
    counts: (s: ReviewVersion['snapshot']['stats']) => `tasks ${s.tasks.total} · planned ${s.blocks.count} · focus sessions ${s.sessions.count} · notes ${s.entries.total}`,
  },
} as const

/** 一条复盘条目的显示文字：有用户编辑就用编辑后的。 */
function shown(version: ReviewVersion, section: ReviewSection, index: number, original: string): { text: string; edited: boolean } {
  const edit = version.edits[`${section}.${index}`]
  return edit === undefined ? { text: original, edited: false } : { text: edit.text, edited: true }
}

/** Markdown 里的纯文本：去掉行首可能被当成标题、列表的符号影响（只做最少的转义）。 */
function inline(text: string): string {
  return text.replace(/\r\n?/g, '\n').split('\n').map(l => l.replace(/^(\s*)([#>*+-]|\d+\.)\s/, '$1\\$2 ')).join(' ')
}

export function reviewToMarkdown(input: ReviewMarkdownInput): string {
  const t = T[input.locale]
  const v = input.version
  const o = v.output
  const order: Id[] = []
  const cite = (ids: readonly Id[]): string => {
    const marks = ids.map((id) => {
      let n = order.indexOf(id)
      if (n < 0) {
        order.push(id)
        n = order.length - 1
      }
      return `[${n + 1}]`
    })
    return marks.length === 0 ? '' : ` ${marks.join('')}`
  }
  const lines: string[] = []
  lines.push(`# ${t.title} · ${inline(input.scopeLabel)}`)
  lines.push('')
  lines.push(`- ${t.generated}: ${formatLocalDateTime(v.generatedAt, input.tz)}`)
  lines.push(`- ${t.status}: ${input.status === 'saved' ? t.saved : t.draft} · ${t.version} ${v.versionNo}`)
  if (v.model !== null) lines.push(`- ${t.model}: ${inline(v.model.name)}`)
  lines.push(`- ${t.coverage}: ${t.counts(v.snapshot.stats)} · ${t.excluded} ${v.snapshot.excluded.length} · ${t.truncated} ${v.snapshot.truncated.length}`)
  lines.push('')

  const goal = shown(v, 'goal', 0, o.goal.text)
  lines.push(`## ${t.goal}`, '', `${inline(goal.text)}${o.goal.missing ? ` ${t.goalMissing}` : ''}${goal.edited ? ` _(${t.edited})_` : ''}`, '')

  const section = (key: ReviewSection, title: string, items: ReadonlyArray<{ text: string; sources?: Id[]; kind?: string }>): void => {
    lines.push(`## ${title}`, '')
    if (items.length === 0) lines.push(t.none)
    items.forEach((item, i) => {
      const s = shown(v, key, i, item.text)
      const kind = item.kind === undefined ? '' : `[${t[item.kind as 'observed' | 'interpretation' | 'hypothesis' | 'unknown']}] `
      lines.push(`- ${kind}${inline(s.text)}${cite(item.sources ?? [])}${s.edited ? ` _(${t.edited})_` : ''}`)
    })
    lines.push('')
  }
  section('facts', t.facts, o.facts)
  section('practices', t.practices, o.practices)
  section('explanations', t.explanations, o.explanations)
  section('questions', t.questions, o.questions)
  section('nextSteps', t.nextSteps, o.nextSteps)

  lines.push(`## ${t.sourceList}`, '')
  if (order.length === 0) lines.push(t.none)
  order.forEach((id, i) => {
    // id 是模型写的，可能是 __proto__、constructor：普通对象上会取到原型上的东西（不是 undefined），后面读 ref.title 就抛错，
    // 按项目批量导出时一份这样的复盘会让整批失败。只认对象自己的键，查不到的按「来源无效」写。
    const s = Object.hasOwn(input.sources, id) ? input.sources[id] : undefined
    if (s === undefined) {
      // 不在快照里的 ID：模型引用了这次没有发送的材料（复盘页上标「来源无效」），不是被删掉的来源
      lines.push(`${i + 1}. ${inline(id)} (${t.invalid})`)
      return
    }
    const label = s.ref.title ?? s.ref.time ?? ''
    const status = s.status === 'ok' ? '' : ` (${s.status === 'modified' ? t.modified : t.deleted})`
    lines.push(`${i + 1}. ${t.types[s.ref.type]} · ${inline(label)}${status}`)
  })
  lines.push('')
  return lines.join('\n')
}

/** 按项目批量导出：多篇之间用分隔线。 */
export function reviewsToMarkdown(inputs: readonly ReviewMarkdownInput[]): string {
  return inputs.map(reviewToMarkdown).join('\n---\n\n')
}
