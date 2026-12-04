import { createContext } from 'react'

export const AiTranslationAccess = createContext<{
  enabled: boolean
  onDenied?: () => void
}>({ enabled: false })
