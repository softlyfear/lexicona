import { QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { StrictMode } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import {
  ApiError,
  api,
  setCsrfToken,
  type AdminUser,
  type AdminWord,
  type Session,
  type Tag,
} from './api'
import { App } from './App'
import { queryClient, rememberSession } from './session'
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
const tag = { id: 'tag-one', name: 'Исходный тег' }
const renamed = { ...tag, name: 'Новое имя' }
const second = { id: 'tag-two', name: 'Чужой тег' }
const noFetch = vi.fn<typeof fetch>(async () => {
  throw new Error('Unexpected request in admin tags test')
})

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((success) => {
    resolve = success
  })
  return { promise, resolve }
}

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

const input = () => screen.getByRole('textbox', { name: 'Имя тега' })
const button = (name: string) => screen.getByRole('button', { name })

beforeEach(() => {
  window.history.replaceState(null, '', '/admin/tags')
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true)
  vi.spyOn(api, 'listAdminUsers').mockResolvedValue(accounts)
  vi.spyOn(api, 'listAdminTags').mockResolvedValue([tag])
  vi.stubGlobal('fetch', noFetch)
})

afterEach(() => {
  cleanup()
  queryClient.clear()
  localStorage.clear()
  sessionStorage.clear()
  setCsrfToken('')
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  noFetch.mockClear()
  window.history.replaceState(null, '', '/')
})

it('does not expose tags or request accounts for a regular user', async () => {
  rememberSession({ ...actor, user: { ...actor.user, is_admin: false } })
  mountApp()
  expect(await screen.findByRole('heading', { name: 'Словарь' })).toBeVisible()
  expect(screen.queryByRole('link', { name: 'Теги' })).not.toBeInTheDocument()
  expect(api.listAdminUsers).not.toHaveBeenCalled()
  expect(api.listAdminTags).not.toHaveBeenCalled()
})

it('reconciles an unconfirmed 202 deletion without showing success or repeating the write', async () => {
  rememberSession(actor)
  noFetch.mockResolvedValueOnce(Response.json({}, { status: 202 }))
  mountApp()
  await selectTarget()
  await userEvent.click(await screen.findByRole('button', { name: `Удалить: ${tag.name}` }))
  await userEvent.click(button('Подтвердить удаление'))
  expect(await screen.findByRole('alert')).toHaveTextContent('Не удалось подтвердить изменение')
  await waitFor(() => expect(api.listAdminTags).toHaveBeenCalledTimes(2))
  expect(await screen.findByRole('button', { name: `Удалить: ${tag.name}` })).toBeVisible()
  expect(screen.queryByText('Тег удалён.')).not.toBeInTheDocument()
  expect(noFetch.mock.calls.filter(([url]) => String(url).endsWith('/delete'))).toHaveLength(1)
})

