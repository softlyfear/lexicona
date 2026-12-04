import { QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { StrictMode } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { api, setCsrfToken, type AdminTrainingSession, type AdminUser, type Session } from './api'
import { App } from './App'
import { summaryFixture } from './pages/trainingSummaryFixture'
import { queryClient, rememberSession } from './session'

vi.mock('./pages/WordsPage', () => ({ WordsPage: () => <h1>Словарь</h1> }))

const actor: Session = {
  user: {
    id: 'manager',
    login: 'manager',
    difficulty: 'medium',
    is_admin: true,
    ai_translation_enabled: false,
  },
  csrf_token: 'manager-csrf',
}
const accounts: AdminUser[] = ['one', 'two'].map((id) => ({
  id,
  login: `owner-${id}`,
  display_name: null,
  difficulty: 'medium',
  is_admin: false,
  is_blocked: id === 'one',
  ai_translation_enabled: false,
  ai_translation_override: null,
}))
const active: AdminTrainingSession = {
  id: 'online-one',
  mode: 'choice',
  direction: 'en_ru',
  purpose: 'scheduled',
  status: 'active',
  created_at: '2026-11-30T12:15:00Z',
  finished_at: null,
  is_offline: false,
}
const finished = { ...active, status: 'finished', finished_at: '2026-11-30T12:17:00Z' }
const offline = { ...active, id: 'offline-one', is_offline: true }
const other = { ...active, id: 'online-two' }

const base = (owner = 'one') => `/api/admin/users/${owner}/training/sessions`
const list = (owner = 'one', offset = 0) => `${base(owner)}?offset=${offset}&limit=50`
const detail = (row = active, owner = 'one') => `${base(owner)}/${row.id}`
const finishPath = `${detail()}/finish`
const button = (name: string) => screen.getByRole('button', { name })
const page = (items: AdminTrainingSession[], next_offset: number | null = null) =>
  Response.json({ items, next_offset })
const results = (session = active) =>
  Response.json({
    session,
    summary: {
      ...summaryFixture({ answered: 1, pending: 2 }, { unknown: 1, not_attempted: 2 }),
      id: session.id,
    },
  })

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((success) => {
    resolve = success
  })
  return { promise, resolve }
}

const request = vi.fn<typeof fetch>()

function mountApp(strict = false) {
  const app = (
    <QueryClientProvider client={queryClient}>
      <App />
    </QueryClientProvider>
  )
  render(strict ? <StrictMode>{app}</StrictMode> : app)
}

async function selectTarget(id = 'one') {
  const selector = await screen.findByRole('combobox', { name: 'Аккаунт' })
  fireEvent.change(selector, { target: { value: id } })
}

async function openSession(row = active) {
  fireEvent.click(await screen.findByRole('button', { name: `Итоги: сессия ${row.id}` }))
  return screen.findByRole('region', { name: 'Первые ответы' })
}

async function openConfirmation() {
  await openSession()
  fireEvent.click(button('Завершить тренировку'))
  return screen.getByRole('form', { name: 'Завершение тренировки' })
}

const posts = () => request.mock.calls.filter(([, options]) => options?.method === 'POST')
const paths = () =>
  request.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith('/api/admin/'))

beforeEach(() => {
  window.history.replaceState(null, '', '/admin/training')
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true)
  vi.spyOn(api, 'listAdminUsers').mockResolvedValue(accounts)
  vi.stubGlobal('fetch', request)
})

afterEach(() => {
  cleanup()
  queryClient.clear()
  localStorage.clear()
  sessionStorage.clear()
  setCsrfToken('')
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  request.mockReset()
  window.history.replaceState(null, '', '/')
})

it('keeps the training tab and API unavailable to a regular user', async () => {
  rememberSession({ ...actor, user: { ...actor.user, is_admin: false } })
  mountApp()
  expect(await screen.findByRole('heading', { name: 'Словарь' })).toBeVisible()
  expect(screen.queryByRole('link', { name: 'Тренировки' })).not.toBeInTheDocument()
  expect(api.listAdminUsers).not.toHaveBeenCalled()
  expect(paths()).toEqual([])
})

