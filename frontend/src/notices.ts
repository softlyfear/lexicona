import { useEffect, useEffectEvent } from 'react'

export const ACTION_NOTICE_MS = 3000

export function useAutoDismiss(value: unknown, dismiss: () => void) {
  const onDismiss = useEffectEvent(dismiss)
  useEffect(() => {
    if (!value) return
    const timer = window.setTimeout(() => onDismiss(), ACTION_NOTICE_MS)
    return () => window.clearTimeout(timer)
  }, [value])
}