it('uses the keyboard and selected owner to create, rename and confirm delete without other I/O', async () => {
  window.history.replaceState(null, '', '/admin/users')
  vi.spyOn(api, 'getAdminAiTranslationDefault').mockResolvedValue({ ai_translation_enabled: false })
  rememberSession(actor)
  const user = userEvent.setup()
  let data: Tag[] = []
  vi.mocked(api.listAdminTags).mockImplementation(async () => data)
  const create = vi.spyOn(api, 'createAdminTag').mockImplementation(async () => {
    data = [tag]
    return tag
  })
  const rename = vi.spyOn(api, 'renameAdminTag').mockImplementation(async () => {
    data = [renamed]
    return renamed
  })
  const remove = vi.spyOn(api, 'deleteAdminTag').mockImplementation(async () => {
    data = []
  })
  mountApp(true)

  const tab = screen.getByRole('link', { name: 'Теги' })
  tab.focus()
  await user.keyboard('{Enter}')
  expect(tab).toHaveAttribute('aria-current', 'page')
  const selector = await screen.findByRole('combobox', { name: 'Аккаунт' })
  expect(selector).toHaveValue('')
  expect(api.listAdminTags).not.toHaveBeenCalled()
  await user.selectOptions(selector, 'one')
  expect(await screen.findByText('У аккаунта нет тегов.')).toBeVisible()
  expect(api.listAdminTags).toHaveBeenLastCalledWith('one', expect.any(AbortSignal))

  await user.click(button('Добавить тег'))
  expect(screen.getByRole('heading', { name: 'Новый тег' })).toHaveFocus()
  await user.keyboard('{Tab}')
  expect(input()).toHaveFocus()
  await user.keyboard('  Исходный   тег  {Enter}')
  expect(await screen.findByText('Тег сохранён.')).toBeVisible()
  expect(create).toHaveBeenCalledExactlyOnceWith('one', tag.name)

  await user.click(await screen.findByRole('button', { name: `Переименовать: ${tag.name}` }))
  expect(input()).toHaveValue(tag.name)
  await user.clear(input())
  await user.type(input(), `${renamed.name}{Enter}`)
  expect(await screen.findByText(renamed.name)).toBeVisible()
  expect(rename).toHaveBeenCalledExactlyOnceWith('one', tag, renamed.name)
  expect(window.location.search).toBe('')
  expect(JSON.stringify({ ...sessionStorage, ...localStorage })).not.toContain(renamed.name)

  await user.click(button(`Удалить: ${renamed.name}`))
  expect(screen.getByText('Удалить «Новое имя» из аккаунта «owner-one»?')).toBeVisible()
  expect(remove).not.toHaveBeenCalled()
  await user.click(button('Отмена'))
  expect(remove).not.toHaveBeenCalled()
  await user.click(button(`Удалить: ${renamed.name}`))
  await user.click(button('Подтвердить удаление'))
  expect(await screen.findByText('Тег удалён.')).toBeVisible()
  expect(await screen.findByText('У аккаунта нет тегов.')).toBeVisible()
  expect(remove).toHaveBeenCalledExactlyOnceWith('one', renamed)
  expect(noFetch).not.toHaveBeenCalled()
})

it.each(['Добавить тег', `Переименовать: ${tag.name}`])(
  'keeps the %s draft and target when a switch is cancelled',
  async (action) => {
    rememberSession(actor)
    vi.mocked(api.listAdminTags).mockImplementation(async (id) => [id === 'one' ? tag : second])
    const user = userEvent.setup()
    mountApp()
    await selectTarget()
    await user.click(await screen.findByRole('button', { name: action }))
    fireEvent.change(input(), { target: { value: 'Черновик тега' } })
    const selector = screen.getByRole('combobox', { name: 'Аккаунт' })
    await user.selectOptions(selector, 'two')
    expect(dialog()).toHaveTextContent('Несохранённые изменения будут потеряны.')
    await cancelDialog()
    expect(selector).toHaveValue('one')
    expect(input()).toHaveValue('Черновик тега')
    expect(api.listAdminTags).not.toHaveBeenCalledWith('two', expect.anything())
    await user.selectOptions(selector, 'two')
    await acceptDialog('Продолжить')
    expect(await screen.findByText(second.name)).toBeVisible()
    expect(selector).toHaveValue('two')
    expect(screen.queryByRole('textbox', { name: 'Имя тега' })).not.toBeInTheDocument()
    expect(noFetch).not.toHaveBeenCalled()
  },
)

