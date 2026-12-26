import { QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { StrictMode } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import {
  ApiError,
  api,
  setCsrfToken,
  type AdminUser,
  type AdminWord,
  type AdminWordProgress,
  type AdminWordState,
  type Session,
  type Tag,
} from './api'
import { App } from './App'
import { DEFAULT_TRAINING, scheduleTrainingSave } from './accountPreferences'
import { getSessionRevision, queryClient, rememberSession, verifyOfflineSession } from './session'
import { acceptDialog, cancelDialog, dialog } from './testDialogs'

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
const accounts: AdminUser[] = [
  {
    id: 'manager',
    login: 'manager',
    display_name: null,
    difficulty: 'medium',
    is_admin: true,
    is_blocked: false,
    ai_translation_enabled: false,
    ai_translation_override: null,
  },
  {
    id: 'one',
    login: 'owner-one',
    display_name: 'Первый',
    difficulty: 'medium',
    is_admin: false,
    is_blocked: true,
    ai_translation_enabled: false,
    ai_translation_override: null,
  },
  {
    id: 'two',
    login: 'owner-two',
    display_name: null,
    difficulty: 'medium',
    is_admin: false,
    is_blocked: false,
    ai_translation_enabled: false,
    ai_translation_override: null,
  },
]
const first: AdminWord = {
  id: 'word-a',
  headword: 'ledger',
  translations: ['реестр'],
  transcription: '/ˈledʒə/',
  transcription_dialect: 'UK',
  example_en: null,
  example_ru: null,
  note: null,
  tags: [],
  source_refs: [
    {
      source_id: 'freedict-wikdict-eng-rus-2025.11.23',
      entry_id: 1,
      field: 'translation',
      value: 'реестр',
    },
  ],
  progress: 13,
  is_learned: true,
  is_excluded: true,
  created_at: '2026-01-01T10:00:00',
  updated_at: '2026-01-01T10:00:00',
  edit_token: '"word-a:1"',
}
const second = { ...first, id: 'word-b', edit_token: '"word-b:1"', headword: 'harbor' }
const tag = { id: 'one-tag', name: 'Тег первого аккаунта' }
const page = (...items: AdminWord[]) => ({ items, next_offset: null })
const empty = () => Promise.resolve(page())

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((success, failure) => {
    resolve = success
    reject = failure
  })
  return { promise, resolve, reject }
}

let online = true

function mountApp(strict = false) {
  const app = (
    <QueryClientProvider client={queryClient}>
      <App />
    </QueryClientProvider>
  )
  render(strict ? <StrictMode>{app}</StrictMode> : app)
}

function setOnline(value: boolean) {
  act(() => {
    online = value
    window.dispatchEvent(new Event(value ? 'online' : 'offline'))
  })
}

async function selectTarget(id = 'one') {
  const select = await screen.findByRole('combobox', { name: 'Аккаунт' })
  fireEvent.change(select, { target: { value: id } })
}

async function edit() {
  fireEvent.click(await screen.findByRole('button', { name: 'Изменить: ledger' }))
  return await screen.findByRole('textbox', { name: /Слово или выражение/ })
}

function spyOnPersonalWordCalls() {
  return [
    vi.spyOn(api, 'listWords'),
    vi.spyOn(api, 'listTags'),
    vi.spyOn(api, 'lookupDictionary'),
    vi.spyOn(api, 'generateTranscription'),
    vi.spyOn(api, 'generateTranslations'),
    vi.spyOn(api, 'generateExample'),
    vi.spyOn(api, 'listSpeechVoices'),
    vi.spyOn(api, 'synthesizeSpeech'),
  ]
}

beforeEach(() => {
  window.history.replaceState(null, '', '/admin/words')
  online = true
  vi.spyOn(navigator, 'onLine', 'get').mockImplementation(() => online)
  vi.spyOn(api, 'listAdminUsers').mockResolvedValue(accounts)
  vi.spyOn(api, 'getAdminAiTranslationDefault').mockResolvedValue({ ai_translation_enabled: false })
  vi.spyOn(api, 'listAdminTags').mockResolvedValue([tag])
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  queryClient.clear()
  localStorage.clear()
  sessionStorage.clear()
  setCsrfToken('')
  vi.restoreAllMocks()
  window.history.replaceState(null, '', '/')
})

it.each(['member', 'guest'])(
  'does not expose the words tab or target data to a %s',
  async (role) => {
    const search = vi.spyOn(api, 'searchAdminWords')
    if (role === 'member') rememberSession({ ...actor, user: { ...actor.user, is_admin: false } })
    else vi.spyOn(api, 'me').mockRejectedValue(new ApiError(401, 'not_authenticated'))
    mountApp()
    if (role === 'member') await screen.findByRole('heading', { name: 'Словарь' })
    else await screen.findByRole('button', { name: 'Войти' })
    expect(screen.queryByRole('link', { name: 'Слова' })).not.toBeInTheDocument()
    expect(api.listAdminUsers).not.toHaveBeenCalled()
    expect(search).not.toHaveBeenCalled()
  },
)

it('opens the tab by keyboard, requires a target, searches all states and paginates without exposing query text in the URL or storage', async () => {
  window.history.replaceState(null, '', '/admin/users')
  rememberSession(actor)
  const user = userEvent.setup()
  const search = vi
    .spyOn(api, 'searchAdminWords')
    .mockImplementation(async (_id, { offset }) =>
      offset === 0 ? { items: [first], next_offset: 50 } : page(second),
    )
  mountApp(true)
  const tab = screen.getByRole('link', { name: 'Слова' })
  tab.focus()
  await user.keyboard('{Enter}')
  expect(tab).toHaveAttribute('aria-current', 'page')
  const selector = await screen.findByRole('combobox', { name: 'Аккаунт' })
  expect(selector).toHaveValue('')
  expect(within(selector).getByRole('option', { name: /manager/ })).toBeVisible()
  expect(search).not.toHaveBeenCalled()
  expect(api.listAdminTags).not.toHaveBeenCalled()

  await user.selectOptions(selector, 'one')
  expect(await screen.findByRole('heading', { name: 'ledger' })).toBeVisible()
  expect(screen.getByText('Исключено · Выучено')).toBeVisible()
  expect(search).toHaveBeenLastCalledWith('one', { q: '', offset: 0 }, expect.any(AbortSignal))
  const searchBox = screen.getByRole('searchbox', { name: 'Поиск по словам и переводам' })
  await user.type(searchBox, 'частный поиск{Enter}')
  await waitFor(() =>
    expect(search).toHaveBeenLastCalledWith(
      'one',
      { q: 'частный поиск', offset: 0 },
      expect.any(AbortSignal),
    ),
  )
  expect(window.location.search).toBe('')
  await user.click(await screen.findByRole('button', { name: 'Далее' }))
  expect(await screen.findByRole('heading', { name: 'harbor' })).toBeVisible()
  expect(search).toHaveBeenLastCalledWith(
    'one',
    { q: 'частный поиск', offset: 50 },
    expect.any(AbortSignal),
  )
  await user.click(screen.getByRole('button', { name: 'Назад' }))
  expect(await screen.findByRole('heading', { name: 'ledger' })).toBeVisible()
  expect(JSON.stringify({ ...sessionStorage, ...localStorage })).not.toMatch(
    /частный поиск|ledger|word-a/,
  )
})

it('filters the account picker by login or display name and reports no matches', async () => {
  window.history.replaceState(null, '', '/admin/users')
  rememberSession(actor)
  vi.spyOn(api, 'searchAdminWords').mockResolvedValue(page(first))
  const search = vi.mocked(api.searchAdminWords)
  const user = userEvent.setup()
  mountApp()
  await user.click(screen.getByRole('link', { name: 'Слова' }))
  const selector = await screen.findByRole('combobox', { name: 'Аккаунт' })
  const filter = screen.getByRole('searchbox', { name: 'Поиск аккаунта' })
  await user.type(filter, 'нет такого')
  expect(screen.getByText('Аккаунты не найдены.')).toBeVisible()
  expect(within(selector).getAllByRole('option')).toHaveLength(1)
  await user.clear(filter)
  await user.type(filter, 'ПЕРВЫЙ')
  expect(within(selector).getByRole('option', { name: /owner-one/ })).toBeVisible()
  expect(within(selector).queryByRole('option', { name: /owner-two/ })).not.toBeInTheDocument()
  await user.selectOptions(selector, 'one')
  expect(await screen.findByRole('heading', { name: 'ledger' })).toBeVisible()
  expect(search).toHaveBeenCalledWith('one', { q: '', offset: 0 }, expect.any(AbortSignal))
  expect(window.location.search).toBe('')
})

