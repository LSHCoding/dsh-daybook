// 通用确认对话框（删除、归档、移除、有会话时完成任务……）：alertdialog，按钮顺序跟随 dsh，取消在左、主要动作在右，
// 打开时焦点在默认按钮上（删除类默认「取消」），Esc 等于取消按钮。
// 写法（notes 12 节 36 条）：问句标题 + 引文 / 名字行 + 影响表 + 脚注；危险按钮用实心红（danger-solid）。

import { Fragment, type ReactElement } from 'react'
import { ImpactList } from '../../ui/ImpactList.tsx'
import { Modal } from '../../ui/Modal.tsx'
import type { ConfirmState } from '../controller.ts'
import { useController, useMain } from '../hooks.ts'

export function ConfirmHost(): ReactElement | null {
  const confirm = useMain(state => state.confirm)
  // 每个确认用自己的 id 做 key：前一个关掉、下一个接着打开时焦点重新开始。
  return confirm === null ? null : <ConfirmDialog key={confirm.id} confirm={confirm} />
}

function ConfirmDialog({ confirm }: { confirm: ConfirmState }): ReactElement {
  const controller = useController()
  const resolve = (button: string) => () => {
    controller.resolveConfirm(confirm.id, button)
  }
  return (
    <Modal
      title={confirm.title}
      role="alertdialog"
      onClose={resolve(confirm.cancelButton)}
      // 三个按钮时取消单独在左（原型 .db-spacer）；两个按钮都靠右。
      footer={confirm.buttons.map((button, index) => (
        <Fragment key={button.id}>
          {index === 1 && confirm.buttons.length >= 3 ? <span className="db-spacer" /> : null}
          <button
            type="button"
            data-button={button.id}
            data-autofocus={button.id === confirm.defaultButton ? '' : undefined}
            className={`db-btn${button.tone === 'danger' ? ' db-btn-danger-solid' : button.tone === 'primary' ? ' db-btn-primary' : ''}`}
            onClick={resolve(button.id)}
          >
            {button.label}
          </button>
        </Fragment>
      ))}
    >
      {confirm.quote === undefined ? null : confirm.quoteBlock === true ? <p className="db-modal-quote">{confirm.quote}</p> : <b className="db-modal-object">{confirm.quote}</b>}
      {confirm.message === undefined ? null : <p className="db-modal-message">{confirm.message}</p>}
      {confirm.impact === undefined ? null : <ImpactList rows={confirm.impact} />}
      {confirm.footnote === undefined ? null : <p className="db-modal-note">{confirm.footnote}</p>}
    </Modal>
  )
}
