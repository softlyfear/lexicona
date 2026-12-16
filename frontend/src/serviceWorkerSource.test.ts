// @vitest-environment node
// Node built-ins are available at test runtime, but the app tsconfig excludes Node globals.
// @ts-expect-error TS2591
import { readFileSync as readNodeFile } from 'node:fs'
// @ts-expect-error TS2591
import { createContext as createNodeContext, runInContext as runNodeScript } from 'node:vm'
import { expect, it, vi } from 'vitest'

const readText = readNodeFile as (path: URL) => string
const createSandbox = createNodeContext as (sandbox: object) => object
const runScript = runNodeScript as (code: string, sandbox: object) => unknown

const source = readText(new URL('../service-worker.js', import.meta.url))
const releaseFiles = ['/index.html', '/manifest.webmanifest']

type WorkerEvent = { waitUntil: (promise: Promise<unknown>) => void }
type WorkerHandler = (event: WorkerEvent) => void
type FakeWindowClient = {
  url: string
  navigate: (url: string) => Promise<unknown>
}

class FakeRequest {
  url: string
  constructor(url: string) {
    this.url = url
  }
}

function loadWorker(
  options: {
    cacheKeys?: string[]
    windowClients?: FakeWindowClient[]
    addAll?: () => Promise<void>
  } = {},
) {
  const handlers = new Map<string, WorkerHandler>()
  const order: string[] = []
  const cache = {
    addAll: vi.fn(async (requests: FakeRequest[]) => {
      order.push('addAll')
      await options.addAll?.()
      return requests
    }),
  }
  const caches = {
    open: vi.fn(async (name: string) => {
      order.push(`open:${name}`)
      return cache
    }),
    keys: vi.fn(async () => options.cacheKeys ?? []),
    delete: vi.fn(async (name: string) => {
      order.push(`delete:${name}`)
      return true
    }),
    match: vi.fn(async () => undefined),
  }
  const windowClients = (options.windowClients ?? []).map((client) => ({
    url: client.url,
    navigate: vi.fn(async (url: string) => {
      order.push(`navigate:${url}`)
      return client.navigate(url)
    }),
  }))
  const self = {
    location: { origin: 'https://lexicona.test' },
    addEventListener: vi.fn((type: string, handler: WorkerHandler) => {
      handlers.set(type, handler)
    }),
    skipWaiting: vi.fn(async () => {
      order.push('skipWaiting')
    }),
    clients: {
      claim: vi.fn(async () => {
        order.push('claim')
      }),
      matchAll: vi.fn(async () => {
        order.push('matchAll')
        return windowClients
      }),
    },
  }
  const fetch = vi.fn()
  const context = createSandbox({
    self,
    caches,
    Request: FakeRequest,
    URL,
    fetch,
  })
  runScript(
    `const version = 'test'\nconst publicFiles = ${JSON.stringify(releaseFiles)}\n${source}`,
    context,
  )
  return { handlers, order, cache, caches, self, fetch }
}

it('still opens the online app when shell storage fails', async () => {
  const { handlers, caches, fetch } = loadWorker()
  caches.open.mockRejectedValueOnce(new Error('storage unavailable'))
  fetch.mockResolvedValue('online shell')
  const request = { url: 'https://lexicona.test/training', method: 'GET', mode: 'navigate' }
  const response = new Promise((resolve) => {
    const event = { request, respondWith: resolve, waitUntil: vi.fn() }
    handlers.get('fetch')!(event)
  })

  await expect(response).resolves.toBe('online shell')
  expect(fetch).toHaveBeenCalledExactlyOnceWith(request)
})

function start(handlers: Map<string, WorkerHandler>, type: string) {
  let pending: Promise<unknown> | undefined
  const handler = handlers.get(type)
  if (!handler) throw new Error(`missing ${type} handler`)
  handler({ waitUntil: (promise) => (pending = promise) })
  if (!pending) throw new Error(`${type} handler did not wait`)
  return pending
}

async function dispatch(handlers: Map<string, WorkerHandler>, type: string) {
  await start(handlers, type)
}

it('caches the complete release before calling skipWaiting', async () => {
  let resolveAddAll: (() => void) | undefined
  const { handlers, order, cache, self } = loadWorker({
    addAll: () =>
      new Promise<void>((resolve) => {
        resolveAddAll = resolve
      }),
  })
  const installation = start(handlers, 'install')

  await vi.waitFor(() => expect(cache.addAll).toHaveBeenCalledTimes(1))
  const requests = cache.addAll.mock.calls[0]?.[0] ?? []
  expect(requests.map((request) => request.url)).toEqual(releaseFiles)
  expect(self.skipWaiting).not.toHaveBeenCalled()

  resolveAddAll?.()
  await installation
  expect(self.skipWaiting).toHaveBeenCalledTimes(1)
  expect(order).toEqual(['open:lexicona-shell-test', 'addAll', 'skipWaiting'])
})

it('claims clients without deleting or navigating on a first install', async () => {
  const windowClient = { url: 'https://lexicona.test/', navigate: vi.fn(async () => null) }
  const { handlers, order, caches, self } = loadWorker({ windowClients: [windowClient] })
  await dispatch(handlers, 'activate')

  expect(caches.delete).not.toHaveBeenCalled()
  expect(self.clients.claim).toHaveBeenCalledTimes(1)
  expect(self.clients.matchAll).not.toHaveBeenCalled()
  expect(windowClient.navigate).not.toHaveBeenCalled()
  expect(order).toEqual(['claim'])
})

it('deletes stale shells, claims clients, then navigates windows on upgrade', async () => {
  const training = { url: 'https://lexicona.test/training', navigate: vi.fn(async () => null) }
  const settings = { url: 'https://lexicona.test/settings', navigate: vi.fn(async () => null) }
  const { handlers, order, caches, self } = loadWorker({
    cacheKeys: ['lexicona-shell-old', 'lexicona-shell-test', 'other-cache'],
    windowClients: [training, settings],
  })
  await dispatch(handlers, 'activate')

  expect(caches.delete).toHaveBeenCalledTimes(1)
  expect(caches.delete).toHaveBeenCalledWith('lexicona-shell-old')
  expect(self.clients.claim).toHaveBeenCalledTimes(1)
  expect(self.clients.matchAll).toHaveBeenCalledWith({ type: 'window' })
  expect(training.navigate).toHaveBeenCalledWith(training.url)
  expect(settings.navigate).toHaveBeenCalledWith(settings.url)
  expect(order).toEqual([
    'delete:lexicona-shell-old',
    'claim',
    'matchAll',
    'navigate:https://lexicona.test/training',
    'navigate:https://lexicona.test/settings',
  ])
})

it('keeps activation successful when a window navigation rejects', async () => {
  const failing = {
    url: 'https://lexicona.test/',
    navigate: vi.fn(async () => {
      throw new Error('navigation blocked')
    }),
  }
  const working = {
    url: 'https://lexicona.test/training',
    navigate: vi.fn(async () => null),
  }
  const { handlers, caches, self } = loadWorker({
    cacheKeys: ['lexicona-shell-old'],
    windowClients: [failing, working],
  })

  await expect(dispatch(handlers, 'activate')).resolves.toBeUndefined()
  expect(caches.delete).toHaveBeenCalledWith('lexicona-shell-old')
  expect(self.clients.claim).toHaveBeenCalledTimes(1)
  expect(failing.navigate).toHaveBeenCalledTimes(1)
  expect(working.navigate).toHaveBeenCalledTimes(1)
})
