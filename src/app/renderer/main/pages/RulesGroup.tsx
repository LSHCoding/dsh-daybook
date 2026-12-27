// 设置里的「协作规则」（V0.1.9 talk-spec 9、design-spec 2.3）：规则文件夹、里面有哪些文件、恢复初始版本、内置 Agent 能看到什么、
// 和外部 Agent 的关系。文件点开看内容，改过的能和初始版本比。
// 主进程不监听文件夹：在别的编辑器里改了，窗口回到前面时重读；在对话里改了规则经 data.changed 通知。

import { useEffect, useState, type ReactElement } from 'react'
import { createPortal } from 'react-dom'
import { pluralTalkKey, type TalkKey } from '../../../../shared/i18n/talk.ts'
import { diffLines } from '../../../../shared/line-diff.ts'
import { RULES_MAX_BYTES, type RulesFile, type RulesFileDetail, type RulesInfo } from '../../../../shared/talk.ts'
import type { AgentPrefs, Prefs } from '../../../../shared/types.ts'
import { ruleAbout } from '../../agent/words.ts'
import { run } from '../../api.ts'
import { copyText } from '../../clipboard.ts'
import { describeError, useLocale, useT, useTalkT } from '../../i18n.ts'
import { Button } from '../../ui/Button.tsx'
import { Checkbox } from '../../ui/Checkbox.tsx'
import { Icon } from '../../ui/icons.tsx'
import { MarkdownView } from '../../ui/MarkdownView.tsx'
import { Modal } from '../../ui/Modal.tsx'
import { Segmented } from '../../ui/Segmented.tsx'
import { SettingsDesc, SettingsGroup, SettingsRow } from '../../ui/SettingsRow.tsx'
import { useController, useMain, useQuery } from '../hooks.ts'

const PROBLEM: Readonly<Record<NonNullable<RulesInfo['problem']>, TalkKey>> = {
  'missing': 'talk.rules.problem.missing',
  'no-agents-md': 'talk.rules.problem.noAgents',
  'unreadable': 'talk.rules.problem.unreadable',
}

type Open = { kind: 'file'; file: string } | { kind: 'reset'; files: string[] } | null