it('restores a deep-linked account on same-tab browser Back without retaining the other owner’s draft', async () => {
  window.history.replaceState(null, '', '/admin/words?account=one')
  rememberSession(actor)
  const search = vi
    .spyOn(api, 'searchAdminWords')
    .mockImplementation(async (id) => page(id === 'one' ? first : second))
  const user = userEvent.setup()
  mountApp(true)
  expect(await screen.findByRole('heading', { name: 'ledger' })).toBeVisible()

  await user.click(screen.getByRole('link', { name: 'Слова' }))
  expect(window.location.search).toBe('')
  await selectTarget('two')
  expect(await screen.findByRole('heading', { name: 'harbor' })).toBeVisible()
  await user.click(screen.getByRole('button', { name: 'Добавить слово' }))
  const draft = screen.getByRole('textbox', { name: /Слово или выражение/ })
  await user.type(draft, 'private draft')

  window.history.back()
  await waitFor(() => expect(window.location.search).toBe('?account=one'))
  expect(await screen.findByRole('heading', { name: 'ledger' })).toBeVisible()
  expect(screen.getByRole('combobox', { name: 'Аккаунт' })).toHaveValue('one')
  expect(draft).not.toBeInTheDocument()
  expect(search).toHaveBeenLastCalledWith('one', { q: '', offset: 0 }, expect.any(AbortSignal))

  window.history.forward()
  await waitFor(() => expect(screen.getByRole('combobox', { name: 'Аккаунт' })).toHaveValue(''))
  expect(window.location.search).toBe('')
  expect(screen.queryByRole('heading', { name: 'harbor' })).not.toBeInTheDocument()
  expect(screen.queryByDisplayValue('private draft')).not.toBeInTheDocument()
})

it.each(['new', 'edit', 'status', 'tag'])(
  'abandons an unsaved %s word draft only after confirming the target switch',
  async (kind) => {
    rememberSession(actor)
    const user = userEvent.setup()
    const search = vi
      .spyOn(api, 'searchAdminWords')
      .mockImplementation(async (id) => page(id === 'one' ? first : second))
    vi.spyOn(api, 'getAdminWord').mockResolvedValue(
      kind === 'tag' ? { ...first, tags: [tag] } : first,
    )
    mountApp(true)
    await selectTarget()
    if (kind === 'new') {
      await user.click(await screen.findByRole('button', { name: 'Добавить слово' }))
    } else {
      await edit()
    }
    const field = screen.getByRole('textbox', { name: /Слово или выражение/ })
    if (kind === 'status') await user.click(stateForm().learned)
    else if (kind === 'tag')
      await user.click(screen.getByRole('button', { name: `Снять тег «${tag.name}»` }))
    else fireEvent.change(field, { target: { value: 'private draft' } })

    const selector = screen.getByRole('combobox', { name: 'Аккаунт' })
    await user.selectOptions(selector, '')
    expect(dialog()).toHaveTextContent('Несохранённые изменения будут потеряны.')
    await cancelDialog()
    expect(selector).toHaveValue('one')
    if (kind === 'status') expect(stateForm().learned).not.toBeChecked()
    else if (kind === 'tag')
      expect(
        screen.queryByRole('button', { name: `Снять тег «${tag.name}»` }),
      ).not.toBeInTheDocument()
    else expect(field).toBeVisible()
    expect(field).toHaveValue(
      kind === 'status' || kind === 'tag' ? first.headword : 'private draft',
    )
    expect(search).not.toHaveBeenCalledWith('two', expect.anything(), expect.anything())

    await user.selectOptions(selector, 'two')
    expect(dialog()).toHaveTextContent('Несохранённые изменения будут потеряны.')
    await acceptDialog('Продолжить')
    expect(selector).toHaveValue('two')
    expect(await screen.findByRole('heading', { name: 'harbor' })).toBeVisible()
    expect(field).not.toBeInTheDocument()
    await user.selectOptions(selector, 'one')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(await screen.findByRole('heading', { name: 'ledger' })).toBeVisible()
  },
)

it('keeps the admin word draft when cancelling tab or brand navigation', async () => {
  rememberSession(actor)
  vi.spyOn(api, 'searchAdminWords').mockResolvedValue(page(first))
  const user = userEvent.setup()
  mountApp(true)
  await selectTarget()
  await user.click(await screen.findByRole('button', { name: 'Добавить слово' }))
  const field = screen.getByRole('textbox', { name: /Слово или выражение/ })
  await user.type(field, 'unsaved')
  const tabs = screen.getByRole('navigation', { name: 'Администрирование' })
  const tags = within(tabs).getByRole('link', { name: 'Теги' })
  await user.click(tags)
  expect(dialog()).toHaveTextContent('Несохранённые изменения будут потеряны.')
  await cancelDialog()
  await user.click(screen.getByRole('link', { name: 'Lexicona' }))
  expect(dialog()).toHaveTextContent('Несохранённые изменения будут потеряны.')
  await cancelDialog()
  expect(field).toHaveValue('unsaved')

  await user.click(tags)
  await acceptDialog('Продолжить')
  expect(await screen.findByRole('heading', { name: 'Теги аккаунтов' })).toBeVisible()
  expect(field).not.toBeInTheDocument()
})

it('preserves a saved speech preference and does not reload voice metadata across an admin words visit', async () => {
  window.history.replaceState(null, '', '/settings')
  const speech = {
    en_locale: 'en-US',
    en_voice_uri: null,
    ru_voice_uri: null,
    rate: 1,
    auto_prompt: true,
    speak_en: true,
    speak_ru: true,
    engine_en: 'auto',
    engine_ru: 'auto',
    server_en_us: null,
    server_en_gb: null,
    server_ru: null,
  } as const
  rememberSession({ ...actor, user: { ...actor.user, preferences: { speech } } })
  const voices = vi
    .spyOn(api, 'listSpeechVoices')
    .mockResolvedValue({ available: false, voices: [] })
  const update = vi.spyOn(api, 'updateSettings').mockImplementation(async ({ speech }) => ({
    ...actor.user,
    preferences: { speech },
  }))
  const user = userEvent.setup()
  mountApp()
  const rate = screen.getByLabelText('Скорость')
  expect(rate).toHaveValue('1')
  await user.selectOptions(rate, '1.5')
  await waitFor(() =>
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({ speech: expect.objectContaining({ rate: 1.5 }) }),
    ),
  )
  expect(rate).toHaveValue('1.5')
  await user.click(screen.getByRole('link', { name: 'Пользователи' }))
  await user.click(screen.getByRole('link', { name: 'Слова' }))
  expect(await screen.findByRole('heading', { name: 'Слова аккаунтов' })).toBeVisible()
  await user.click(screen.getByRole('link', { name: 'Настройки' }))
  expect(screen.getByLabelText('Скорость')).toHaveValue('1.5')
  expect(JSON.parse(localStorage.getItem('lexicona:speech:v1:manager')!)).toMatchObject({
    rate: 1.5,
  })
  expect(update).toHaveBeenCalledOnce()
  expect(voices).toHaveBeenCalledOnce()
})

it('sends a pending debounced personal training preference while the admin dictionary is open', async () => {
  vi.useFakeTimers()
  window.history.replaceState(null, '', '/')
  rememberSession(actor)
  vi.spyOn(api, 'listSpeechVoices').mockResolvedValue({ available: false, voices: [] })
  const update = vi.spyOn(api, 'updateSettings').mockImplementation(async ({ training }) => ({
    ...actor.user,
    preferences: { training },
  }))
  mountApp()
  const training = { ...DEFAULT_TRAINING, size: 25 }
  act(() => scheduleTrainingSave(actor.user.id, training, 350))
  fireEvent.click(screen.getByRole('link', { name: 'Пользователи' }))
  fireEvent.click(screen.getByRole('link', { name: 'Слова' }))
  expect(screen.getByRole('heading', { name: 'Слова аккаунтов' })).toBeVisible()
  expect(update).not.toHaveBeenCalled()
  await act(async () => vi.advanceTimersByTimeAsync(350))
  expect(update).toHaveBeenCalledExactlyOnceWith({ training })
  fireEvent.click(screen.getByRole('link', { name: 'Словарь' }))
  expect(screen.getByRole('heading', { name: 'Словарь' })).toBeVisible()
  expect(update).toHaveBeenCalledOnce()
})

