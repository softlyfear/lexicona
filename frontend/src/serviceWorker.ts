const CHECK_INTERVAL = 5 * 60_000
const BACKGROUND_CHECK_INTERVAL = 30 * 60_000

let shellRegistration: Promise<boolean> | undefined
let shellWorker: ServiceWorkerRegistration | undefined

export function registerShell(): Promise<boolean> {
  shellRegistration ??= navigator.serviceWorker
    .register('/service-worker.js', { updateViaCache: 'none' })
    .then(
      (registration) => {
        shellWorker = registration
        if (registration.active) return true
        const worker = registration.installing ?? registration.waiting
        if (!worker) return false
        return new Promise<boolean>((resolve) => {
          const changed = () => {
            if (worker.state !== 'activated' && worker.state !== 'redundant') return
            worker.removeEventListener('statechange', changed)
            resolve(worker.state === 'activated')
          }
          worker.addEventListener('statechange', changed)
          changed()
        })
      },
      () => false,
    )
    .then((ready) => {
      if (!ready) shellRegistration = undefined
      return ready
    })
  return shellRegistration
}

export function watchShellUpdates(options: { reload?: () => void } = {}): () => void {
  const container = navigator.serviceWorker
  if (!container) return () => {}
  const reload = options.reload ?? (() => window.location.reload())
  const controlled = Boolean(container.controller)
  let reloaded = false
  let lastCheck: number | undefined
  let active = true

  const check = () => {
    if (!active || document.hidden || !navigator.onLine) return
    const now = Date.now()
    if (lastCheck !== undefined && now - lastCheck < CHECK_INTERVAL) return
    lastCheck = now
    try {
      void registerShell()
        .then(() => shellWorker?.update())
        .catch(() => {})
    } catch {
      // Registration failures are non-fatal and retried on the next check.
    }
  }

  const onControllerChange = () => {
    if (!controlled || reloaded) return
    reloaded = true
    try {
      reload()
    } catch {
      // A blocked reload leaves the current page usable.
    }
  }

  container.addEventListener('controllerchange', onControllerChange)
  document.addEventListener('visibilitychange', check)
  window.addEventListener('online', check)
  window.addEventListener('pageshow', check)
  window.addEventListener('focus', check)
  const timer = window.setInterval(check, BACKGROUND_CHECK_INTERVAL)

  return () => {
    active = false
    container.removeEventListener('controllerchange', onControllerChange)
    document.removeEventListener('visibilitychange', check)
    window.removeEventListener('online', check)
    window.removeEventListener('pageshow', check)
    window.removeEventListener('focus', check)
    clearInterval(timer)
  }
}
