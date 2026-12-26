import { useEffect, useId, useRef, useSyncExternalStore, type KeyboardEvent } from 'react'
import { createPortal } from 'react-dom'
import ui from './ui.module.css'
import css from './ConfirmDialog.module.css'
import {
  declineActiveConfirm,
  finishConfirm,
  getConfirmDialog,
  subscribeConfirmDialog,
  type ConfirmOptions,
} from './confirmDialogStore'

export type { ConfirmOptions, ConfirmTone } from './confirmDialogStore'

export function ConfirmDialogHost() {
  const request = useSyncExternalStore(subscribeConfirmDialog, getConfirmDialog, getConfirmDialog)
  useEffect(() => declineActiveConfirm, [])
  if (!request) return null
  return createPortal(
    <ConfirmDialog
      key={request.id}
      title={request.title}
      message={request.message}
      confirmLabel={request.confirmLabel}
      cancelLabel={request.cancelLabel}
      tone={request.tone}
      onConfirm={() => finishConfirm(true)}
      onCancel={() => finishConfirm(false)}
    />,
    document.body,
  )
}

export function ConfirmDialog({
  title,
  message,
  confirmLabel = 'Подтвердить',
  cancelLabel = 'Отмена',
  tone = 'default',
  onConfirm,
  onCancel,
}: ConfirmOptions & { onConfirm: () => void; onCancel: () => void }) {
  const titleId = useId()
  const messageId = useId()
  const panel = useRef<HTMLDivElement>(null)
  const confirmButton = useRef<HTMLButtonElement>(null)
  const cancelButton = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const target = tone === 'danger' ? cancelButton.current : confirmButton.current
    target?.focus()
    return () => {
      if (previous?.isConnected) previous.focus()
    }
  }, [tone])

  useEffect(() => {
    const previous = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      document.body.style.overflow = previous
    }
  }, [])

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    // Keep dictionary review and training shortcuts out of modal interactions.
    event.stopPropagation()
    if (event.key === 'Escape') {
      event.preventDefault()
      onCancel()
      return
    }
    if (event.key !== 'Tab') return
    const buttons = panel.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')
    if (!buttons || buttons.length === 0) return
    const first = buttons[0]
    const last = buttons[buttons.length - 1]
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault()
      last.focus()
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault()
      first.focus()
    }
  }

  return (
    <div
      className={css.overlay}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onCancel()
      }}
      onKeyDown={handleKeyDown}
    >
      <div
        ref={panel}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={message ? messageId : undefined}
        className={`${css.dialog} ${tone === 'danger' ? css.danger : ''}`}
      >
        <h2 id={titleId} className={css.title}>
          {title}
        </h2>
        {message && (
          <p id={messageId} className={css.message}>
            {message}
          </p>
        )}
        <div className={css.actions}>
          <button ref={cancelButton} type="button" className={ui.button} onClick={onCancel}>
            {cancelLabel}
          </button>
          <button
            ref={confirmButton}
            type="button"
            className={tone === 'danger' ? `${ui.primary} ${css.confirmDanger}` : ui.primary}
            onClick={onConfirm}
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  )
}