it('creates manually with target-only tags and reports the server duplicate without personal or provider calls', async () => {
  rememberSession(actor)
  vi.spyOn(api, 'searchAdminWords').mockImplementation(empty)
  const create = vi
    .spyOn(api, 'createAdminWord')
    .mockRejectedValueOnce(new ApiError(409, 'word_exists'))
    .mockResolvedValueOnce(first)
  const personal = spyOnPersonalWordCalls()
  mountApp()
  await selectTarget()
  fireEvent.click(screen.getByRole('button', { name: 'Добавить слово' }))
  expect(screen.getByRole('heading', { name: 'Новое слово · owner-one' })).toBeVisible()
  const form = screen.getByRole('form', { name: 'Слово' })
  const tagSelector = await within(form).findByRole('combobox', {
    name: /Выбрать существующий тег/,
  })
  expect(api.listAdminTags).toHaveBeenCalledExactlyOnceWith('one', expect.any(AbortSignal))
  expect(within(tagSelector).getAllByRole('option')).toHaveLength(2)
  fireEvent.change(tagSelector, { target: { value: tag.name } })
  fireEvent.change(within(form).getByRole('textbox', { name: /Слово или выражение/ }), {
    target: { value: 'ledger' },
  })
  fireEvent.change(within(form).getByRole('textbox', { name: /Переводы/ }), {
    target: { value: 'реестр' },
  })
  expect(
    within(form).queryByRole('button', {
      name: /произнести|получить|подобрать|ИИ|добавить пример/i,
    }),
  ).not.toBeInTheDocument()
  fireEvent.click(within(form).getByRole('button', { name: 'Добавить' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('Такое слово или выражение уже есть')
  fireEvent.click(within(form).getByRole('button', { name: 'Добавить' }))
  expect(await screen.findByText('Слово сохранено.')).toBeVisible()
  expect(create).toHaveBeenCalledTimes(2)
  expect(create).toHaveBeenLastCalledWith(
    'one',
    expect.objectContaining({ headword: 'ledger', translations: ['реестр'], tags: [tag.name] }),
  )
  for (const call of personal) expect(call).not.toHaveBeenCalled()
})

it('keeps another account editor manual even with the actor AI grant', async () => {
  rememberSession({ ...actor, user: { ...actor.user, ai_translation_enabled: true } })
  vi.spyOn(api, 'searchAdminWords').mockResolvedValue(page(first))
  vi.spyOn(api, 'getAdminWord').mockResolvedValue(first)
  const generate = vi.spyOn(api, 'generateTranslations')
  mountApp()
  await selectTarget()
  await edit()
  const draft = screen.getByRole('textbox', { name: /Переводы/ })
  expect(screen.queryByRole('button', { name: 'Заполнить с помощью ИИ' })).not.toBeInTheDocument()
  expect(draft).toBeEnabled()
  expect(draft).toHaveValue('реестр')
  expect(generate).not.toHaveBeenCalled()
})

it('retries a failed target read explicitly and signs out after a live session denial', async () => {
  rememberSession(actor)
  const search = vi
    .spyOn(api, 'searchAdminWords')
    .mockRejectedValueOnce(new TypeError('Failed to fetch'))
    .mockResolvedValueOnce(page(first))
  vi.spyOn(api, 'getAdminWord').mockRejectedValueOnce(new ApiError(401, 'not_authenticated'))
  mountApp()
  await selectTarget()
  expect(await screen.findByRole('alert')).toHaveTextContent('Нет связи с сервером')
  expect(search).toHaveBeenCalledOnce()
  fireEvent.click(screen.getByRole('button', { name: 'Повторить' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Изменить: ledger' }))
  expect(await screen.findByRole('button', { name: 'Войти' })).toBeVisible()
  expect(screen.queryByRole('link', { name: 'Слова' })).not.toBeInTheDocument()
  expect(screen.queryByRole('combobox', { name: 'Аккаунт' })).not.toBeInTheDocument()
})

it('edits a phrase and IPA manually, confirming the server-detected reset with the same token', async () => {
  rememberSession(actor)
  vi.spyOn(api, 'searchAdminWords').mockResolvedValue(page(first))
  const snapshot = { ...first, edit_token: '"word-a:4"' }
  vi.spyOn(api, 'getAdminWord').mockResolvedValue(snapshot)
  const personal = spyOnPersonalWordCalls()
  const headword = 'keep a detailed ledger'
  const transcription = '/kiːp ə ˈdiːteɪld ˈledʒə/'
  const confirmed = deferred<AdminWord>()
  const update = vi
    .spyOn(api, 'updateAdminWord')
    .mockRejectedValueOnce(new ApiError(409, 'confirm_word_reset'))
    .mockRejectedValueOnce(new ApiError(409, 'confirm_word_reset'))
    .mockReturnValueOnce(confirmed.promise)
  mountApp()
  await selectTarget()
  const word = await edit()
  expect(word).toHaveValue('ledger')
  fireEvent.change(word, { target: { value: headword } })
  const ipa = screen.getByRole('textbox', { name: 'Транскрипция' })
  expect(ipa).toHaveValue(snapshot.transcription)
  fireEvent.change(ipa, { target: { value: transcription } })
  fireEvent.change(screen.getByRole('textbox', { name: /Переводы/ }), {
    target: { value: 'журнал' },
  })
  const save = screen.getByRole('button', { name: 'Сохранить' })
  fireEvent.click(save)
  expect(await screen.findByRole('heading', { name: 'Сохранить правку «ledger»?' })).toBeVisible()
  expect(dialog()).toHaveTextContent('owner-one')
  expect(dialog()).toHaveTextContent('сброшены')
  await cancelDialog()
  expect(update).toHaveBeenCalledOnce()
  fireEvent.click(save)
  expect(await screen.findByRole('heading', { name: 'Сохранить правку «ledger»?' })).toBeVisible()
  await acceptDialog('Сохранить')
  await waitFor(() => expect(update).toHaveBeenCalledTimes(3))
  const draft = expect.objectContaining({
    headword,
    transcription,
    translations: ['журнал'],
    transcription_dialect: null,
    source_refs: [],
  })
  expect(update).toHaveBeenNthCalledWith(1, 'one', snapshot, draft)
  expect(update).toHaveBeenNthCalledWith(2, 'one', snapshot, draft)
  expect(update).toHaveBeenNthCalledWith(3, 'one', snapshot, draft, true)
  expect(save).toBeDisabled()
  fireEvent.submit(screen.getByRole('form', { name: 'Слово' }))
  expect(update).toHaveBeenCalledTimes(3)
  vi.mocked(api.searchAdminWords).mockResolvedValue(page({ ...first, headword, transcription }))
  await act(async () => confirmed.resolve({ ...first, headword, transcription }))
  expect(await screen.findByText('Слово сохранено.')).toBeVisible()
  expect(await screen.findByRole('heading', { name: headword })).toBeVisible()
  for (const call of personal) expect(call).not.toHaveBeenCalled()
})

it('confirms a server-detected reset when only verb forms changed', async () => {
  rememberSession(actor)
  const verbForms = { past_simple: ['wrote'], past_participle: ['written'] }
  const snapshot = { ...first, headword: 'write', verb_forms: verbForms }
  vi.spyOn(api, 'searchAdminWords').mockResolvedValue(page(snapshot))
  vi.spyOn(api, 'getAdminWord').mockResolvedValue(snapshot)
  const update = vi
    .spyOn(api, 'updateAdminWord')
    .mockRejectedValueOnce(new ApiError(409, 'confirm_word_reset'))
    .mockResolvedValueOnce({ ...snapshot, verb_forms: null })
  mountApp()
  await selectTarget()
  fireEvent.click(await screen.findByRole('button', { name: 'Изменить: write' }))
  expect(await screen.findByRole('textbox', { name: 'Past Simple' })).toHaveValue('wrote')
  fireEvent.click(screen.getByRole('button', { name: 'Удалить формы' }))
  fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }))
  expect(await screen.findByRole('heading', { name: 'Сохранить правку «write»?' })).toBeVisible()
  expect(dialog()).toHaveTextContent('owner-one')
  await acceptDialog('Сохранить')
  expect(await screen.findByText('Слово сохранено.')).toBeVisible()

  const draft = expect.objectContaining({ headword: 'write', verb_forms: null })
  expect(update).toHaveBeenNthCalledWith(1, 'one', snapshot, draft)
  expect(update).toHaveBeenNthCalledWith(2, 'one', snapshot, draft, true)
})

it('requires a new review after 412 rather than replaying a draft with the refreshed token', async () => {
  rememberSession(actor)
  vi.spyOn(api, 'searchAdminWords').mockResolvedValue(page(first))
  const fresh = { ...first, translations: ['актуальный перевод'], edit_token: '"word-a:2"' }
  const detail = vi.spyOn(api, 'getAdminWord').mockResolvedValueOnce(first).mockResolvedValue(fresh)
  const update = vi
    .spyOn(api, 'updateAdminWord')
    .mockRejectedValueOnce(new ApiError(412, 'word_changed'))
    .mockResolvedValue(fresh)
  mountApp()
  await selectTarget()
  await edit()
  fireEvent.change(screen.getByRole('textbox', { name: /Переводы/ }), {
    target: { value: 'мой черновик' },
  })
  fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('Слово изменилось')
  expect(screen.getByRole('button', { name: 'Сохранить' })).toBeDisabled()
  fireEvent.click(screen.getByRole('button', { name: /Загрузить текущую версию/ }))
  expect(await screen.findByRole('textbox', { name: /Переводы/ })).toHaveValue('актуальный перевод')
  expect(detail).toHaveBeenCalledTimes(2)
  expect(update).toHaveBeenCalledOnce()
  fireEvent.change(screen.getByRole('textbox', { name: 'Заметка' }), {
    target: { value: 'проверено' },
  })
  fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }))
  expect(await screen.findByText('Слово сохранено.')).toBeVisible()
  expect(update).toHaveBeenLastCalledWith(
    'one',
    fresh,
    expect.objectContaining({ translations: fresh.translations, note: 'проверено' }),
  )
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
})