it('shows a retired offline track as replaced without marking it finished', async () => {
  const retired = { ...offline, offline_retired: true }
  rememberSession(actor)
  request.mockImplementation(async (url) => {
    if (url === list()) return page([retired])
    if (url === detail(retired)) return results(retired)
    throw new Error('Unexpected request')
  })
  mountApp()
  await selectTarget()
  expect(await screen.findByText('Заменена на устройстве · Офлайн')).toBeVisible()
  await openSession(retired)
  expect(screen.getAllByText('Заменена на устройстве · Офлайн').length).toBeGreaterThan(0)
  expect(screen.queryByText('Завершена · Офлайн')).not.toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Завершить тренировку' })).not.toBeInTheDocument()
})

it('paginates only after explicit selection and displays server aggregates without scoring missing events', async () => {
  window.history.replaceState(null, '', '/admin/tags')
  rememberSession(actor)
  request.mockImplementation(async (url) => {
    if (url === list()) return page([active], 50)
    if (url === list('one', 50)) return page([offline])
    if (url === detail(offline)) return results(offline)
    throw new Error('Unexpected request')
  })
  mountApp()
  const user = userEvent.setup()
  const tab = screen.getByRole('link', { name: 'Тренировки' })
  tab.focus()
  await user.keyboard('{Enter}')
  expect(tab).toHaveAttribute('aria-current', 'page')
  const selector = await screen.findByRole('combobox', { name: 'Аккаунт' })
  expect(selector).toHaveValue('')
  expect(request).not.toHaveBeenCalled()

  await user.selectOptions(selector, 'one')
  const next = await screen.findByRole('button', { name: 'Далее' })
  next.focus()
  await user.keyboard('{Enter}')
  expect(await screen.findByText('Страница 2')).toBeVisible()
  expect(await screen.findByText('Активна · Офлайн')).toBeVisible()
  expect(button('Далее')).toBeDisabled()
  const first = await openSession(offline)
  expect(within(first).getByText('Нет данных').nextElementSibling).toHaveTextContent('1')
  expect(within(first).getByText('Неверно').nextElementSibling).toHaveTextContent('0')
  expect(within(first).getByText('Точность').nextElementSibling).toHaveTextContent('—')
  expect(screen.getByText('Ожидают ответа').nextElementSibling).toHaveTextContent('2')
  expect(screen.queryByRole('button', { name: 'Завершить тренировку' })).not.toBeInTheDocument()
  await user.click(button('К списку тренировок'))
  await user.click(button('Назад'))
  expect(await screen.findByRole('button', { name: `Итоги: сессия ${active.id}` })).toBeVisible()
  expect(paths()).toEqual([list(), list('one', 50), detail(offline), list()])
  expect(window.location.search).toBe('')
  expect(JSON.stringify({ ...sessionStorage, ...localStorage })).not.toContain(offline.id)
})

