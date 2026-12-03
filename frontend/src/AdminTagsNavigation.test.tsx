import { QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { StrictMode } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ApiError, api, setCsrfToken, type AdminUser, type Session, type Tag } from './api'
import { App } from './App'
import { queryClient, rememberSession } from './session'

vi.mock('./pages/WordsPage', () => ({ WordsPage: () => <h1>Словарь</h1> }))

const actor: Session = {
  user: { id: 'manager', login: 'manager', difficulty: 'medium', is_admin: true },
  csrf_token: 'manager-csrf',
}
const accounts: AdminUser[] = ['one', 'two'].map((id) => ({
  id,
  login: `owner-${id}`,
  display_name: null,
  difficulty: 'medium',
  is_admin: false,
  is_blocked: id === 'one',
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
  expect(error).toHaveTextContent('Снимите его со слов во вкладке «Слова»')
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