it('confirms the displayed target and fresh snapshot before deleting; a stale delete must be confirmed again', async () => {
  rememberSession(actor)
  vi.spyOn(api, 'searchAdminWords').mockResolvedValueOnce(page(first)).mockImplementation(empty)
  const fresh = { ...first, headword: 'amended', edit_token: '"word-a:8"' }
  vi.spyOn(api, 'getAdminWord').mockResolvedValueOnce(first).mockResolvedValue(fresh)
  const remove = vi
    .spyOn(api, 'deleteAdminWord')
    .mockRejectedValueOnce(new ApiError(412, 'word_changed'))
    .mockResolvedValue(undefined)
  mountApp()
  await selectTarget()
  fireEvent.click(await screen.findByRole('button', { name: 'Удалить: ledger' }))
  expect(await screen.findByText(/Удалить «ledger» из словаря аккаунта «owner-one»/)).toBeVisible()
  expect(remove).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'Подтвердить удаление' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('Слово изменилось')
  fireEvent.click(screen.getByRole('button', { name: /Загрузить текущую версию/ }))
  expect(await screen.findByText(/Удалить «amended» из словаря аккаунта «owner-one»/)).toBeVisible()
  expect(remove).toHaveBeenCalledExactlyOnceWith('one', first)
  fireEvent.click(screen.getByRole('button', { name: 'Подтвердить удаление' }))
  expect(await screen.findByText('Слово удалено.')).toBeVisible()
  expect(remove).toHaveBeenLastCalledWith('one', fresh)
})

it.each([new DOMException('Timed out', 'TimeoutError'), new ApiError(502, 'bad_gateway')])(
  'reconciles an unconfirmed save by searching again, without asserting success or retrying the write (%s)',
  async (error) => {
    rememberSession(actor)
    let rows = page(first)
    const search = vi.spyOn(api, 'searchAdminWords').mockImplementation(async () => rows)
    vi.spyOn(api, 'getAdminWord').mockResolvedValue(first)
    const update = vi.spyOn(api, 'updateAdminWord').mockImplementation(async () => {
      rows = page({ ...first, headword: 'committed' })
      throw error
    })
    mountApp()
    await selectTarget()
    await edit()
    fireEvent.change(screen.getByRole('textbox', { name: /Слово или выражение/ }), {
      target: { value: 'committed' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Не удалось подтвердить изменение')
    expect(await screen.findByRole('heading', { name: 'committed' })).toBeVisible()
    expect(screen.queryByText('Слово сохранено.')).not.toBeInTheDocument()
    expect(update).toHaveBeenCalledOnce()
    expect(search).toHaveBeenCalledTimes(2)
  },
)

it('aborts superseded list, detail and tag reads and never seeds the other owner’s editor', async () => {
  rememberSession(actor)
  const firstSearch = deferred<ReturnType<typeof page>>()
  const firstDetail = deferred<AdminWord>()
  const firstTags = deferred<Tag[]>()
  const search = vi
    .spyOn(api, 'searchAdminWords')
    .mockReturnValueOnce(firstSearch.promise)
    .mockResolvedValue(page(second))
  const detail = vi.spyOn(api, 'getAdminWord').mockReturnValue(firstDetail.promise)
  const tags = vi
    .mocked(api.listAdminTags)
    .mockReturnValueOnce(firstTags.promise)
    .mockResolvedValue([{ id: 'fresh-tag', name: 'Новый тег первого аккаунта' }])
  mountApp()
  await selectTarget()
  await waitFor(() => expect(search).toHaveBeenCalledOnce())
  await selectTarget('two')
  fireEvent.click(await screen.findByRole('button', { name: 'Изменить: harbor' }))
  await waitFor(() => expect(detail).toHaveBeenCalledOnce())
  expect(search.mock.calls[0]?.[2].aborted).toBe(true)
  expect(detail).toHaveBeenCalledWith('two', second.id, expect.any(AbortSignal))
  await selectTarget('one')
  fireEvent.click(screen.getByRole('button', { name: 'Добавить слово' }))
  expect(
    await screen.findByRole('option', { name: 'Новый тег первого аккаунта' }),
  ).toBeInTheDocument()
  const input = screen.getByRole('textbox', { name: /Слово или выражение/ })
  expect(detail.mock.calls[0]?.[2].aborted).toBe(true)
  expect(tags.mock.calls[0]?.[1].aborted).toBe(true)
  await act(async () => {
    firstSearch.resolve(page(first))
    firstDetail.resolve(second)
    firstTags.resolve([tag])
  })
  expect(input).toHaveValue('')
  expect(screen.queryByText(tag.name)).not.toBeInTheDocument()
  expect(screen.queryByRole('heading', { name: 'ledger' })).not.toBeInTheDocument()
})

it.each(['target', 'session', 'observed cookie rotation', 'offline', 'denial'])(
  'drops a pending write and its late completion after %s changes',
  async (boundary) => {
    rememberSession(actor)
    const list = vi.spyOn(api, 'searchAdminWords').mockResolvedValue(page(first))
    vi.spyOn(api, 'getAdminWord').mockResolvedValue(first)
    const pending = deferred<AdminWord>()
    const update = vi.spyOn(api, 'updateAdminWord').mockReturnValueOnce(pending.promise)
    mountApp()
    await selectTarget()
    await edit()
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }))
    expect(update).toHaveBeenCalledOnce()
    if (boundary === 'target') {
      list.mockResolvedValue(page(second))
      await selectTarget('two')
      expect(await screen.findByRole('heading', { name: 'harbor' })).toBeVisible()
    } else if (boundary === 'session') {
      // The same account can acquire a different session revision.
      act(() => rememberSession({ ...actor, csrf_token: 'replaced-csrf' }))
      await waitFor(() => expect(screen.getByRole('combobox', { name: 'Аккаунт' })).toHaveValue(''))
    } else if (boundary === 'observed cookie rotation') {
      vi.spyOn(api, 'me').mockResolvedValue({ ...actor, csrf_token: 'replaced-csrf' })
      await act(async () => {
        await verifyOfflineSession(getSessionRevision(), actor.user.id)
      })
      await waitFor(() => expect(screen.getByRole('combobox', { name: 'Аккаунт' })).toHaveValue(''))
    } else if (boundary === 'offline') {
      setOnline(false)
      expect(screen.queryByRole('combobox', { name: 'Аккаунт' })).not.toBeInTheDocument()
    } else {
      const demoted = { ...actor, user: { ...actor.user, is_admin: false } }
      vi.mocked(api.listAdminUsers).mockRejectedValueOnce(new ApiError(403, 'admin_required'))
      vi.spyOn(api, 'me').mockResolvedValue(demoted)
      fireEvent.focus(window)
      expect(await screen.findByRole('heading', { name: 'Словарь' })).toBeVisible()
      expect(screen.queryByRole('link', { name: 'Слова' })).not.toBeInTheDocument()
    }
    const reads = list.mock.calls.length
    await act(async () => pending.resolve(first))
    expect(screen.queryByText('Слово сохранено.')).not.toBeInTheDocument()
    expect(screen.queryByRole('form', { name: 'Слово' })).not.toBeInTheDocument()
    expect(list).toHaveBeenCalledTimes(reads)
    expect(update).toHaveBeenCalledOnce()
    if (boundary === 'offline') {
      setOnline(true)
      expect(await screen.findByRole('combobox', { name: 'Аккаунт' })).toHaveValue('')
    }
  },
)

