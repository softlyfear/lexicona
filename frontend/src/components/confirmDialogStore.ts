export type ConfirmTone = 'default' | 'danger'

export type ConfirmOptions = {
  title: string
  message?: string
  confirmLabel?: string
  cancelLabel?: string
  tone?: ConfirmTone
}

export type PendingConfirm = ConfirmOptions & {
  id: number
  resolve: (confirmed: boolean) => void
}

let activeConfirm: PendingConfirm | null = null
const listeners = new Set<() => void>()
let confirmSequence = 0

function emit() {
  for (const listener of listeners) listener()
}

export function subscribeConfirmDialog(listener: () => void) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function getConfirmDialog() {
  return activeConfirm
}

export function confirmAction(options: ConfirmOptions): Promise<boolean> {
  return new Promise((resolve) => {
    const previous = activeConfirm
    activeConfirm = { ...options, id: ++confirmSequence, resolve }
    if (previous) previous.resolve(false)
    emit()
  })
}

export function finishConfirm(confirmed: boolean) {
  const request = activeConfirm
  if (!request) return
  activeConfirm = null
  emit()
  request.resolve(confirmed)
}

export function declineActiveConfirm() {
  const request = activeConfirm
  if (!request) return
  activeConfirm = null
  emit()
  request.resolve(false)
}
