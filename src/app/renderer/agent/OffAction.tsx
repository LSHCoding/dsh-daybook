// 说不了话时能做的那一件事，按原因给：打开 dsh 只在它没开、没有模型、Agent 用不了时有用；选定的 profile 不在线就改用在线的那个，
// 几个里要挑、还没选过就去设置里选。从不自动换用别的 profile（D30）。
// 小窗能调的方法有限，换发送目标要到主窗口的设置里。

import type { ReactElement } from 'react'
import { run } from '../api.ts'
import { useTalkT } from '../i18n.ts'
import { useController } from '../main/hooks.ts'
import { requestSettingsFocus } from '../main/pages/settings-focus.ts'
import { closeFloat, IN_CAPTURE, leave, openDsh, useAgent } from './client.ts'

/** 去设置里的那一节。小窗开不了设置，打开主窗口的设置页，自己收起。 */
export function useSettings(): (row: 'rules' | 'target') => void {
  const controller = useController()
  return (row) => {
    if (IN_CAPTURE) { controller.api.window.openMain({ name: 'settings' }); leave() } else { closeFloat(); requestSettingsFocus(controller, row) }
  }
}

export function OffAction({ main = false }: { main?: boolean }): ReactElement | null {
  const controller = useController()
  const t = useTalkT()
  const toSettings = useSettings()
  const { off, others } = useAgent(s => s.status)
  const link = (label: string, onClick: () => void): ReactElement => <button type="button" className="db-ag-link" data-main={main ? '' : undefined} onClick={onClick}>{label}</button>
  const [other] = others
  if (off === null || off === 'connecting') return null
  if (off === 'offline' || off === 'no-model' || off === 'no-agent') return link(t('talk.problem.openDsh'), () => { run(openDsh()) })
  if (off === 'profile' && other !== undefined && others.length === 1 && !IN_CAPTURE) return link(t('talk.off.use', { profile: other.profile }), () => { run(controller.selectHost(other)) })
  return link(t(off === 'error' ? 'talk.off.settings' : 'talk.off.choose'), () => { toSettings('target') })
}