it('probes for role loss while an editor is open and aborts in-flight target reads on denial', async () => {
  vi.useFakeTimers()
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
  rememberSession(actor)
  const tags = deferred<Tag[]>()
  vi.mocked(api.listAdminTags).mockReturnValue(tags.promise)
  vi.mocked(api.listAdminUsers)
    .mockResolvedValueOnce(accounts)
    .mockRejectedValue(new ApiError(403, 'admin_required'))
  vi.spyOn(api, 'me').mockResolvedValue({ ...actor, user: { ...actor.user, is_admin: false } })
  vi.spyOn(api, 'searchAdminWords').mockImplementation(empty)
  mountApp()
  await act(async () => vi.advanceTimersByTimeAsync(1))
  fireEvent.change(screen.getByRole('combobox', { name: 'Аккаунт' }), { target: { value: 'one' } })
  fireEvent.click(screen.getByRole('button', { name: 'Добавить слово' }))
  expect(screen.getByRole('heading', { name: 'Новое слово · owner-one' })).toBeVisible()
  fireEvent.change(screen.getByRole('textbox', { name: /Слово или выражение/ }), {
    target: { value: 'private draft' },
  })
  await act(async () => vi.advanceTimersByTimeAsync(30_001))
  expect(screen.getByRole('heading', { name: 'Словарь' })).toBeVisible()
  expect(screen.queryByDisplayValue('private draft')).not.toBeInTheDocument()
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  expect(vi.mocked(api.listAdminTags).mock.calls[0]?.[1].aborted).toBe(true)
  await act(async () => tags.resolve([tag]))
  expect(screen.queryByText(tag.name)).not.toBeInTheDocument()
})

function stateForm() {
  const form = screen.getByRole('form', { name: 'Статус обучения' })
  const panel = within(form)
  return {
    form,
    learned: panel.getByRole('checkbox', { name: 'Выучено' }),
    excluded: panel.getByRole('checkbox', { name: 'Исключено из обучения' }),
    save: panel.getByRole('button', { name: 'Сохранить статус обучения' }),
  }
}

it('does not silently discard a separate status draft on cancelling the word form', async () => {
  rememberSession(actor)
  vi.spyOn(api, 'searchAdminWords').mockResolvedValue(page(first))
  vi.spyOn(api, 'getAdminWord').mockResolvedValue(first)
  mountApp()
  await selectTarget()
  await edit()
  fireEvent.click(stateForm().learned)
  const cancel = screen.getByRole('button', { name: 'Отмена' })
  fireEvent.click(cancel)
  expect(dialog()).toHaveTextContent('Несохранённые изменения будут потеряны.')
  await cancelDialog()
  expect(stateForm().learned).not.toBeChecked()
  fireEvent.click(cancel)
  await acceptDialog('Продолжить')
  expect(await screen.findByRole('heading', { name: 'ledger' })).toBeVisible()
})

it('saves reviewed flags separately by keyboard, without submitting or discarding the content draft', async () => {
  rememberSession(actor)
  vi.spyOn(api, 'searchAdminWords').mockResolvedValue(page(first))
  const detail = vi.spyOn(api, 'getAdminWord').mockResolvedValueOnce(first)
  const pending = deferred<AdminWordState>()
  const patch = vi.spyOn(api, 'updateAdminWordState').mockReturnValueOnce(pending.promise)
  const put = vi.spyOn(api, 'updateAdminWord').mockResolvedValue(first)
  const user = userEvent.setup()
  mountApp()
  await selectTarget()
  const word = await edit()
  fireEvent.change(word, { target: { value: 'amended' } })
  const { form, learned, excluded, save } = stateForm()
  expect(form).toHaveTextContent('«ledger» · owner-one')
  expect(learned).toBeChecked()
  expect(excluded).toBeChecked()
  expect(save).toBeDisabled()
  act(() => learned.focus())
  await user.keyboard(' ')
  await user.tab()
  expect(excluded).toHaveFocus()
  await user.keyboard(' ')
  const contents = screen.getByRole('form', { name: 'Слово' })
  expect(within(contents).getByRole('button', { name: 'Сохранить' })).toBeDisabled()
  expect(screen.getByRole('status')).toHaveTextContent(
    'Чтобы сохранить слово, сначала сохраните статус обучения или верните прежние значения.',
  )
  fireEvent.submit(contents)
  expect(put).not.toHaveBeenCalled()
  await user.tab()
  expect(save).toHaveFocus()
  await user.keyboard('{Enter}')
  fireEvent.submit(form)
  fireEvent.submit(screen.getByRole('form', { name: 'Слово' }))
  const state = { is_learned: false, is_excluded: false }
  expect(patch).toHaveBeenCalledExactlyOnceWith('one', first, state)
  expect(save).toBeDisabled()
  expect(screen.getByText('Сохраняем изменение…')).toBeVisible()
  expect(put).not.toHaveBeenCalled()
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  detail.mockResolvedValueOnce({ ...first, ...state })
  await act(async () => pending.resolve(state))
  expect(await screen.findByText('Статус обучения сохранён.')).toBeVisible()
  expect(learned).not.toBeChecked()
  expect(excluded).not.toBeChecked()
  expect(save).toBeDisabled()
  expect(word).toHaveValue('amended')
  fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }))
  expect(await screen.findByText('Слово сохранено.')).toBeVisible()
  expect(put).toHaveBeenCalledExactlyOnceWith(
    'one',
    { ...first, ...state },
    expect.objectContaining({ headword: 'amended' }),
  )
})

it('refreshes both flags after a 412 without replaying, including when If-Match is unchanged', async () => {
  rememberSession(actor)
  vi.spyOn(api, 'searchAdminWords').mockResolvedValue(page(first))
  const fresh = { ...first, is_excluded: false }
  const state = { is_learned: false, is_excluded: false }
  const detail = vi
    .spyOn(api, 'getAdminWord')
    .mockResolvedValueOnce(first)
    .mockResolvedValueOnce(fresh)
    .mockResolvedValue({ ...first, ...state })
  const patch = vi
    .spyOn(api, 'updateAdminWordState')
    .mockRejectedValueOnce(new ApiError(412, 'word_changed'))
    .mockResolvedValueOnce(state)
  mountApp()
  await selectTarget()
  await edit()
  fireEvent.click(stateForm().learned)
  fireEvent.click(stateForm().save)
  expect(await screen.findByText(/Слово или статус изменились/)).toBeVisible()
  await waitFor(() => expect(stateForm().excluded).not.toBeChecked())
  expect(stateForm().learned).toBeChecked()
  expect(stateForm().save).toBeDisabled()
  expect(screen.queryByText('Статус обучения сохранён.')).not.toBeInTheDocument()
  expect(detail).toHaveBeenCalledTimes(2)
  expect(patch).toHaveBeenCalledExactlyOnceWith('one', first, {
    is_learned: false,
    is_excluded: true,
  })
  fireEvent.click(stateForm().learned)
  fireEvent.click(stateForm().save)
  expect(await screen.findByText('Статус обучения сохранён.')).toBeVisible()
  expect(patch).toHaveBeenCalledTimes(2)
  expect(patch).toHaveBeenLastCalledWith('one', fresh, state)
})

