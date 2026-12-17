import type { MouseEvent } from 'react'

let dirty = false

export function setDraftDirty(value: boolean) {
  dirty = value
}

export function isDraftDirty() {
  return dirty
}

export function confirmDraftLeave(): boolean {
  if (!dirty) return true
  return window.confirm('Несохранённые изменения будут потеряны. Продолжить?')
}

export function guardDraftNavigation(event: MouseEvent<HTMLAnchorElement>) {
  if (
    event.button === 0 &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.shiftKey &&
    !event.altKey &&
    !confirmDraftLeave()
  )
    event.preventDefault()
}