export function RulesGroup({ prefs }: { prefs: Prefs }): ReactElement {
  const controller = useController()
  const t = useT()
  const tt = useTalkT()
  const locale = useLocale()
  const platform = useMain(state => state.platform)
  const query = useQuery('rules.info', {}, [])
  const [open, setOpen] = useState<Open>(null)
  const { reload } = query
  useEffect(() => {
    window.addEventListener('focus', reload)
    const off = controller.api.on('data.changed', ({ kinds }) => {
      if (kinds.includes('rules') || kinds.includes('all')) reload()
    })
    return () => {
      window.removeEventListener('focus', reload)
      off()
    }
  }, [controller, reload])

  const info = query.data
  const files = info?.files ?? []
  const changed = files.filter(file => file.initial && file.changed)
  // 列得出文件就是文件夹读得到，读不了的只是里面的 AGENTS.md（多半是编码不对）：照常能打开、能恢复，从这里就能修好
  const usable = info !== null && info.problem !== 'missing' && (info.problem !== 'unreadable' || files.length > 0)

  const act = async (action: () => Promise<unknown>, done?: TalkKey): Promise<void> => {
    try {
      await action()
      if (done !== undefined) controller.toast(tt(done))
    } catch (error: unknown) {
      controller.toastError(error)
    }
    reload()
  }
  // 换文件夹在主进程里改了偏好（rulesDir），偏好变化不推送：跟着重读一次
  const pick = async (method: 'rules.pick' | 'rules.useDefault'): Promise<void> => {
    await controller.api.call(method, {})
    await controller.refreshPrefs()
  }
  const reset = async (names: string[]): Promise<void> => {
    close()
    try {
      await controller.api.call('rules.reset', { files: names })
      controller.toast(names.length === 0
        ? tt('talk.rules.filled')
        : tt(pluralTalkKey(locale, 'talk.rules.reset.done', names.length), { count: names.length }))
    } catch (error: unknown) {
      controller.toastError(error)
    }
    reload()
  }
  const setVisibility = async (visibility: AgentPrefs['visibility']): Promise<void> => {
    await controller.updatePrefs({ agent: { ...prefs.agent, visibility } })
  }
  const copy = async (path: string): Promise<void> => {
    if (await copyText(path)) controller.toast(tt('talk.rules.pathCopied'))
    else controller.toast(tt('talk.rules.pathCopyFailed'), 'error')
  }
  const stateOf = (file: RulesFile): ReactElement => (file.skipped
    ? <span className="db-rules-state" data-tone="warn">{tt('talk.rules.skipped')}</span>
    : <span className="db-rules-state">{file.changed ? tt('talk.rules.changed') : ''}</span>)
  const close = (): void => {
    setOpen(null)
  }

  return (
    <SettingsGroup id="rules" title={tt('talk.rules.title')} intro={tt('talk.rules.intro')}>
      <SettingsRow
        title={tt('talk.rules.folder')}
        rowId="rules-folder"
        desc={(
          <>
            {info === null ? null : <SettingsDesc path>{info.dir}</SettingsDesc>}
            {info === null || info.problem === null ? null : <SettingsDesc tone="warn" role="alert">{tt(PROBLEM[info.problem])}</SettingsDesc>}
            {query.error === null ? null : <SettingsDesc tone="error" role="alert">{t('common.loadFailed', { reason: describeError(locale, query.error) })}</SettingsDesc>}
          </>
        )}
      >
        {info?.problem === 'no-agents-md'
          ? <Button label={tt('talk.rules.fill')} onClick={() => { run(act(() => controller.api.call('rules.reset', { files: [] }), 'talk.rules.filled')) }} />
          : null}
        {info === null || info.isDefault ? null : <Button variant="quiet" label={tt('talk.rules.useDefault')} onClick={() => { run(act(() => pick('rules.useDefault'))) }} />}
        <Button label={tt('talk.rules.pick')} onClick={() => { run(act(() => pick('rules.pick'))) }} />
        <Button label={tt(platform === 'win32' ? 'talk.rules.openWin' : 'talk.rules.open')} disabled={!usable} onClick={() => { run(act(() => controller.api.call('rules.open', {}))) }} />
      </SettingsRow>
      {files.length === 0
        ? null
        : (
          <ul className="db-rules" aria-label={tt('talk.rules.files')}>
            {files.map((file) => {
              const about = file.initial ? ruleAbout(locale, file.file) : null
              return (
                <li key={file.file}>
                  <button type="button" aria-haspopup="dialog" onClick={() => { setOpen({ kind: 'file', file: file.file }) }}>
                    <span className="db-rules-name db-truncate">{file.file}</span>
                    <span className="db-rules-about db-truncate">{about ?? (file.initial ? '' : tt('talk.rules.own'))}</span>
                    {stateOf(file)}
                    <Icon name="chevron-right" className="db-icon-12" />
                  </button>
                </li>
              )
            })}
          </ul>
        )}
      {files.some(file => file.skipped)
        ? <div className="db-settings-inline"><SettingsDesc tone="warn">{tt('talk.rules.skippedHint', { max: RULES_MAX_BYTES / 1024 })}</SettingsDesc></div>
        : null}
      <SettingsRow
        title={tt('talk.rules.reset.row')}
        rowId="rules-reset"
        desc={<SettingsDesc>{changed.length === 0 ? tt('talk.rules.reset.none') : tt(pluralTalkKey(locale, 'talk.rules.reset.some', changed.length), { count: changed.length })}</SettingsDesc>}
      >
        {/* 打开时记下是哪几个：对话框开着时清单不跟着变 */}
        <Button label={tt('talk.rules.reset.button')} disabled={!usable} onClick={() => { setOpen({ kind: 'reset', files: changed.map(file => file.file) }) }} />
      </SettingsRow>
      <SettingsRow
        title={tt('talk.rules.visibility')}
        rowId="rules-visibility"
        desc={(
          <>
            <SettingsDesc>{tt('talk.rules.visibility.basic')}</SettingsDesc>
            <SettingsDesc>{tt('talk.rules.visibility.full')}</SettingsDesc>
          </>
        )}
      >
        <Segmented<AgentPrefs['visibility']>
          mode="radio"
          className="db-settings-radios"
          label={tt('talk.rules.visibility')}
          value={prefs.agent.visibility}
          items={[{ value: 'basic', label: t('settings.mcp.visibility.basic') }, { value: 'full', label: t('settings.mcp.visibility.full') }]}
          onChange={(visibility) => {
            run(setVisibility(visibility))
          }}
        />
      </SettingsRow>
      <SettingsRow title={tt('talk.rules.others')} rowId="rules-others" desc={<SettingsDesc>{tt('talk.rules.others.desc')}</SettingsDesc>}>
        <Button label={tt('talk.rules.copyPath')} disabled={info === null} onClick={() => { if (info !== null) run(copy(info.dir)) }} />
      </SettingsRow>
      {/* 遮罩是 absolute 定位：挂到 .db-app 上才盖住整个窗口（和别的对话框一致） */}
      {open === null
        ? null
        : createPortal(
          open.kind === 'file'
            ? <FileDialog file={open.file} onClose={close} />
            : <ResetDialog files={open.files} onClose={close} onReset={(files) => { run(reset(files)) }} />,
          document.querySelector('.db-app') ?? document.body,
        )}
    </SettingsGroup>
  )
}