it('requires a new review of content if reconciliation reads a newer edit token', async () => {
  rememberSession(actor)
  vi.spyOn(api, 'searchAdminWords').mockResolvedValue(page(first))
  vi.spyOn(api, 'getAdminWord')
    .mockResolvedValueOnce(first)
    .mockResolvedValue({ ...first, headword: 'amended', edit_token: '"word-a:2"' })
  vi.spyOn(api, 'updateAdminWordState').mockRejectedValueOnce(new ApiError(412, 'word_changed'))
  const put = vi.spyOn(api, 'updateAdminWord')
  mountApp()
  await selectTarget()
  await edit()
  fireEvent.click(stateForm().learned)
  fireEvent.click(stateForm().save)
  const reload = await screen.findByRole('button', { name: /Загрузить текущую версию/ })
  expect(screen.getByRole('button', { name: 'Сохранить' })).toBeDisabled()
  fireEvent.submit(screen.getByRole('form', { name: 'Слово' }))
  expect(put).not.toHaveBeenCalled()
  fireEvent.click(reload)
  expect(await screen.findByRole('textbox', { name: /Слово или выражение/ })).toHaveValue('amended')
  expect(stateForm().save).toBeDisabled()
})

it('does not confirm or repeat a PATCH when the next GET shows the old flags', async () => {
  rememberSession(actor)
  vi.spyOn(api, 'searchAdminWords').mockResolvedValue(page(first))
  const detail = vi.spyOn(api, 'getAdminWord').mockResolvedValue(first)
  const fetchMock = vi
    .spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(Response.json({ ...first, is_learned: false }))
  mountApp()
  await selectTarget()
  const word = await edit()
  fireEvent.change(word, { target: { value: 'unsaved phrase' } })
  fireEvent.click(stateForm().learned)
  fireEvent.click(stateForm().save)
  expect(await screen.findByRole('alert')).toHaveTextContent(
    'Не удалось подтвердить изменение статуса',
  )
  expect(detail).toHaveBeenCalledTimes(2)
  expect(stateForm().learned).toBeChecked()
  expect(word).toHaveValue('unsaved phrase')
  expect(screen.queryByText('Статус обучения сохранён.')).not.toBeInTheDocument()
  expect(
    fetchMock.mock.calls.filter(
      ([url, init]) => String(url).endsWith('/state') && init?.method === 'PATCH',
    ),
  ).toHaveLength(1)
})

it('preserves the content draft when confirmation fails and only retries the read', async () => {
  rememberSession(actor)
  vi.spyOn(api, 'searchAdminWords').mockResolvedValue(page(first))
  const saved = { ...first, is_learned: false }
  const read = vi
    .spyOn(api, 'getAdminWord')
    .mockResolvedValueOnce(first)
    .mockRejectedValueOnce(new ApiError(503, 'database_busy'))
    .mockResolvedValue(saved)
  const post = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json(saved))
  mountApp()
  await selectTarget()
  const word = await edit()
  fireEvent.change(word, { target: { value: 'unsaved phrase' } })
  fireEvent.click(stateForm().learned)
  fireEvent.click(stateForm().save)
  expect(await screen.findByText(/Не удалось подтвердить изменение статуса/)).toBeVisible()
  expect(word).toHaveValue('unsaved phrase')
  expect(screen.getByRole('button', { name: 'Сохранить' })).toBeDisabled()
  fireEvent.click(screen.getByRole('button', { name: 'Повторить' }))
  await waitFor(() => expect(stateForm().learned).not.toBeChecked())
  expect(word).toHaveValue('unsaved phrase')
  expect(screen.queryByText('Статус обучения сохранён.')).not.toBeInTheDocument()
  expect(read).toHaveBeenCalledTimes(3)
  expect(
    post.mock.calls.filter(
      ([url, init]) => String(url).endsWith('/state') && init?.method === 'PATCH',
    ),
  ).toHaveLength(1)
})

it('reads fresh flags after a mismatched HTTP 200 without confirming or repeating the PATCH', async () => {
  rememberSession(actor)
  vi.spyOn(api, 'searchAdminWords').mockResolvedValue(page(first))
  const detail = vi
    .spyOn(api, 'getAdminWord')
    .mockResolvedValueOnce(first)
    .mockResolvedValue({ ...first, is_learned: false })
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json(first))
  mountApp()
  await selectTarget()
  await edit()
  fireEvent.click(stateForm().learned)
  fireEvent.click(stateForm().save)
  expect(await screen.findByRole('alert')).toHaveTextContent(
    'Не удалось подтвердить изменение статуса',
  )
  await waitFor(() => expect(stateForm().learned).not.toBeChecked())
  expect(stateForm().save).toBeDisabled()
  expect(detail).toHaveBeenCalledTimes(2)
  expect(screen.queryByText('Статус обучения сохранён.')).not.toBeInTheDocument()
  expect(
    fetchMock.mock.calls.filter(
      ([url, init]) => String(url).endsWith('/state') && init?.method === 'PATCH',
    ),
  ).toHaveLength(1)
})

it.each(['target', 'session', 'offline', 'denial'])(
  'discards a late word state write after %s changes',
  async (boundary) => {
    rememberSession(actor)
    const list = vi.spyOn(api, 'searchAdminWords').mockResolvedValue(page(first))
    const detail = vi.spyOn(api, 'getAdminWord').mockResolvedValue(first)
    const pending = deferred<AdminWordState>()
    const patch = vi.spyOn(api, 'updateAdminWordState').mockReturnValueOnce(pending.promise)
    mountApp()
    await selectTarget()
    await edit()
    fireEvent.click(stateForm().learned)
    fireEvent.click(stateForm().save)
    expect(patch).toHaveBeenCalledOnce()

    if (boundary === 'target') {
      list.mockResolvedValue(page(second))
      await selectTarget('two')
      await acceptDialog('Продолжить')
      expect(await screen.findByRole('heading', { name: 'harbor' })).toBeVisible()
    } else if (boundary === 'session') {
      act(() => rememberSession({ ...actor, csrf_token: 'replaced-csrf' }))
      await waitFor(() => expect(screen.getByRole('combobox', { name: 'Аккаунт' })).toHaveValue(''))
    } else if (boundary === 'offline') {
      setOnline(false)
      expect(screen.queryByRole('combobox', { name: 'Аккаунт' })).not.toBeInTheDocument()
      setOnline(true)
      expect(await screen.findByRole('combobox', { name: 'Аккаунт' })).toHaveValue('')
    } else {
      vi.mocked(api.listAdminUsers).mockRejectedValueOnce(new ApiError(403, 'admin_required'))
      vi.spyOn(api, 'me').mockResolvedValue({ ...actor, user: { ...actor.user, is_admin: false } })
      fireEvent.focus(window)
      expect(await screen.findByRole('heading', { name: 'Словарь' })).toBeVisible()
    }

    await act(async () => pending.resolve({ is_learned: false, is_excluded: true }))
    expect(screen.queryByRole('form', { name: 'Статус обучения' })).not.toBeInTheDocument()
    expect(screen.queryByText('Статус обучения сохранён.')).not.toBeInTheDocument()
    expect(detail).toHaveBeenCalledOnce()
    expect(patch).toHaveBeenCalledOnce()
  },
)

const scoreField = () => screen.getByRole('spinbutton', { name: 'Новый балл (0–100)' })
const scoreSave = () => screen.getByRole('button', { name: 'Сохранить балл' })
const scoreForm = () => screen.getByRole('form', { name: 'Изменение видимого прогресса' })

it('preserves an unsaved score when the target switch is cancelled', async () => {
  rememberSession(actor)
  mockProgress()
  const save = vi.spyOn(api, 'updateAdminWordProgress')
  mountApp()
  await selectTarget()
  await openProgress()
  fireEvent.change(scoreField(), { target: { value: '41' } })
  await selectTarget('two')
  expect(dialog()).toHaveTextContent('Несохранённые изменения будут потеряны.')
  await cancelDialog()
  expect(screen.getByRole('heading', { name: 'Прогресс · owner-one' })).toBeVisible()
  expect(scoreField()).toHaveValue(41)
  await selectTarget('two')
  await acceptDialog('Продолжить')
  expect(screen.queryByRole('spinbutton')).not.toBeInTheDocument()
  expect(save).not.toHaveBeenCalled()
})

