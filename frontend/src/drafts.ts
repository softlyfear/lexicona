import { useCallback, type MouseEvent } from 'react'
import { useNavigate } from 'react-router'
import { confirmAction } from './components/confirmDialogStore'

let dirty = false

export function setDraftDirty(value: boolean) {
  dirty = value
}

export function isDraftDirty() {
  return dirty
}

export async function confirmDraftLeave(confirm = confirmAction): Promise<boolean> {
  if (!dirty) return true
  return confirm({
    title: 'Несохранённые изменения',
    message: 'Несохранённые изменения будут потеряны. Продолжить?',
    confirmLabel: 'Продолжить',
    tone: 'danger',
  })
}

export function useDraftNavigationGuard() {
  const navigate = useNavigate()
  return useCallback(
    (event: MouseEvent<HTMLAnchorElement>) => {
      if (
        event.button !== 0 ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey ||
        event.altKey ||
        !dirty
      )
        return
      event.preventDefault()
      const to = event.currentTarget.getAttribute('href')
      if (!to) return
      void confirmDraftLeave().then((leave) => {
        if (leave) navigate(to)
      })
    },
    [navigate],
  )
}