it('loads tags explicitly, retries reads and explains duplicate names and in-use deletion', async () => {
  rememberSession(actor)
  const reading = deferred<Tag[]>()
  vi.mocked(api.listAdminTags)
    .mockRejectedValueOnce(new TypeError('Failed to fetch'))
    .mockReturnValueOnce(reading.promise)
  const create = vi.spyOn(api, 'createAdminTag').mockRejectedValue(new ApiError(409, 'tag_exists'))
  const remove = vi.spyOn(api, 'deleteAdminTag').mockRejectedValue(new ApiError(409, 'tag_in_use'))
  mountApp()
  await selectTarget()
  expect(await screen.findByRole('alert')).toHaveTextContent('Нет связи с сервером')
  expect(api.listAdminTags).toHaveBeenCalledOnce()
  fireEvent.click(button('Повторить'))
  expect(await screen.findByText('Загружаем теги…')).toBeVisible()
  await act(async () => reading.resolve([tag]))

  fireEvent.click(await screen.findByRole('button', { name: 'Добавить тег' }))
  fireEvent.change(input(), { target: { value: '  ' } })
  fireEvent.click(button('Сохранить'))
  expect(screen.getByRole('alert')).toHaveTextContent('от 1 до 80 символов')
  expect(create).not.toHaveBeenCalled()
  fireEvent.change(input(), { target: { value: tag.name } })
  fireEvent.click(button('Сохранить'))
  expect(await screen.findByText('Тег с таким именем уже есть.')).toBeVisible()
  expect(input()).toHaveValue(tag.name)
  fireEvent.click(button('Отмена'))
  fireEvent.click(button(`Удалить: ${tag.name}`))
  fireEvent.click(button('Подтвердить удаление'))
  const error = await screen.findByRole('alert')
  expect(error).toHaveTextContent('Снимите его со слов в панели «Слова тега»')
  expect(error).toHaveTextContent('уберите из сохранённых настроек аккаунта')
  expect(remove).toHaveBeenCalledExactlyOnceWith('one', tag)
  expect(screen.queryByText('Тег удалён.')).not.toBeInTheDocument()
})

it('refetches stale deletions without replay and requires confirmation of the fresh name', async () => {
  rememberSession(actor)
  vi.mocked(api.listAdminTags).mockResolvedValueOnce([tag]).mockResolvedValue([renamed])
  const remove = vi
    .spyOn(api, 'deleteAdminTag')
    .mockRejectedValueOnce(new ApiError(412, 'tag_changed'))
    .mockResolvedValue(undefined)
  mountApp()
  await selectTarget()
  fireEvent.click(await screen.findByRole('button', { name: `Удалить: ${tag.name}` }))
  fireEvent.click(button('Подтвердить удаление'))
  expect(await screen.findByRole('alert')).toHaveTextContent('Тег изменился')
  fireEvent.click(await screen.findByRole('button', { name: `Удалить: ${renamed.name}` }))
  expect(screen.getByText('Удалить «Новое имя» из аккаунта «owner-one»?')).toBeVisible()
  expect(remove).toHaveBeenCalledExactlyOnceWith('one', tag)
  fireEvent.click(button('Подтвердить удаление'))
  await waitFor(() => expect(remove).toHaveBeenCalledTimes(2))
  expect(remove).toHaveBeenLastCalledWith('one', renamed)
  await screen.findByText('Тег удалён.')
})

it('reconciles an unconfirmed rename and suppresses repeated submits while pending', async () => {
  rememberSession(actor)
  const pending = deferred<void>()
  vi.mocked(api.listAdminTags).mockResolvedValueOnce([tag]).mockResolvedValue([renamed])
  const rename = vi.spyOn(api, 'renameAdminTag').mockImplementation(async () => {
    await pending.promise
    throw new DOMException('Timed out', 'TimeoutError')
  })
  mountApp()
  await selectTarget()
  fireEvent.click(await screen.findByRole('button', { name: `Переименовать: ${tag.name}` }))
  fireEvent.change(input(), { target: { value: renamed.name } })
  fireEvent.click(button('Сохранить'))
  expect(button('Сохранить')).toBeDisabled()
  fireEvent.submit(screen.getByRole('form', { name: 'Переименование тега' }))
  await act(async () => pending.resolve())
  expect(await screen.findByRole('alert')).toHaveTextContent('Не удалось подтвердить изменение')
  expect(await screen.findByText(renamed.name)).toBeVisible()
  expect(screen.queryByText('Тег сохранён.')).not.toBeInTheDocument()
  expect(rename).toHaveBeenCalledExactlyOnceWith('one', tag, renamed.name)
  expect(api.listAdminTags).toHaveBeenCalledTimes(2)
})