it('validates the integer bound and changes only the visible score on explicit save', async () => {
  rememberSession(actor)
  const read = mockProgress().mockResolvedValueOnce(initialProgress).mockResolvedValue(withNewScore)
  const pending = deferred<AdminWordProgress>()
  const save = vi.spyOn(api, 'updateAdminWordProgress').mockReturnValueOnce(pending.promise)
  const reset = vi.spyOn(api, 'resetAdminWordProgress')
  const user = userEvent.setup()
  mountApp()
  await selectTarget()
  await openProgress()
  expect(scoreField()).toHaveValue(13)
  expect(scoreSave()).toBeDisabled()
  for (const invalid of ['-1', '101', '1.5', '']) {
    fireEvent.change(scoreField(), { target: { value: invalid } })
    fireEvent.submit(scoreForm())
    expect(await screen.findByRole('alert')).toHaveTextContent('Введите целое число от 0 до 100')
  }
  await user.type(scoreField(), '100')
  expect(save).not.toHaveBeenCalled()
  expect(screen.getByText('13%')).toBeVisible()
  scoreSave().focus()
  await user.keyboard('{Enter}')
  expect(scoreSave()).toBeDisabled()
  fireEvent.submit(scoreForm())
  expect(save).toHaveBeenCalledExactlyOnceWith('one', first.id, initialProgress, 100)
  expect(screen.queryByText('100%')).not.toBeInTheDocument()
  await act(async () => pending.resolve(withNewScore))
  expect(await screen.findByText('Прогресс сохранён.')).toBeVisible()
  expect(screen.getByText('100%')).toBeVisible()
  expect(scoreField()).toHaveValue(100)
  expect(scoreSave()).toBeDisabled()
  expect(screen.getByText('Число повторений').nextElementSibling).toHaveTextContent('7')
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  expect(reset).not.toHaveBeenCalled()
  expect(read).toHaveBeenCalledTimes(2)
})

it('discards a stale score draft and requires a fresh read before another explicit save', async () => {
  rememberSession(actor)
  const fresh = { ...initialProgress, progress: 31, reset_token: 'fresh-score-token' }
  const withZero = { ...fresh, progress: 0, reset_token: 'zero-score-token' }
  const read = mockProgress()
    .mockResolvedValueOnce(initialProgress)
    .mockRejectedValueOnce(new TypeError('Failed to fetch'))
    .mockResolvedValueOnce(fresh)
    .mockResolvedValueOnce(withZero)
  const save = vi
    .spyOn(api, 'updateAdminWordProgress')
    .mockRejectedValueOnce(new ApiError(412, 'progress_changed'))
    .mockResolvedValueOnce(withZero)
  mountApp()
  await selectTarget()
  await openProgress()
  fireEvent.change(scoreField(), { target: { value: '41' } })
  fireEvent.click(scoreSave())
  expect(await screen.findByText(/Прогресс изменился/)).toBeVisible()
  const retry = await screen.findByRole('button', { name: 'Повторить загрузку' })
  expect(screen.queryByRole('spinbutton')).not.toBeInTheDocument()
  expect(read).toHaveBeenCalledTimes(2)
  expect(save).toHaveBeenCalledExactlyOnceWith('one', first.id, initialProgress, 41)
  await userEvent.click(retry)
  await screen.findByText('31%')
  expect(scoreField()).toHaveValue(31)
  expect(scoreSave()).toBeDisabled()
  fireEvent.change(scoreField(), { target: { value: '0' } })
  fireEvent.click(scoreSave())
  expect(await screen.findByText('Прогресс сохранён.')).toBeVisible()
  expect(screen.getByText('0%')).toBeVisible()
  expect(save).toHaveBeenLastCalledWith('one', first.id, fresh, 0)
})

it('refetches after a mismatched score response without repeating the PATCH or claiming success', async () => {
  rememberSession(actor)
  const read = mockProgress().mockResolvedValueOnce(initialProgress).mockResolvedValue(withNewScore)
  const patch = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json(initialProgress))
  mountApp()
  await selectTarget()
  await openProgress()
  fireEvent.change(scoreField(), { target: { value: '100' } })
  fireEvent.click(scoreSave())
  expect(await screen.findByRole('alert')).toHaveTextContent(
    'Не удалось подтвердить сохранение прогресса',
  )
  expect(await screen.findByText('100%')).toBeVisible()
  expect(screen.queryByText('Прогресс сохранён.')).not.toBeInTheDocument()
  expect(read).toHaveBeenCalledTimes(2)
  expect(patch).toHaveBeenCalledOnce()
})

it.each(['different score', 'different snapshot', 'failed read'])(
  'does not confirm a valid score PATCH with %s on verification',
  async (failure) => {
    rememberSession(actor)
    const read = mockProgress().mockResolvedValueOnce(initialProgress)
    if (failure === 'failed read') read.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    else
      read.mockResolvedValueOnce({
        ...withNewScore,
        progress: failure === 'different score' ? 62 : 100,
        reset_token: 'later-score',
      })
    const patch = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json(withNewScore))
    mountApp()
    await selectTarget()
    await openProgress()
    fireEvent.change(scoreField(), { target: { value: '100' } })
    fireEvent.click(scoreSave())
    expect(await screen.findByText(/Не удалось подтвердить сохранение прогресса/)).toBeVisible()
    expect(screen.queryByText('Прогресс сохранён.')).not.toBeInTheDocument()
    if (failure === 'failed read') await screen.findByRole('button', { name: 'Повторить загрузку' })
    else expect(screen.getByText(failure === 'different score' ? '62%' : '100%')).toBeVisible()
    expect(read).toHaveBeenCalledTimes(2)
    expect(patch).toHaveBeenCalledOnce()
  },
)

it('does not apply the completed score response after an account switch', async () => {
  rememberSession(actor)
  const read = mockProgress()
  const write = deferred<AdminWordProgress>()
  const save = vi.spyOn(api, 'updateAdminWordProgress').mockReturnValueOnce(write.promise)
  mountApp()
  await selectTarget()
  await openProgress()
  fireEvent.change(scoreField(), { target: { value: '100' } })
  fireEvent.click(scoreSave())
  vi.mocked(api.searchAdminWords).mockResolvedValue(page(second))
  await selectTarget('two')
  await acceptDialog('Продолжить')
  await screen.findByRole('heading', { name: 'harbor' })
  await act(async () => write.resolve(withNewScore))
  expect(screen.queryByText('Прогресс сохранён.')).not.toBeInTheDocument()
  expect(screen.queryByText('100%')).not.toBeInTheDocument()
  expect(read).toHaveBeenCalledOnce()
  expect(save).toHaveBeenCalledOnce()
})

const initialProgress: AdminWordProgress = {
  progress: 13,
  schedule: {
    stage: 2,
    has_review: true,
    due_at: '2026-03-08T10:00:00Z',
    last_review_at: '2026-03-05T10:00:00Z',
    success_streak: 2,
    review_count: 7,
    lapse_count: 1,
  },
  reset_token: 'initial-progress-token',
}
const withNewScore = { ...initialProgress, progress: 100, reset_token: 'changed-score-token' }
const clearedProgress: AdminWordProgress = {
  progress: 0,
  schedule: {
    stage: 0,
    has_review: false,
    due_at: null,
    last_review_at: null,
    success_streak: 0,
    review_count: 0,
    lapse_count: 0,
  },
  reset_token: 'cleared-progress-token',
}

function mockProgress() {
  vi.spyOn(api, 'searchAdminWords').mockResolvedValue(page(first))
  vi.spyOn(api, 'getAdminWord').mockResolvedValue(first)
  return vi.spyOn(api, 'getAdminWordProgress').mockResolvedValue(initialProgress)
}

async function openProgress() {
  fireEvent.click(await screen.findByRole('button', { name: 'Прогресс: ledger' }))
  return await screen.findByRole('button', { name: 'Сбросить прогресс' })
}

it('removes the pending reset and account details when admin access is suspended', async () => {
  rememberSession(actor)
  mockProgress()
  const reset = vi.spyOn(api, 'resetAdminWordProgress')
  mountApp()
  await selectTarget()
  fireEvent.click(await openProgress())
  expect(dialog()).toHaveTextContent('owner-one')
  setOnline(false)
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  expect(screen.queryByText(/owner-one/)).not.toBeInTheDocument()
  expect(reset).not.toHaveBeenCalled()
})