/** 一个文件的内容；和初始版本不一样的多一档「改了哪些」。 */
function FileDialog({ file, onClose }: { file: string; onClose: () => void }): ReactElement {
  const t = useT()
  const tt = useTalkT()
  const locale = useLocale()
  const query = useQuery('rules.read', { file }, [])
  const [view, setView] = useState<'text' | 'diff'>('text')
  const rule = query.data
  const comparable = rule !== null && rule.initial !== null && rule.initial !== rule.text
  return (
    <Modal title={file} width={680} closeButton closeOnBackdrop onClose={onClose} footer={<Button label={t('common.close')} data-autofocus="" onClick={onClose} />}>
      <div className="db-rules-head">
        <p>{rule !== null && rule.initial !== null ? ruleAbout(locale, file) : ''}</p>
        {comparable
          ? (
            <Segmented<'text' | 'diff'>
              mode="radio"
              className="db-settings-radios"
              label={tt('talk.rules.file.view')}
              value={view}
              items={[{ value: 'text', label: tt('talk.rules.file.now') }, { value: 'diff', label: tt('talk.rules.file.diff') }]}
              onChange={setView}
            />
          )
          : null}
      </div>
      <div className="db-rules-body" tabIndex={0} aria-label={tt('talk.rules.file.content', { file })}>
        {query.error !== null
          ? <p role="alert">{t('common.loadFailed', { reason: describeError(locale, query.error) })}</p>
          : rule === null ? null : view === 'diff' && comparable ? <Diff rule={rule} /> : <RuleBody text={rule.text} />}
      </div>
      <p className="db-settings-desc">{tt('talk.rules.file.hint')}</p>
    </Modal>
  )
}

/** 规则里有表格，MarkdownView 不画表格：表格单独画，其余照常。 */
function RuleBody({ text }: { text: string }): ReactElement {
  const parts: Array<{ table: boolean; lines: string[] }> = []
  for (const line of text.split('\n')) {
    const table = line.startsWith('|')
    const last = parts.at(-1)
    if (last?.table === table) last.lines.push(line)
    else parts.push({ table, lines: [line] })
  }
  const cells = (line: string): string[] => line.replace(/^\||\|\s*$/g, '').split('|').map(cell => cell.trim())
  return (
    <>
      {parts.map((part, index) => (part.table
        ? (
          <table key={index}>
            <thead><tr>{cells(part.lines[0] ?? '').map((cell, at) => <th key={at}>{cell}</th>)}</tr></thead>
            {/* 第二行是 |---| 分隔线 */}
            <tbody>
              {part.lines.slice(2).map((line, row) => (
                <tr key={row}>{cells(line).map((cell, at) => <td key={at}><MarkdownView text={cell} /></td>)}</tr>
              ))}
            </tbody>
          </table>
        )
        : <MarkdownView key={index} text={part.lines.join('\n')} />))}
    </>
  )
}

/** 和初始版本比。back 是恢复时看的：方向反过来，你加的会去掉，你删的会回来。 */
function Diff({ rule, back = false }: { rule: RulesFileDetail; back?: boolean }): ReactElement {
  const initial = rule.initial ?? ''
  const lines = (back ? diffLines(rule.text, initial) : diffLines(initial, rule.text)).filter(line => line.text.trim() !== '')
  // 只留改动和上下各一行，中间断开的地方画一道省略
  const near = lines.map((line, index) => line.type !== 'same' || [index - 1, index + 1].some(at => (lines[at]?.type ?? 'same') !== 'same'))
  return (
    <div className="db-rules-lines">
      {lines.map((line, index) => {
        if (near[index] !== true) return near[index - 1] === true ? <span key={index}>…</span> : null
        return (
          <span key={index} data-type={line.type}>
            <i aria-hidden="true">{line.type === 'add' ? '+' : line.type === 'del' ? '−' : ''}</i>
            {line.text}
          </span>
        )
      })}
    </div>
  )
}

/** 逐个文件比对：默认都不勾，勾上的才覆盖；删掉的初始文件主进程会一起补回来。 */
function ResetDialog({ files, onClose, onReset }: {
  files: string[]
  onClose: () => void
  onReset: (files: string[]) => void
}): ReactElement {
  const t = useT()
  const tt = useTalkT()
  const locale = useLocale()
  const [picked, setPicked] = useState<readonly string[]>([])
  const label = picked.length === 0 ? tt('talk.rules.fill') : tt(pluralTalkKey(locale, 'talk.rules.reset.confirm', picked.length), { count: picked.length })
  return (
    <Modal
      title={tt('talk.rules.reset.row')}
      width={680}
      onClose={onClose}
      footer={(
        <>
          <Button label={t('common.cancel')} data-autofocus="" onClick={onClose} />
          <Button {...(picked.length === 0 ? {} : { variant: 'danger' as const })} label={label} onClick={() => { onReset([...picked]) }} />
        </>
      )}
    >
      <p className="db-settings-desc">{tt(files.length === 0 ? 'talk.rules.reset.fillNote' : 'talk.rules.reset.note')}</p>
      <ul className="db-rules-reset">
        {files.map(file => (
          <li key={file}>
            <label>
              <Checkbox
                checked={picked.includes(file)}
                onChange={(on) => {
                  setPicked(on ? [...picked, file] : picked.filter(one => one !== file))
                }}
              />
              <span>{file}</span>
            </label>
            <ResetDiff file={file} />
          </li>
        ))}
      </ul>
    </Modal>
  )
}

function ResetDiff({ file }: { file: string }): ReactElement | null {
  const { data } = useQuery('rules.read', { file }, [])
  return data === null ? null : <Diff rule={data} back />
}