it('aborts an old target read and never renders the completed response after changing accounts', async () => {
  rememberSession(actor)
  const reading = deferred<Tag[]>()
  vi.mocked(api.listAdminTags).mockReturnValueOnce(reading.promise).mockResolvedValue([second])
  mountApp()
  await selectTarget()
  await waitFor(() => expect(api.listAdminTags).toHaveBeenCalledOnce())
  await selectTarget('two')
  expect(await screen.findByText(second.name)).toBeVisible()
  expect(vi.mocked(api.listAdminTags).mock.calls[0]?.[1].aborted).toBe(true)
  await act(async () => reading.resolve([tag]))
  expect(screen.queryByText(tag.name)).not.toBeInTheDocument()
})

it.each(['target', 'session', 'offline', 'role loss'])(
  'discards the draft and ignores late writes when %s changes',
  async (boundary) => {
    rememberSession(actor)
    const pending = deferred<Tag>()
    const rename = vi.spyOn(api, 'renameAdminTag').mockReturnValue(pending.promise)
    vi.mocked(api.listAdminTags).mockImplementation(async (id) => (id === 'one' ? [tag] : [second]))
    mountApp(true)
    await selectTarget()
    fireEvent.click(await screen.findByRole('button', { name: `Переименовать: ${tag.name}` }))
    fireEvent.change(input(), { target: { value: renamed.name } })
    fireEvent.click(button('Сохранить'))
    expect(rename).toHaveBeenCalledExactlyOnceWith('one', tag, renamed.name)

    if (boundary === 'target') {
      await selectTarget('two')
      await acceptDialog('Продолжить')
      expect(await screen.findByText(second.name)).toBeVisible()
    } else if (boundary === 'session') {
      act(() => rememberSession({ ...actor, csrf_token: 'replacement-csrf' }))
      await waitFor(() => expect(screen.getByRole('combobox', { name: 'Аккаунт' })).toHaveValue(''))
    } else if (boundary === 'offline') {
      vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
      fireEvent(window, new Event('offline'))
      expect(screen.queryByRole('combobox', { name: 'Аккаунт' })).not.toBeInTheDocument()
    } else {
      vi.mocked(api.listAdminUsers).mockRejectedValue(new ApiError(403, 'admin_required'))
      vi.spyOn(api, 'me').mockResolvedValue({ ...actor, user: { ...actor.user, is_admin: false } })
      fireEvent.focus(window)
      expect(await screen.findByRole('heading', { name: 'Словарь' })).toBeVisible()
    }
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()

    const reads = vi.mocked(api.listAdminTags).mock.calls.length
    await act(async () => pending.resolve(renamed))
    expect(screen.queryByRole('textbox', { name: 'Имя тега' })).not.toBeInTheDocument()
    expect(screen.queryByText('Тег сохранён.')).not.toBeInTheDocument()
    expect(api.listAdminTags).toHaveBeenCalledTimes(reads)
    expect(rename).toHaveBeenCalledOnce()
    if (boundary === 'offline') {
      vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true)
      fireEvent(window, new Event('online'))
      expect(await screen.findByRole('combobox', { name: 'Аккаунт' })).toHaveValue('')
    }
  },
)

const member: AdminWord = {
  id: 'word-a',
  headword: 'ledger',
  translations: ['реестр'],
  transcription: null,
  example_en: null,
  example_ru: null,
  note: null,
  tags: [tag],
  progress: 13,
  is_learned: true,
  is_excluded: false,
  created_at: '2026-03-01T10:00:00',
  updated_at: '2026-03-01T10:00:00',
  edit_token: '"word-a:4"',
}
const candidate = {
  ...member,
  id: 'word-b',
  headword: 'harbor',
  translations: ['гавань'],
  tags: [second],
  edit_token: '"word-b:1"',
}
const wordPage = (items: AdminWord[] = [], next_offset: number | null = null) => ({
  items,
  next_offset,
})

async function openMembership() {
  fireEvent.click(await screen.findByRole('button', { name: `Слова тега: ${tag.name}` }))
}

