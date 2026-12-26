import { QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ApiError, api, type Session } from './api'
import { App } from './App'
import {
  markOfflineSignedOut,
  readOffline,
  setOfflineOptIn,
  setOfflineOwner,
} from './offlineStorage'
import * as offlineSync from './offlineSync'
import { queryClient, rememberSession } from './session'

vi.mock('./offlineStorage', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./offlineStorage')>()),
  readOffline: vi.fn(),
}))

const ownerId = 'alice'
let online: boolean

function mountApp() {
  return render(
    <QueryClientProvider client={queryClient}>
      <App />
    </QueryClientProvider>,
  )
}

beforeEach(() => {
  online = true
  vi.stubGlobal('indexedDB', {})
  vi.spyOn(navigator, 'onLine', 'get').mockImplementation(() => online)
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
  setOfflineOwner(ownerId)
  setOfflineOptIn(ownerId, true)
  vi.mocked(readOffline).mockResolvedValue({
    ownerId,
    key: 'saved',
    nextKey: null,
    preparedAt: Date.now(),
    pack: {
      id: 'pack',
      owner_id: ownerId,
      expires_at: new Date(Date.now() + 86_400_000).toISOString(),
      requested_size: 10,
      items: [{ id: 'item', prompt: 'paper' }],
      study: [{ headword: 'ink', translations: ['чернила'] }],
    },
    attempts: [],
    report: null,
  })
})

afterEach(() => {
  cleanup()
  queryClient.clear()
  localStorage.clear()
  sessionStorage.clear()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  window.history.replaceState(null, '', '/')
})

it('opens the prepared pack on a cold offline start without calling the server', async () => {
  online = false
  const me = vi.spyOn(api, 'me').mockImplementation(() => new Promise(() => {}))
  mountApp()

  expect(screen.getByRole('heading', { name: 'Lexicona · Офлайн' })).toBeInTheDocument()
  expect(await screen.findByRole('heading', { name: 'Перевод на русский 1 из 1' })).toBeVisible()
  fireEvent.change(screen.getByRole('combobox', { name: 'Офлайн-раздел' }), {
    target: { value: 'review' },
  })
  expect(screen.getByText('чернила')).toBeVisible()
  expect(me).not.toHaveBeenCalled()
})

it('keeps the offline exercise mounted during retry and closes it if the session is rejected', async () => {
  let rejectSession!: (error: ApiError) => void
  const me = vi
    .spyOn(api, 'me')
    .mockRejectedValueOnce(new TypeError('Failed to fetch'))
    .mockReturnValueOnce(
      new Promise<Session>((_resolve, reject) => {
        rejectSession = reject
      }),
    )
  mountApp()

  const exercise = await screen.findByRole('heading', { name: 'Перевод на русский 1 из 1' })
  expect(me).toHaveBeenCalledOnce()
  act(() => window.dispatchEvent(new Event('online')))
  await waitFor(() => {
    expect(me).toHaveBeenCalledTimes(2)
    expect(queryClient.getQueryState(['session'])?.status).toBe('pending')
  })
  expect(exercise).toBeVisible()
  expect(screen.getByRole('heading', { name: 'Перевод на русский 1 из 1' })).toBe(exercise)

  await act(async () => rejectSession(new ApiError(401, 'not_authenticated')))
  expect(await screen.findByRole('heading', { name: 'Lexicona' })).toBeVisible()
  expect(exercise).not.toBeInTheDocument()
})

it.each(['disabled', 'signed out'])(
  'keeps the pack hidden when %s on a cold start',
  async (guard) => {
    online = false
    if (guard === 'disabled') setOfflineOptIn(ownerId, false)
    else markOfflineSignedOut()
    mountApp()

    if (guard === 'disabled')
      expect(await screen.findByRole('alert')).toHaveTextContent('Нет связи')
    else expect(await screen.findByRole('heading', { name: 'Lexicona' })).toBeVisible()
    expect(screen.queryByRole('heading', { name: 'Lexicona · Офлайн' })).not.toBeInTheDocument()
    expect(screen.queryByText('чернила')).not.toBeInTheDocument()
  },
)

const alice: Session = {
  user: {
    id: ownerId,
    login: 'Alice',
    difficulty: 'medium',
    is_admin: false,
    ai_translation_enabled: false,
  },
  csrf_token: 'alice-csrf',
}

