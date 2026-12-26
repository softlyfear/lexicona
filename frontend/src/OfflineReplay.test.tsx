import { QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ApiError, api, type Session } from './api'
import { App } from './App'
import { setOfflineOptIn, setOfflineOwner, type OfflineRecord } from './offlineStorage'
import { queryClient, rememberSession } from './session'

let stored: OfflineRecord
vi.mock('./offlineStorage', async (original) => ({
  ...(await original<typeof import('./offlineStorage')>()),
  readOffline: async () => stored,
  updateOffline: async (update: (record: OfflineRecord) => OfflineRecord | undefined) => {
    stored = update(stored) ?? stored
  },
}))

const session: Session = {
  user: {
    id: 'alice',
    login: 'Alice',
    difficulty: 'medium',
    is_admin: false,
    ai_translation_enabled: false,
  },
  csrf_token: 'csrf',
}

beforeEach(() => {
  vi.stubGlobal('indexedDB', {})
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
  window.history.replaceState(null, '', '/training')
  setOfflineOwner('alice')
  setOfflineOptIn('alice', true)
  stored = {
    ownerId: 'alice',
    key: 'saved',
    nextKey: null,
    preparedAt: Date.now(),
    pack: {
      id: 'pack',
      owner_id: 'alice',
      expires_at: new Date(Date.now() + 86_400_000).toISOString(),
      items: [
        { id: 'first', prompt: 'paper' },
        { id: 'second', prompt: 'ink' },
      ],
      study: [],
    },
    attempts: [{ itemId: 'first', text: 'бумага', result: 'pending' }],
    report: null,
  }
  vi.spyOn(api, 'me').mockResolvedValue(session)
  vi.spyOn(api, 'listSpeechVoices').mockResolvedValue({ voices: [], available: false })
  vi.spyOn(api, 'latestTraining').mockResolvedValue(null)
  vi.spyOn(api, 'listTags').mockResolvedValue([])
  vi.spyOn(api, 'previewTraining').mockImplementation(async () => ({
    count: stored.attempts[0].result === 'correct' ? 1 : 0,
    selection_seed: '0123456789abcdef0123456789abcdef',
    unavailable_reason: null,
  }))
  vi.spyOn(api, 'answerText')
    .mockRejectedValueOnce(new ApiError(503, 'database_busy'))
    .mockResolvedValue({
      outcome: 'answered',
      correct: true,
      submitted_text: 'бумага',
      expected_answers: ['бумага'],
      delta: 4,
      progress: 4,
    })
})

function mount(warm = true) {
  if (warm) rememberSession(session)
  render(
    <QueryClientProvider client={queryClient}>
      <App />
    </QueryClientProvider>,
  )
}

afterEach(() => {
  cleanup()
  queryClient.clear()
  localStorage.clear()
  sessionStorage.clear()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  window.history.replaceState(null, '', '/')
})

it('refreshes an open training preview after replay changes eligibility', async () => {
  mount()
  await screen.findByRole('textbox', { name: 'Ответ' })
  expect(
    await screen.findByText('Нет подходящих слов. Измените параметры занятия.'),
  ).not.toBeVisible()
  fireEvent(document, new Event('visibilitychange'))
  await waitFor(() => expect(screen.getByRole('button', { name: 'Начать' })).toBeEnabled())
})

it('discards the first preview if it arrives after replay changes progress', async () => {
  let finish!: () => void
  vi.mocked(api.previewTraining).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = () =>
          resolve({
            count: 0,
            selection_seed: '0123456789abcdef0123456789abcdef',
            unavailable_reason: 'no_matching_words',
          })
      }),
  )
  mount()
  await screen.findByRole('textbox', { name: 'Ответ' })
  expect(api.previewTraining).toHaveBeenCalledOnce()
  fireEvent(window, new Event('online'))
  await screen.findByRole('button', { name: 'Начать' })
  await act(async () => finish())
  await waitFor(() => expect(screen.getByRole('button', { name: 'Начать' })).toBeEnabled())
})

it('preserves a cold-start draft when authentication succeeds but replay fails', async () => {
  vi.mocked(api.me).mockRejectedValueOnce(new TypeError('offline'))
  mount(false)
  const input = await screen.findByRole('textbox', { name: 'Ответ' })
  fireEvent.change(input, { target: { value: 'черн' } })
  fireEvent(window, new Event('online'))
  await waitFor(() => expect(api.answerText).toHaveBeenCalledOnce())
  expect(await screen.findByRole('textbox', { name: 'Ответ' })).toHaveValue('черн')
})

it('keeps the typed answer across a failed replay and reconnects after success', async () => {
  mount()
  const input = await screen.findByRole('textbox', { name: 'Ответ' })
  fireEvent.change(input, { target: { value: 'черн' } })
  let fail!: (error: ApiError) => void
  vi.mocked(api.answerText).mockReturnValueOnce(
    new Promise((_, reject) => {
      fail = reject
    }),
  )
  fireEvent(document, new Event('visibilitychange'))
  await waitFor(() => expect(api.answerText).toHaveBeenCalledTimes(2))
  await act(async () => fail(new ApiError(503, 'database_busy')))
  expect(await screen.findByRole('textbox', { name: 'Ответ' })).toHaveValue('черн')
  fireEvent(window, new Event('online'))
  expect(await screen.findByRole('button', { name: 'Начать' })).toBeVisible()
})