it('confirms by keyboard and posts the target and CSRF once, accepting only the terminal response', async () => {
  rememberSession(actor)
  const sent = deferred<Response>()
  let row = active
  request.mockImplementation(async (url) => {
    if (url === list()) return page([row])
    if (url === detail()) return results(row)
    if (url === finishPath) return sent.promise
    throw new Error('Unexpected request')
  })
  mountApp()
  await selectTarget()
  await openSession()
  const user = userEvent.setup()
  const action = button('Завершить тренировку')
  action.focus()
  await user.keyboard('{Enter}')
  expect(screen.getByRole('heading', { name: 'Завершение тренировки' })).toHaveFocus()
  expect(screen.getByText('Завершить сессию «online-one» аккаунта «owner-one»?')).toBeVisible()
  await user.click(button('Отмена'))
  expect(posts()).toHaveLength(0)
  await user.click(button('Завершить тренировку'))
  await user.keyboard('{Tab}{Enter}')
  expect(button('Подтвердить завершение')).toBeDisabled()
  fireEvent.submit(screen.getByRole('form', { name: 'Завершение тренировки' }))
  expect(posts()).toEqual([
    [
      finishPath,
      expect.objectContaining({
        method: 'POST',
        credentials: 'same-origin',
        redirect: 'error',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': actor.csrf_token },
        body: JSON.stringify({ confirm: true }),
      }),
    ],
  ])
  expect(screen.queryByText('Тренировка завершена.')).not.toBeInTheDocument()
  row = finished
  await act(async () => sent.resolve(Response.json(finished)))
  expect(await screen.findByText('Тренировка завершена.')).toBeVisible()
  expect(await screen.findByText('Завершена · Онлайн')).toBeVisible()
  expect(screen.getByText('Без ответа')).toBeVisible()
  expect(screen.queryByText('Ожидают ответа')).not.toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Завершить тренировку' })).not.toBeInTheDocument()
  expect(paths()).toEqual([list(), detail(), finishPath, detail(), list()])
})

it('does not confirm a finish when the post and freshly read session disagree', async () => {
  rememberSession(actor)
  request.mockImplementation(async (url) => {
    if (url === list()) return page([active])
    if (url === detail()) return results(active)
    if (url === finishPath) return Response.json(finished)
    throw new Error('Unexpected request')
  })
  mountApp()
  await selectTarget()
  await openConfirmation()
  fireEvent.click(button('Подтвердить завершение'))
  expect(await screen.findByRole('alert')).toHaveTextContent('Не удалось подтвердить завершение')
  expect(screen.getByText('Активна · Онлайн')).toBeVisible()
  expect(screen.queryByText('Тренировка завершена.')).not.toBeInTheDocument()
  expect(posts()).toHaveLength(1)
  expect(paths()).toEqual([list(), detail(), finishPath, detail(), list()])
})

it.each([
  ['non-200 success', () => Response.json(finished, { status: 202 })],
  ['mismatched id', () => Response.json({ ...finished, id: other.id })],
  ['nonterminal status', () => Response.json({ ...finished, status: 'active' })],
  ['missing finish timestamp', () => Response.json({ ...finished, finished_at: null })],
  ['invalid finish timestamp', () => Response.json({ ...finished, finished_at: '1' })],
  ['invalid JSON', () => new Response('garbled')],
  [
    'network uncertainty',
    () => {
      throw new TypeError('Failed to fetch')
    },
  ],
])('reconciles an unconfirmed response (%s) without success or replay', async (_, result) => {
  rememberSession(actor)
  request.mockImplementation(async (url) => {
    if (url === list()) return page([active])
    if (url === detail()) return results(posts().length ? finished : active)
    if (url === finishPath) return result()
    throw new Error('Unexpected request')
  })
  mountApp()
  await selectTarget()
  await openConfirmation()
  fireEvent.click(button('Подтвердить завершение'))
  expect(await screen.findByRole('alert')).toHaveTextContent('Не удалось подтвердить завершение')
  expect(await screen.findByText('Завершена · Онлайн')).toBeVisible()
  expect(screen.queryByText('Тренировка завершена.')).not.toBeInTheDocument()
  expect(screen.queryByRole('form', { name: 'Завершение тренировки' })).not.toBeInTheDocument()
  expect(paths()).toEqual([list(), detail(), finishPath, detail(), list()])
})