it('pages and searches both sides of one tag and refreshes the current page after an explicit link change', async () => {
  rememberSession(actor)
  let memberLinked = true
  let candidateLinked = false
  const search = vi
    .spyOn(api, 'searchAdminWords')
    .mockImplementation(async (_, { q, offset, tag: filter }) => {
      if (filter?.linked) return wordPage(memberLinked && (!q || q === 'реестр') ? [member] : [])
      if (q !== 'гавань') return wordPage()
      if (offset === 0) return wordPage([], 50)
      return wordPage(candidateLinked ? [] : [candidate])
    })
  const change = vi
    .spyOn(api, 'updateAdminWordTag')
    .mockImplementation(async (_owner, word, _tag, linked) => {
      if (word.id === member.id) memberLinked = linked
      else candidateLinked = linked
    })
  const detail = vi
    .spyOn(api, 'getAdminWord')
    .mockImplementation(async (_, id) =>
      id === member.id
        ? { ...member, tags: memberLinked ? [tag] : [] }
        : { ...candidate, tags: candidateLinked ? [second, tag] : [second] },
    )
  const deleteWord = vi.spyOn(api, 'deleteAdminWord')
  const user = userEvent.setup()
  mountApp()
  await selectTarget()
  const open = await screen.findByRole('button', { name: `Слова тега: ${tag.name}` })
  open.focus()
  await user.keyboard('{Enter}')
  expect(screen.getByRole('heading', { name: /Слова тега.*owner-one/ })).toHaveFocus()
  const field = screen.getByRole('searchbox', { name: 'Поиск по словам и переводам' })
  await user.type(field, 'реестр{Enter}')
  await waitFor(() =>
    expect(search).toHaveBeenLastCalledWith(
      'one',
      { q: 'реестр', offset: 0, tag: { id: tag.id, linked: true } },
      expect.any(AbortSignal),
    ),
  )
  expect(change).not.toHaveBeenCalled()
  const remove = await screen.findByRole('button', { name: 'Снять тег: ledger' })
  remove.focus()
  await user.keyboard('{Enter}')
  expect(await screen.findByText('Тег снят со слова.')).toBeVisible()
  expect(screen.queryByRole('button', { name: 'Снять тег: ledger' })).not.toBeInTheDocument()
  expect(change).toHaveBeenCalledExactlyOnceWith('one', member, tag, false)

  await user.click(button('Без тега'))
  await user.clear(field)
  await user.type(field, 'гавань{Enter}')
  await user.click(await screen.findByRole('button', { name: 'Далее' }))
  const add = await screen.findByRole('button', { name: 'Добавить тег: harbor' })
  expect(screen.getByText('Страница 2')).toBeVisible()
  await user.click(add)
  expect(await screen.findByText('Тег добавлен к слову.')).toBeVisible()
  expect(search).toHaveBeenLastCalledWith(
    'one',
    { q: 'гавань', offset: 50, tag: { id: tag.id, linked: false } },
    expect.any(AbortSignal),
  )
  expect(screen.queryByRole('button', { name: 'Добавить тег: harbor' })).not.toBeInTheDocument()
  expect(change).toHaveBeenCalledTimes(2)
  expect(change).toHaveBeenLastCalledWith('one', candidate, tag, true)
  expect(detail.mock.calls).toEqual([
    ['one', member.id, expect.any(AbortSignal)],
    ['one', candidate.id, expect.any(AbortSignal)],
  ])
  expect(window.location.search).toBe('')
  expect(deleteWord).not.toHaveBeenCalled()
})