it('opens progress by keyboard and sends one reset only after confirming the account, word and loss', async () => {
  rememberSession(actor)
  const read = mockProgress()
  const pending = deferred<AdminWordProgress>()
  const reset = vi.spyOn(api, 'resetAdminWordProgress').mockReturnValueOnce(pending.promise)
  const user = userEvent.setup()
  mountApp()
  await selectTarget()
  const open = await screen.findByRole('button', { name: 'Прогресс: ledger' })
  expect(read).not.toHaveBeenCalled()
  open.focus()
  await user.keyboard('{Enter}')
  expect(screen.getByRole('heading', { name: 'Прогресс · owner-one' })).toHaveFocus()
  const button = await screen.findByRole('button', { name: 'Сбросить прогресс' })
  expect(screen.getByRole('heading', { name: 'ledger' })).toBeVisible()
  expect(screen.getByText('13%')).toBeVisible()
  expect(screen.getAllByRole('time').map((time) => time.getAttribute('datetime'))).toEqual([
    '2026-03-08T10:00:00Z',
    '2026-03-05T10:00:00Z',
  ])
  expect(screen.getByText('Число повторений').nextElementSibling).toHaveTextContent('7')
  expect(screen.getByText('Ошибки по расписанию').nextElementSibling).toHaveTextContent('1')
  expect(screen.getByText('Серия успехов').nextElementSibling).toHaveTextContent('2')
  expect(read).toHaveBeenCalledExactlyOnceWith('one', first.id, expect.any(AbortSignal))

  button.focus()
  await user.keyboard('{Enter}')
  expect(
    await screen.findByRole('heading', { name: 'Сбросить прогресс слова «ledger»?' }),
  ).toBeVisible()
  expect(dialog()).toHaveTextContent('owner-one')
  expect(dialog()).toHaveTextContent('расписание')
  expect(dialog()).toHaveTextContent('История ответов сохранится')
  expect(reset).not.toHaveBeenCalled()
  await cancelDialog()
  button.focus()
  await user.keyboard('{Enter}')
  await acceptDialog('Сбросить')
  await waitFor(() =>
    expect(reset).toHaveBeenCalledExactlyOnceWith('one', first.id, initialProgress.reset_token),
  )
  expect(button).toBeDisabled()
  fireEvent.click(button)
  expect(reset).toHaveBeenCalledOnce()
  expect(screen.getByText('13%')).toBeVisible()
  expect(screen.queryByText('0%')).not.toBeInTheDocument()
  expect(screen.queryByText('Прогресс сброшен.')).not.toBeInTheDocument()

  await act(async () => pending.resolve(clearedProgress))
  expect(await screen.findByText('Прогресс сброшен.')).toBeVisible()
  expect(screen.getByText('0%')).toBeVisible()
  expect(screen.getByText('Число повторений').nextElementSibling).toHaveTextContent('0')
  expect(screen.queryByRole('button', { name: 'Сбросить прогресс' })).not.toBeInTheDocument()
  expect(JSON.stringify({ ...sessionStorage, ...localStorage })).not.toMatch(
    /progress-token|ledger/,
  )
})

it('reads fresh progress after a 412; a second reset requires the new word, token and confirmation', async () => {
  rememberSession(actor)
  const fresh = deferred<AdminWordProgress>()
  const read = mockProgress()
    .mockResolvedValueOnce(initialProgress)
    .mockReturnValueOnce(fresh.promise)
  vi.mocked(api.getAdminWord)
    .mockResolvedValueOnce(first)
    .mockResolvedValue({
      ...first,
      headword: 'amended',
    })
  const reset = vi
    .spyOn(api, 'resetAdminWordProgress')
    .mockRejectedValueOnce(new ApiError(412, 'progress_changed'))
    .mockResolvedValueOnce(clearedProgress)
  mountApp()
  await selectTarget()
  fireEvent.click(await openProgress())
  await acceptDialog('Сбросить')
  expect(await screen.findByRole('alert')).toHaveTextContent('Прогресс изменился')
  expect(screen.queryByRole('button', { name: 'Сбросить прогресс' })).not.toBeInTheDocument()
  expect(screen.queryByText('13%')).not.toBeInTheDocument()
  await act(async () => fresh.resolve({ progress: 26, schedule: null, reset_token: 'fresh' }))
  expect(await screen.findByText('26%')).toBeVisible()
  expect(screen.getByText('Расписание повторений отсутствует.')).toBeVisible()
  expect(read).toHaveBeenCalledTimes(2)
  expect(reset).toHaveBeenCalledOnce()

  fireEvent.click(screen.getByRole('button', { name: 'Сбросить прогресс' }))
  expect(
    await screen.findByRole('heading', { name: 'Сбросить прогресс слова «amended»?' }),
  ).toBeVisible()
  expect(dialog()).toHaveTextContent('owner-one')
  await acceptDialog('Сбросить')
  expect(reset).toHaveBeenNthCalledWith(2, 'one', first.id, 'fresh')
  expect(await screen.findByText('Прогресс сброшен.')).toBeVisible()
})

it.each([
  new DOMException('Timed out', 'TimeoutError'),
  new ApiError(202, 'word_progress_unconfirmed'),
])(
  're-reads after an unknown reset outcome without inferring success from a cleared score (%s)',
  async (error) => {
    rememberSession(actor)
    const read = mockProgress()
      .mockResolvedValueOnce(initialProgress)
      .mockResolvedValue(clearedProgress)
    const reset = vi.spyOn(api, 'resetAdminWordProgress').mockRejectedValueOnce(error)
    mountApp()
    await selectTarget()
    fireEvent.click(await openProgress())
    await acceptDialog('Сбросить')
    expect(await screen.findByRole('alert')).toHaveTextContent('Не удалось подтвердить сброс')
    expect(await screen.findByText('0%')).toBeVisible()
    expect(screen.queryByText('Прогресс сброшен.')).not.toBeInTheDocument()
    expect(read).toHaveBeenCalledTimes(2)
    expect(reset).toHaveBeenCalledOnce()
  },
)

it('re-reads after HTTP 200 returns the old progress and never confirms or repeats the reset', async () => {
  rememberSession(actor)
  const read = mockProgress().mockResolvedValue(initialProgress)
  const post = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json(initialProgress))
  mountApp()
  await selectTarget()
  fireEvent.click(await openProgress())
  await acceptDialog('Сбросить')
  expect(await screen.findByRole('alert')).toHaveTextContent('Не удалось подтвердить сброс')
  await waitFor(() => expect(read).toHaveBeenCalledTimes(2))
  expect(screen.queryByText('Прогресс сброшен.')).not.toBeInTheDocument()
  expect(
    post.mock.calls.filter(
      ([url, init]) => String(url).endsWith('/progress/reset') && init?.method === 'POST',
    ),
  ).toHaveLength(1)
})

it.each(['target', 'session', 'offline', 'denial'])(
  'discards a late reset after the progress scope changes (%s)',
  async (boundary) => {
    rememberSession(actor)
    const read = mockProgress()
    const pending = deferred<AdminWordProgress>()
    const reset = vi.spyOn(api, 'resetAdminWordProgress').mockReturnValueOnce(pending.promise)
    mountApp()
    await selectTarget()
    fireEvent.click(await openProgress())
    await acceptDialog('Сбросить')
    await waitFor(() => expect(reset).toHaveBeenCalledOnce())
    if (boundary === 'target') {
      vi.mocked(api.searchAdminWords).mockResolvedValue(page(second))
      await selectTarget('two')
      expect(await screen.findByRole('heading', { name: 'harbor' })).toBeVisible()
    } else if (boundary === 'session') {
      act(() => rememberSession({ ...actor, csrf_token: 'replaced-csrf' }))
      await waitFor(() => expect(screen.getByRole('combobox', { name: 'Аккаунт' })).toHaveValue(''))
    } else if (boundary === 'offline') {
      setOnline(false)
      expect(screen.queryByRole('combobox', { name: 'Аккаунт' })).not.toBeInTheDocument()
    } else {
      vi.mocked(api.listAdminUsers).mockRejectedValueOnce(new ApiError(403, 'admin_required'))
      vi.spyOn(api, 'me').mockResolvedValue({ ...actor, user: { ...actor.user, is_admin: false } })
      fireEvent.focus(window)
      expect(await screen.findByRole('heading', { name: 'Словарь' })).toBeVisible()
    }

    await act(async () => pending.resolve(clearedProgress))
    expect(screen.queryByText('Прогресс · owner-one')).not.toBeInTheDocument()
    expect(screen.queryByText('Прогресс сброшен.')).not.toBeInTheDocument()
    expect(read).toHaveBeenCalledOnce()
    expect(reset).toHaveBeenCalledOnce()
  },
)