it('suspends dictionary review shortcuts while offline practice covers the page', async () => {
  const session = {
    ...alice,
    user: { ...alice.user, preferences: { word_review_mode: true } },
  }
  vi.spyOn(api, 'me').mockResolvedValue(session)
  vi.spyOn(api, 'listTags').mockResolvedValue([])
  vi.spyOn(api, 'listSpeechVoices').mockResolvedValue({ voices: [], available: false })
  vi.spyOn(offlineSync, 'syncOffline').mockResolvedValue(undefined)
  const word = {
    id: 'cat',
    headword: 'cat',
    translations: ['кот'],
    progress: 0,
    tags: [],
    edit_revision: 1,
    is_learned: false,
    is_excluded: false,
    transcription: null,
    example_en: null,
    example_ru: null,
    note: null,
    created_at: '',
    updated_at: '',
  }
  vi.spyOn(api, 'listWords').mockResolvedValue([word])
  const learn = vi.spyOn(api, 'setWordLearned').mockResolvedValue({ ...word, is_learned: true })
  rememberSession(session)
  mountApp()
  const review = screen.getByRole('button', { name: 'Режим разбора' })
  await waitFor(() => expect(review).toBeEnabled())
  fireEvent.click(review)
  const card = await screen.findByRole('article', { name: 'Слово «cat»' })
  online = false
  fireEvent(window, new Event('offline'))
  expect(await screen.findByRole('heading', { name: 'Lexicona · Офлайн' })).toBeVisible()
  expect(card).not.toBeVisible()
  fireEvent.keyDown(window, { key: '1' })
  expect(learn).not.toHaveBeenCalled()
  online = true
  fireEvent(window, new Event('online'))
  await waitFor(() => expect(card).toBeVisible())
  fireEvent.keyDown(window, { key: '1' })
  await waitFor(() => expect(learn).toHaveBeenCalledOnce())
})

it('keeps the admin list suspended during the offline screen and its reconnect verification', async () => {
  const admin = { ...alice, user: { ...alice.user, is_admin: true } }
  online = false
  window.history.replaceState(null, '', '/admin/users')
  let verify!: (session: Session) => void
  const me = vi.spyOn(api, 'me').mockReturnValue(new Promise((resolve) => (verify = resolve)))
  const list = vi.spyOn(api, 'listAdminUsers').mockResolvedValue([])
  vi.spyOn(api, 'listSpeechVoices').mockResolvedValue({ voices: [], available: false })
  vi.spyOn(offlineSync, 'syncOffline').mockResolvedValue(undefined)
  rememberSession(admin)
  mountApp()
  expect(await screen.findByRole('heading', { name: 'Lexicona · Офлайн' })).toBeVisible()
  expect(list).not.toHaveBeenCalled()

  online = true
  act(() => window.dispatchEvent(new Event('online')))
  await waitFor(() => expect(me).toHaveBeenCalledOnce())
  expect(screen.getByRole('heading', { name: 'Lexicona · Офлайн' })).toBeVisible()
  expect(list).not.toHaveBeenCalled()

  await act(async () => verify(admin))
  expect(await screen.findByRole('heading', { name: 'Пользователи' })).toBeVisible()
  expect(await screen.findByText('Нет пользователей.')).toBeVisible()
  expect(list).toHaveBeenCalledOnce()
})

it('keeps offline practice open when a pending verification replies after disconnect', async () => {
  let resolve!: (session: Session) => void
  const me = vi.spyOn(api, 'me').mockReturnValue(new Promise((done) => (resolve = done)))
  act(() => rememberSession(alice))
  mountApp()
  expect(me).toHaveBeenCalledOnce()
  online = false
  act(() => window.dispatchEvent(new Event('offline')))
  const exercise = await screen.findByRole('heading', { name: 'Перевод на русский 1 из 1' })

  await act(async () => resolve(alice))
  expect(exercise).toBeVisible()
})

it('does not sign out a new account when a previous logout check resolves late', async () => {
  const bob: Session = {
    user: { ...alice.user, id: 'bob', login: 'Bob' },
    csrf_token: 'bob-csrf',
  }
  vi.spyOn(api, 'me').mockReturnValue(new Promise(() => {}))
  const logout = vi.spyOn(api, 'logoutWithCsrf').mockResolvedValue(undefined)
  act(() => rememberSession(alice))
  mountApp()
  let resolve!: (record: undefined) => void
  vi.mocked(readOffline).mockReturnValueOnce(new Promise((done) => (resolve = done)))
  fireEvent.click(screen.getByRole('button', { name: 'Выйти' }))
  act(() => {
    setOfflineOwner(bob.user.id)
    rememberSession(bob)
  })
  await act(async () => resolve(undefined))
  expect(screen.getByRole('link', { name: 'Bob' })).toBeVisible()
  expect(logout).not.toHaveBeenCalled()
})