it('keeps focus at the results through delayed keyboard paging, including the last page', async () => {
  rememberSession(actor)
  const secondPage = deferred<ReturnType<typeof wordPage>>()
  const lastPage = deferred<ReturnType<typeof wordPage>>()
  const secondWord = { ...member, id: 'word-b', headword: 'harbor' }
  const lastWord = { ...member, id: 'word-c', headword: 'coast' }
  const search = vi
    .spyOn(api, 'searchAdminWords')
    .mockResolvedValueOnce(wordPage([member], 50))
    .mockReturnValueOnce(secondPage.promise)
    .mockReturnValueOnce(lastPage.promise)
    .mockResolvedValueOnce(wordPage([secondWord], 100))
  const user = userEvent.setup()
  mountApp()
  await selectTarget()
  await openMembership()

  const next = await screen.findByRole('button', { name: 'Далее' })
  next.focus()
  await user.keyboard('{Enter}')
  const pageStatus = await screen.findByText('Загружаем слова…')
  expect(pageStatus).toHaveFocus()
  expect(screen.queryByRole('button', { name: 'Снять тег: ledger' })).not.toBeInTheDocument()
  expect(button('Назад')).toBeDisabled()
  expect(button('Далее')).toBeDisabled()
  await user.keyboard('{Enter}')
  expect(search).toHaveBeenCalledTimes(2)

  await act(async () => secondPage.resolve(wordPage([secondWord], 100)))
  expect(await screen.findByText('Страница 2')).toBe(pageStatus)
  expect(pageStatus).toHaveFocus()
  await user.tab()
  expect(button('Снять тег: harbor')).toHaveFocus()
  await user.tab()
  expect(button('Назад')).toHaveFocus()
  await user.tab()
  expect(button('Далее')).toHaveFocus()
  await user.keyboard('{Enter}')
  expect(await screen.findByText('Загружаем слова…')).toHaveFocus()

  await act(async () => lastPage.resolve(wordPage([lastWord])))
  expect(await screen.findByText('Страница 3')).toBe(pageStatus)
  expect(pageStatus).toHaveFocus()
  expect(button('Далее')).toBeDisabled()
  await user.tab()
  expect(button('Снять тег: coast')).toHaveFocus()
  await user.tab()
  expect(button('Назад')).toHaveFocus()
  await user.tab()
  expect(button('К списку тегов')).toHaveFocus()
  expect(search).toHaveBeenCalledTimes(3)
  await user.tab({ shift: true })
  expect(button('Назад')).toHaveFocus()
  await user.keyboard('{Enter}')
  expect(await screen.findByText('Страница 2')).toHaveFocus()
  expect(search).toHaveBeenLastCalledWith(
    'one',
    { q: '', offset: 50, tag: { id: tag.id, linked: true } },
    expect.any(AbortSignal),
  )
})

it('requires a new row and tag snapshot after a stale membership write and disables actions after a failed refresh', async () => {
  rememberSession(actor)
  const fresh = { ...member, tags: [renamed], edit_token: '"word-a:5"' }
  const search = vi
    .spyOn(api, 'searchAdminWords')
    .mockResolvedValueOnce(wordPage([member]))
    .mockRejectedValueOnce(new TypeError('Failed to fetch'))
    .mockResolvedValueOnce(wordPage([fresh]))
    .mockResolvedValue(wordPage())
  vi.mocked(api.listAdminTags).mockResolvedValueOnce([tag]).mockResolvedValue([renamed])
  const change = vi
    .spyOn(api, 'updateAdminWordTag')
    .mockRejectedValueOnce(new ApiError(412, 'tag_changed'))
    .mockResolvedValue(undefined)
  vi.spyOn(api, 'getAdminWord').mockResolvedValue({ ...fresh, tags: [] })
  mountApp()
  await selectTarget()
  await openMembership()
  fireEvent.click(await screen.findByRole('button', { name: 'Снять тег: ledger' }))
  expect(
    await screen.findByText('Слово или тег изменились. Проверьте обновлённый список.'),
  ).toBeVisible()
  expect(await screen.findByRole('heading', { name: /Новое имя/ })).toBeVisible()
  await screen.findByRole('button', { name: 'Повторить загрузку слов' })
  expect(screen.queryByRole('button', { name: 'Снять тег: ledger' })).not.toBeInTheDocument()
  expect(change).toHaveBeenCalledExactlyOnceWith('one', member, tag, false)
  expect(search).toHaveBeenCalledTimes(2)

  await userEvent.click(button('Повторить загрузку слов'))
  await userEvent.click(await screen.findByRole('button', { name: 'Снять тег: ledger' }))
  expect(await screen.findByText('Тег снят со слова.')).toBeVisible()
  expect(change).toHaveBeenLastCalledWith('one', fresh, renamed, false)
})

