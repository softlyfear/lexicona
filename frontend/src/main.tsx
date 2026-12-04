import { QueryClientProvider } from '@tanstack/react-query'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App'
import { listenForInstall } from './install'
import { queryClient } from './session'
import { watchShellUpdates } from './serviceWorker'
import './theme.css'

listenForInstall()
if (import.meta.env.PROD && navigator.serviceWorker) watchShellUpdates()

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <App />
    </QueryClientProvider>
  </StrictMode>,
)
