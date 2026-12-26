import { useId, useLayoutEffect } from 'react'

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
  owner?: string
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

// The portal outlives the initiating view. Never leave its data or action behind.
export function useConfirmAction(scope?: string) {
  const owner = useId()
  useLayoutEffect(
    () => () => {
      if (activeConfirm?.owner === owner) declineActiveConfirm()
    },
    [owner, scope],
  )
  return (options: ConfirmOptions) => confirmAction(options, owner)
}

export function confirmAction(options: ConfirmOptions, owner?: string): Promise<boolean> {
  return new Promise((resolve) => {
    const previous = activeConfirm
    activeConfirm = { ...options, owner, id: ++confirmSequence, resolve }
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