it('refetches after a materially mismatched membership response without replaying or claiming success', async () => {
  rememberSession(actor)
  const search = vi
    .spyOn(api, 'searchAdminWords')
    .mockResolvedValueOnce(wordPage([member]))
    .mockResolvedValue(wordPage())
  // The requested removal may have committed even if the response still shows the link.
  noFetch.mockResolvedValueOnce(Response.json(member))
  mountApp()
  await selectTarget()
  await openMembership()
  fireEvent.click(await screen.findByRole('button', { name: 'Снять тег: ledger' }))
  expect(await screen.findByRole('alert')).toHaveTextContent(
    'Не удалось подтвердить изменение связи',
  )
  expect(await screen.findByText('Нет подходящих слов.')).toBeVisible()
  expect(screen.queryByText('Тег снят со слова.')).not.toBeInTheDocument()
  expect(search).toHaveBeenCalledTimes(2)
  expect(noFetch).toHaveBeenCalledOnce()
})

it('explains the server tag limit and refreshes the unchanged nonmember results', async () => {
  rememberSession(actor)
  const search = vi
    .spyOn(api, 'searchAdminWords')
    .mockResolvedValueOnce(wordPage())
    .mockResolvedValue(wordPage([candidate]))
  const change = vi
    .spyOn(api, 'updateAdminWordTag')
    .mockRejectedValueOnce(new ApiError(409, 'word_tag_limit'))
  mountApp()
  await selectTarget()
  await openMembership()
  fireEvent.click(button('Без тега'))
  fireEvent.click(await screen.findByRole('button', { name: 'Добавить тег: harbor' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('У слова уже 20 тегов.')
  expect(await screen.findByRole('button', { name: 'Добавить тег: harbor' })).toBeVisible()
  expect(change).toHaveBeenCalledExactlyOnceWith('one', candidate, tag, true)
  expect(search).toHaveBeenCalledTimes(3)
})

it.each(['unchanged word', 'detail read failed', 'list refresh failed'])(
  'does not confirm a seemingly valid membership write when %s',
  async (failure) => {
    rememberSession(actor)
    const search = vi.spyOn(api, 'searchAdminWords').mockResolvedValueOnce(wordPage([member]))
    if (failure === 'list refresh failed')
      search.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    else search.mockResolvedValueOnce(wordPage())
    const detail = vi.spyOn(api, 'getAdminWord')
    if (failure === 'detail read failed')
      detail.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    else
      detail.mockResolvedValueOnce(failure === 'unchanged word' ? member : { ...member, tags: [] })
    noFetch.mockResolvedValueOnce(Response.json({ ...member, tags: [], edit_token: '"word-a:5"' }))
    mountApp()
    await selectTarget()
    await openMembership()
    fireEvent.click(await screen.findByRole('button', { name: 'Снять тег: ledger' }))
    expect(await screen.findByText(/Не удалось подтвердить изменение связи/)).toBeVisible()
    expect(screen.queryByText('Тег снят со слова.')).not.toBeInTheDocument()
    expect(detail).toHaveBeenCalledExactlyOnceWith('one', member.id, expect.any(AbortSignal))
    expect(search).toHaveBeenCalledTimes(2)
    expect(noFetch).toHaveBeenCalledOnce()
  },
)

it('ignores a pending membership write after switching accounts', async () => {
  rememberSession(actor)
  vi.mocked(api.listAdminTags).mockImplementation(async (id) => (id === 'one' ? [tag] : [second]))
  const search = vi.spyOn(api, 'searchAdminWords').mockResolvedValue(wordPage([member]))
  const write = deferred<void>()
  const change = vi.spyOn(api, 'updateAdminWordTag').mockReturnValue(write.promise)
  mountApp(true)
  await selectTarget()
  await openMembership()
  const remove = await screen.findByRole('button', { name: 'Снять тег: ledger' })
  fireEvent.click(remove)
  expect(remove).toBeDisabled()
  fireEvent.click(remove)
  await selectTarget('two')
  expect(await screen.findByText(second.name)).toBeVisible()
  const reads = search.mock.calls.length
  await act(async () => write.resolve())
  expect(screen.queryByText('ledger')).not.toBeInTheDocument()
  expect(screen.queryByText('Тег снят со слова.')).not.toBeInTheDocument()
  expect(change).toHaveBeenCalledExactlyOnceWith('one', member, tag, false)
  expect(search).toHaveBeenCalledTimes(reads)
})
