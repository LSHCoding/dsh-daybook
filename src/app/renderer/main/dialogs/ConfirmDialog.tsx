// 通用确认对话框（删除、归档、移除、有会话时完成任务……）：按钮顺序跟随 dsh，取消在左、主要动作在右，
// 打开时焦点在默认按钮上，Esc 等于取消按钮。

import type { ReactElement } from 'react'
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
      onClose={resolve(confirm.cancelButton)}
      footer={confirm.buttons.map(button => (
        <button
          key={button.id}
          type="button"
          data-button={button.id}
          data-autofocus={button.id === confirm.defaultButton ? '' : undefined}
          className={`db-button${button.tone === undefined ? '' : ` db-button-${button.tone}`}`}
          onClick={resolve(button.id)}
        >
          {button.label}
        </button>
      ))}
    >
      {confirm.message === undefined ? null : <p className="db-modal-message">{confirm.message}</p>}
    </Modal>
  )
}