it.each([
  {
    code: 'offline_session_protected',
    refreshed: { ...active, is_offline: true },
    message: 'Офлайн-тренировку нельзя завершить',
    status: 'Активна · Офлайн',
  },
  {
    code: 'session_not_active',
    refreshed: finished,
    message: 'Состояние тренировки изменилось.',
    status: 'Завершена · Онлайн',
  },
])(
  'refetches after a conflict ($code) without replay',
  async ({ code, refreshed, message, status }) => {
    rememberSession(actor)
    request.mockImplementation(async (url) => {
      const row = posts().length ? refreshed : active
      if (url === list()) return page([row])
      if (url === detail()) return results(row)
      if (url === finishPath) return Response.json({ detail: code }, { status: 409 })
      throw new Error('Unexpected request')
    })
    mountApp()
    await selectTarget()
    await openConfirmation()
    fireEvent.click(button('Подтвердить завершение'))
    expect(await screen.findByRole('alert')).toHaveTextContent(message)
    expect(await screen.findByText(status)).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Завершить тренировку' })).not.toBeInTheDocument()
    expect(paths()).toEqual([list(), detail(), finishPath, detail(), list()])
  },
)

it('allows retrying a failed read but never enables finish with a mismatched summary', async () => {
  rememberSession(actor)
  let valid = false
  request.mockImplementation(async (url) => {
    if (url === list()) return page([active])
    if (url === detail())
      return valid
        ? results()
        : Response.json({ session: active, summary: { ...summaryFixture(), id: other.id } })
    throw new Error('Unexpected request')
  })
  mountApp()
  await selectTarget()
  fireEvent.click(await screen.findByRole('button', { name: `Итоги: сессия ${active.id}` }))
  expect(await screen.findByRole('alert')).toHaveTextContent('некорректные данные')
  expect(screen.queryByRole('button', { name: 'Завершить тренировку' })).not.toBeInTheDocument()
  expect(paths()).toEqual([list(), detail()])
  valid = true
  fireEvent.click(button('Повторить загрузку'))
  expect(await screen.findByRole('button', { name: 'Завершить тренировку' })).toBeVisible()
  expect(paths()).toEqual([list(), detail(), detail()])
})

it('discards an old account detail and aborts its read even if the response still arrives', async () => {
  rememberSession(actor)
  const reading = deferred<Response>()
  request.mockImplementation(async (url) => {
    if (url === list()) return page([active])
    if (url === detail()) return reading.promise
    if (url === list('two')) return page([other])
    throw new Error('Unexpected request')
  })
  mountApp(true)
  await selectTarget()
  fireEvent.click(await screen.findByRole('button', { name: `Итоги: сессия ${active.id}` }))
  expect(await screen.findByText('Загружаем итоги…')).toBeVisible()
  await selectTarget('two')
  expect(await screen.findByText(`Сессия: ${other.id}`)).toBeVisible()
  const oldRead = request.mock.calls.find(([url]) => url === detail())
  expect(oldRead?.[1]?.signal?.aborted).toBe(true)
  await act(async () => reading.resolve(results()))
  expect(screen.queryByText(`Сессия: ${active.id}`)).not.toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Завершить тренировку' })).not.toBeInTheDocument()
})

it.each(['account change', 'offline'])('ignores a late write after %s', async (boundary) => {
  rememberSession(actor)
  const sent = deferred<Response>()
  request.mockImplementation(async (url) => {
    if (url === list()) return page([active])
    if (url === detail()) return results()
    if (url === finishPath) return sent.promise
    if (url === list('two')) return page([other])
    throw new Error('Unexpected request')
  })
  mountApp(true)
  await selectTarget()
  await openConfirmation()
  fireEvent.click(button('Подтвердить завершение'))
  expect(posts()).toHaveLength(1)
  if (boundary === 'offline') {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    fireEvent(window, new Event('offline'))
    expect(await screen.findByText('Администрирование недоступно без подключения.')).toBeVisible()
  } else {
    await selectTarget('two')
    expect(await screen.findByText(`Сессия: ${other.id}`)).toBeVisible()
  }
  const before = paths()
  await act(async () => sent.resolve(Response.json(finished)))
  expect(paths()).toEqual(before)
  expect(screen.queryByText('Тренировка завершена.')).not.toBeInTheDocument()
  expect(screen.queryByRole('form', { name: 'Завершение тренировки' })).not.toBeInTheDocument()
  if (boundary === 'offline') {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true)
    fireEvent(window, new Event('online'))
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Аккаунт' })).toHaveValue(''))
  }
})
