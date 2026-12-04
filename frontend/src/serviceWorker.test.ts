import { afterEach, beforeEach, expect, it, vi } from 'vitest'

function setupServiceWorker(controller: ServiceWorker | null) {
  const container = new EventTarget()
  const update = vi.fn(async () => {})
  const registration = {
    active: { state: 'activated' },
    installing: null,
    waiting: null,
    update,
  } as unknown as ServiceWorkerRegistration
  const register = vi.fn(async () => registration)
  Object.assign(container, { controller, register })
  Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: container })
  return { container, register, update }
}

async function loadServiceWorker() {
  vi.resetModules()
  return import('./serviceWorker')
}

class FakeWorker extends EventTarget {
  state: ServiceWorkerState = 'installing'
}

function setupInstallingWorker() {
  const worker = new FakeWorker()
  const registration = {
    active: null,
    installing: worker,
    waiting: null,
    update: vi.fn(async () => {}),
  } as unknown as ServiceWorkerRegistration
  const register = vi.fn(async () => registration)
  Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: { register } })
  return { worker, register }
}

const flush = () => vi.advanceTimersByTimeAsync(0)

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  Reflect.deleteProperty(navigator, 'serviceWorker')
})

it('reloads once on controllerchange when the page started controlled', async () => {
  const { container } = setupServiceWorker({} as ServiceWorker)
  const { watchShellUpdates } = await loadServiceWorker()
  const reload = vi.fn()
  const cleanup = watchShellUpdates({ reload })
  try {
    container.dispatchEvent(new Event('controllerchange'))
    expect(reload).toHaveBeenCalledTimes(1)
    container.dispatchEvent(new Event('controllerchange'))
    expect(reload).toHaveBeenCalledTimes(1)
  } finally {
    cleanup()
  }
})

it('does not reload on a first install without a controller', async () => {
  const { container } = setupServiceWorker(null)
  const { watchShellUpdates } = await loadServiceWorker()
  const reload = vi.fn()
  const cleanup = watchShellUpdates({ reload })
  try {
    container.dispatchEvent(new Event('controllerchange'))
    expect(reload).not.toHaveBeenCalled()
  } finally {
    cleanup()
  }
})

it('resolves registration when the installing worker activates', async () => {
  const { worker, register } = setupInstallingWorker()
  const { registerShell } = await loadServiceWorker()
  const ready = registerShell()
  await flush()
  expect(register).toHaveBeenCalledWith('/service-worker.js', { updateViaCache: 'none' })

  worker.state = 'activated'
  worker.dispatchEvent(new Event('statechange'))
  await expect(ready).resolves.toBe(true)
})

it('resolves registration false when the installing worker becomes redundant', async () => {
  const { worker } = setupInstallingWorker()
  const { registerShell } = await loadServiceWorker()
  const ready = registerShell()
  await flush()

  worker.state = 'redundant'
  worker.dispatchEvent(new Event('statechange'))
  await expect(ready).resolves.toBe(false)
})

it('checks for updates on visibilitychange, online, pageshow, and focus', async () => {
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true)
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
  const { register, update } = setupServiceWorker(null)
  const { watchShellUpdates } = await loadServiceWorker()
  const cleanup = watchShellUpdates({ reload: vi.fn() })
  try {
    document.dispatchEvent(new Event('visibilitychange'))
    await flush()
    expect(register).toHaveBeenCalledWith('/service-worker.js', { updateViaCache: 'none' })
    expect(update).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(5 * 60_000)
    window.dispatchEvent(new Event('online'))
    await flush()
    expect(update).toHaveBeenCalledTimes(2)

    await vi.advanceTimersByTimeAsync(5 * 60_000)
    window.dispatchEvent(new Event('pageshow'))
    await flush()
    expect(update).toHaveBeenCalledTimes(3)

    await vi.advanceTimersByTimeAsync(5 * 60_000)
    window.dispatchEvent(new Event('focus'))
    await flush()
    expect(update).toHaveBeenCalledTimes(4)
  } finally {
    cleanup()
  }
})

it('skips checks while hidden or offline', async () => {
  let online = true
  let hidden = true
  vi.spyOn(navigator, 'onLine', 'get').mockImplementation(() => online)
  vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden)
  const { register, update } = setupServiceWorker(null)
  const { watchShellUpdates } = await loadServiceWorker()
  const cleanup = watchShellUpdates({ reload: vi.fn() })
  try {
    document.dispatchEvent(new Event('visibilitychange'))
    window.dispatchEvent(new Event('focus'))
    await flush()
    expect(register).not.toHaveBeenCalled()

    hidden = false
    online = false
    window.dispatchEvent(new Event('online'))
    window.dispatchEvent(new Event('pageshow'))
    await flush()
    expect(register).not.toHaveBeenCalled()

    online = true
    document.dispatchEvent(new Event('visibilitychange'))
    await flush()
    expect(register).toHaveBeenCalledTimes(1)
    expect(update).toHaveBeenCalledTimes(1)
  } finally {
    cleanup()
  }
})

it('throttles checks to once per five minutes', async () => {
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true)
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
  const { register, update } = setupServiceWorker(null)
  const { watchShellUpdates } = await loadServiceWorker()
  const cleanup = watchShellUpdates({ reload: vi.fn() })
  try {
    document.dispatchEvent(new Event('visibilitychange'))
    await flush()
    expect(register).toHaveBeenCalledTimes(1)
    expect(update).toHaveBeenCalledTimes(1)

    window.dispatchEvent(new Event('focus'))
    window.dispatchEvent(new Event('online'))
    await flush()
    expect(register).toHaveBeenCalledTimes(1)
    expect(update).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(5 * 60_000 - 1_000)
    window.dispatchEvent(new Event('focus'))
    await flush()
    expect(update).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(1_000)
    window.dispatchEvent(new Event('focus'))
    await flush()
    expect(update).toHaveBeenCalledTimes(2)
  } finally {
    cleanup()
  }
})

it('checks again after thirty minutes', async () => {
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true)
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
  const { update } = setupServiceWorker(null)
  const { watchShellUpdates } = await loadServiceWorker()
  const cleanup = watchShellUpdates({ reload: vi.fn() })
  try {
    document.dispatchEvent(new Event('visibilitychange'))
    await flush()
    expect(update).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(30 * 60_000)
    await flush()
    expect(update).toHaveBeenCalledTimes(2)
  } finally {
    cleanup()
  }
})

it('cleanup stops reload and update reactions', async () => {
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true)
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
  const { container, register } = setupServiceWorker({} as ServiceWorker)
  const { watchShellUpdates } = await loadServiceWorker()
  const reload = vi.fn()
  const cleanup = watchShellUpdates({ reload })
  cleanup()

  container.dispatchEvent(new Event('controllerchange'))
  document.dispatchEvent(new Event('visibilitychange'))
  window.dispatchEvent(new Event('online'))
  window.dispatchEvent(new Event('pageshow'))
  window.dispatchEvent(new Event('focus'))
  await vi.advanceTimersByTimeAsync(30 * 60_000)

  expect(reload).not.toHaveBeenCalled()
  expect(register).not.toHaveBeenCalled()
})
