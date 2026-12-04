import { QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ApiError, api, setCsrfToken, type AdminUser, type Session } from './api'
import { App } from './App'
import { DEFAULT_SPEECH_DTO } from './pages/adminPreferenceDraft'
import { getSessionRevision, queryClient, rememberSession, verifyOfflineSession } from './session'

vi.mock('./pages/WordsPage', () => ({
  WordsPage: () => <h1>Словарь</h1>,
}))

const admin: Session = {
  user: {
    id: 'manager',
    login: 'manager',
    difficulty: 'medium',
    is_admin: true,
    ai_translation_enabled: false,
  },
  csrf_token: 'admin-csrf',
}
const adminRow: AdminUser = {
  id: admin.user.id,
  login: admin.user.login,
  display_name: null,
  difficulty: 'easy',
  is_admin: true,
  is_blocked: false,
  ai_translation_enabled: false,
  ai_translation_override: null,
}
const member: AdminUser = {
  id: 'member',
  login: 'member',
  display_name: 'Участник',
  difficulty: 'medium',
  is_admin: false,
  is_blocked: false,
  ai_translation_enabled: false,
  ai_translation_override: null,
}

let online = true

function mountApp() {
  return render(
    <QueryClientProvider client={queryClient}>
      <App />
    </QueryClientProvider>,
  )
}

function setOnline(value: boolean) {
  act(() => {
    online = value
    window.dispatchEvent(new Event(value ? 'online' : 'offline'))
  })
}

beforeEach(() => {
  window.history.replaceState(null, '', '/admin/users')
  online = true
  vi.spyOn(navigator, 'onLine', 'get').mockImplementation(() => online)
  vi.spyOn(window, 'confirm').mockReturnValue(true)
  vi.spyOn(api, 'getAdminAiTranslationDefault').mockResolvedValue({ ai_translation_enabled: false })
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

async function openMemberPreferences() {
  rememberSession(admin)
  vi.spyOn(api, 'listAdminUsers').mockResolvedValue([adminRow, member])
  const tags = vi.spyOn(api, 'listAdminTags').mockResolvedValue([{ id: 'target-tag', name: 'Дом' }])
  const browser = userEvent.setup()
  mountApp()
  await browser.click(await screen.findByRole('button', { name: 'Настройки: member' }))
  expect(tags).toHaveBeenCalledWith(member.id, expect.any(AbortSignal))
  return browser
}

it('preserves explicit on and off across global changes and recomputes inherited access', async () => {
  rememberSession(admin)
  let enabled = false
  const overrides = new Map<string, boolean | null>([
    [adminRow.id, null],
    [member.id, null],
  ])
  const project = (row: AdminUser) => ({
    ...row,
    ai_translation_enabled: overrides.get(row.id) ?? enabled,
    ai_translation_override: overrides.get(row.id) ?? null,
  })
  const list = vi
    .spyOn(api, 'listAdminUsers')
    .mockImplementation(async () => [adminRow, member].map(project))
  vi.mocked(api.getAdminAiTranslationDefault).mockImplementation(async () => ({
    ai_translation_enabled: enabled,
  }))
  const defaultPatch = vi
    .spyOn(api, 'setAdminAiTranslationDefault')
    .mockImplementation(async (value) => {
      enabled = value
      return { ai_translation_enabled: enabled }
    })
  const patch = vi.spyOn(api, 'setAdminUserAiTranslation').mockImplementation(async (id, value) => {
    overrides.set(id, value)
    return project(id === adminRow.id ? adminRow : member)
  })
  const me = vi.spyOn(api, 'me').mockImplementation(async () => ({
    ...admin,
    user: { ...admin.user, ai_translation_enabled: project(adminRow).ai_translation_enabled },
  }))
  const user = userEvent.setup()
  mountApp()
  const target = await screen.findByRole('combobox', { name: 'ИИ-подсказки: member' })
  const global = await screen.findByRole('button', { name: 'ИИ-подсказки по умолчанию' })
  const own = screen.getByRole('combobox', { name: 'ИИ-подсказки: manager' })
  expect(global).toHaveAttribute('aria-pressed', 'false')
  expect(target).toHaveValue('inherit')
  expect(target).toHaveAccessibleDescription('Сейчас выключено')
  await user.selectOptions(target, 'on')
  await waitFor(() => expect(target).toHaveValue('on'))
  expect(patch).toHaveBeenNthCalledWith(1, member.id, true)
  expect(queryClient.getQueryData<Session>(['session'])?.user.ai_translation_enabled).toBe(false)

  await user.click(global)
  await waitFor(() => expect(own).toBeEnabled())
  expect(global).toHaveAttribute('aria-pressed', 'true')
  expect(defaultPatch).toHaveBeenNthCalledWith(1, true)
  expect(list.mock.calls.length).toBeGreaterThan(1)
  expect(me).toHaveBeenCalled()
  expect(target).toHaveValue('on')
  expect(own).toHaveAccessibleDescription('Сейчас включено')

  await user.selectOptions(own, 'off')
  await waitFor(() => expect(own).toHaveValue('off'))
  expect(global).toHaveAttribute('aria-pressed', 'true')
  expect(patch).toHaveBeenNthCalledWith(2, adminRow.id, false)
  expect(queryClient.getQueryData<Session>(['session'])?.user.ai_translation_enabled).toBe(false)

  await user.selectOptions(own, 'inherit')
  await waitFor(() => expect(own).toHaveAccessibleDescription('Сейчас включено'))
  expect(patch).toHaveBeenNthCalledWith(3, adminRow.id, null)
  expect(queryClient.getQueryData<Session>(['session'])?.user.ai_translation_enabled).toBe(true)

  await user.click(global)
  await waitFor(() => expect(own).toBeEnabled())
  expect(global).toHaveAttribute('aria-pressed', 'false')
  expect(target).toHaveValue('on')
  expect(own).toHaveAccessibleDescription('Сейчас выключено')
  expect(queryClient.getQueryData<Session>(['session'])?.user.ai_translation_enabled).toBe(false)
})

it('ignores a late self-grant after the admin role is revoked', async () => {
  rememberSession(admin)
  vi.spyOn(api, 'listAdminUsers').mockResolvedValue([adminRow])
  let resolve!: (account: AdminUser) => void
  const patch = vi.spyOn(api, 'setAdminUserAiTranslation').mockReturnValueOnce(
    new Promise((done) => {
      resolve = done
    }),
  )
  mountApp()
  fireEvent.change(await screen.findByRole('combobox', { name: 'ИИ-подсказки: manager' }), {
    target: { value: 'on' },
  })
  expect(patch).toHaveBeenCalledOnce()
  act(() =>
    queryClient.setQueryData<Session>(['session'], {
      ...admin,
      user: { ...admin.user, is_admin: false },
    }),
  )
  await act(async () =>
    resolve({ ...adminRow, ai_translation_enabled: true, ai_translation_override: true }),
  )
  expect(queryClient.getQueryData<Session>(['session'])?.user.ai_translation_enabled).toBe(false)
  await waitFor(() =>
    expect(
      screen.queryByRole('combobox', { name: 'ИИ-подсказки: manager' }),
    ).not.toBeInTheDocument(),
  )
})

it('saves only edited preferences and preserves the target voice settings', async () => {
  const speech = { ...DEFAULT_SPEECH_DTO, en_gb_voice_uri: '🎙'.repeat(151) }
  const get = vi.spyOn(api, 'getAdminUserPreferences').mockResolvedValue({
    revision: 3,
    preferences: { speech },
  })
  const patch = vi.spyOn(api, 'updateAdminUserPreferences').mockResolvedValue({
    revision: 4,
    preferences: { speech: { ...speech, rate: 1.25 } },
  })
  const user = await openMemberPreferences()
  await user.selectOptions(await screen.findByRole('combobox', { name: 'Скорость речи' }), '1.25')
  await user.click(screen.getByRole('button', { name: 'Сохранить настройки' }))
  expect(await screen.findByText('Настройки сохранены.')).toBeVisible()
  expect(get).toHaveBeenCalledWith(member.id, expect.any(AbortSignal))
  expect(patch).toHaveBeenCalledExactlyOnceWith(member.id, {
    revision: 3,
    speech: { ...speech, rate: 1.25 },
  })
})

it('requires a fresh read and a new explicit save after a preference conflict', async () => {
  const get = vi.spyOn(api, 'getAdminUserPreferences')
  get.mockResolvedValueOnce({ revision: 3, preferences: {} })
  get.mockResolvedValueOnce({ revision: 4, preferences: { training_auto_check: true } })
  const patch = vi
    .spyOn(api, 'updateAdminUserPreferences')
    .mockRejectedValue(new ApiError(412, 'preferences_changed'))
  const user = await openMemberPreferences()
  await user.click(
    await screen.findByRole('checkbox', { name: 'Автопереход к следующему заданию' }),
  )
  await user.click(screen.getByRole('button', { name: 'Сохранить настройки' }))
  const reload = await screen.findByRole('button', { name: 'Загрузить текущие настройки' })
  expect(screen.queryByRole('button', { name: 'Сохранить настройки' })).not.toBeInTheDocument()
  await user.click(reload)
  expect(
    await screen.findByRole('checkbox', { name: 'Автопроверка письменного ответа' }),
  ).toBeChecked()
  expect(
    screen.getByRole('checkbox', { name: 'Автопереход к следующему заданию' }),
  ).not.toBeChecked()
  expect(patch).toHaveBeenCalledExactlyOnceWith(member.id, {
    revision: 3,
    training_auto_advance: true,
  })
})

it.each(['member', 'guest'])(
  'does not expose the link or load a direct route for a %s',
  async (role) => {
    const list = vi.spyOn(api, 'listAdminUsers')
    if (role === 'member') rememberSession({ ...admin, user: { ...admin.user, is_admin: false } })
    else vi.spyOn(api, 'me').mockRejectedValue(new ApiError(401, 'not_authenticated'))
    mountApp()

    if (role === 'member') {
      expect(await screen.findByRole('heading', { name: 'Словарь' })).toBeVisible()
      expect(window.location.pathname).toBe('/')
    } else {
      expect(await screen.findByRole('button', { name: 'Войти' })).toBeVisible()
    }
    expect(screen.queryByRole('link', { name: 'Пользователи' })).not.toBeInTheDocument()
    expect(list).not.toHaveBeenCalled()
  },
)

it('opens from navigation, preserves admin rows and changes access only after a confirmed response', async () => {
  window.history.replaceState(null, '', '/')
  rememberSession(admin)
  let resolveList!: (users: AdminUser[]) => void
  const list = vi
    .spyOn(api, 'listAdminUsers')
    .mockReturnValue(new Promise((resolve) => (resolveList = resolve)))
  let resolveChange!: (user: AdminUser) => void
  const patch = vi
    .spyOn(api, 'setAdminUserBlocked')
    .mockReturnValueOnce(new Promise((resolve) => (resolveChange = resolve)))
  patch.mockResolvedValueOnce(member)
  const user = userEvent.setup()
  mountApp()

  const link = screen.getByRole('link', { name: 'Пользователи' })
  link.focus()
  await user.keyboard('{Enter}')
  expect(link).toHaveAttribute('aria-current', 'page')
  expect(window.location.pathname).toBe('/admin/users')
  expect(await screen.findByRole('status')).toHaveTextContent('Загружаем пользователей')
  await act(async () => resolveList([adminRow, member]))
  expect(list).toHaveBeenCalledOnce()

  const [adminCard, memberCard] = await screen.findAllByRole('listitem')
  expect(within(adminCard).getByText(/Администратор/)).toBeVisible()
  expect(within(adminCard).getAllByRole('button')).toEqual([
    within(adminCard).getByRole('button', { name: 'Изменить профиль: manager' }),
    within(adminCard).getByRole('button', { name: 'Настройки: manager' }),
  ])
  expect(within(memberCard).getByText('Участник')).toBeVisible()
  const block = within(memberCard).getByRole('button', { name: 'Заблокировать: member' })
  vi.mocked(window.confirm).mockReturnValueOnce(false)
  block.focus()
  await user.keyboard('{Enter}')
  expect(patch).not.toHaveBeenCalled()

  await user.keyboard('{Enter}')
  await waitFor(() => expect(patch).toHaveBeenCalledExactlyOnceWith(member.id, true))
  await waitFor(() => expect(block).toHaveAttribute('aria-disabled', 'true'))
  expect(block).toHaveFocus()
  expect(within(memberCard).getByText('Вход разрешён')).toBeVisible()
  fireEvent.click(block)
  expect(patch).toHaveBeenCalledOnce()

  await act(async () => resolveChange({ ...member, is_blocked: true }))
  const unblock = await screen.findByRole('button', { name: 'Разблокировать: member' })
  expect(unblock).toHaveFocus()
  expect(within(memberCard).getByText('Вход заблокирован')).toBeVisible()
  await user.keyboard('{Enter}')
  expect(await screen.findByText(/вход снова доступен/)).toBeVisible()
  expect(patch).toHaveBeenLastCalledWith(member.id, false)
})

it('edits the selected profile by keyboard and submits only fields that changed', async () => {
  rememberSession(admin)
  vi.spyOn(api, 'listAdminUsers').mockResolvedValue([adminRow, member])
  let resolveSave!: (user: AdminUser) => void
  const patch = vi
    .spyOn(api, 'updateAdminUserProfile')
    .mockReturnValueOnce(new Promise((resolve) => (resolveSave = resolve)))
    .mockResolvedValueOnce({ ...member, difficulty: 'hard', display_name: null })
  const user = userEvent.setup()
  mountApp()

  const profile = await screen.findByRole('button', { name: 'Изменить профиль: member' })
  profile.focus()
  await user.keyboard('{Enter}')
  expect(profile).toHaveAttribute('aria-expanded', 'true')
  const form = screen.getByRole('form', { name: 'Профиль · member' })
  const name = within(form).getByLabelText('Отображаемое имя')
  expect(name).toHaveValue('Участник')
  expect(name).toHaveFocus()
  await user.keyboard('{Enter}')
  expect(patch).not.toHaveBeenCalled()
  await user.selectOptions(within(form).getByLabelText('Сложность'), 'hard')
  const submit = within(form).getByRole('button', { name: 'Сохранить профиль' })
  await user.click(submit)
  fireEvent.submit(form)
  expect(patch).toHaveBeenCalledExactlyOnceWith(member.id, { difficulty: 'hard' })
  expect(screen.getByText('Сложность: Средне')).toBeVisible()
  expect(screen.queryByText(/профиль сохранён/)).not.toBeInTheDocument()

  await act(async () => resolveSave({ ...member, difficulty: 'hard' }))
  expect(await screen.findByText(/профиль сохранён/)).toBeVisible()
  expect(screen.getByText('Сложность: Сложно')).toBeVisible()
  expect(profile).toHaveFocus()
  await user.keyboard('{Enter}')
  const reopened = screen.getByRole('form', { name: 'Профиль · member' })
  await user.clear(within(reopened).getByLabelText('Отображаемое имя'))
  await user.keyboard('{Enter}')
  expect(patch).toHaveBeenLastCalledWith(member.id, { display_name: null })
  expect(screen.queryByText('Участник')).not.toBeInTheDocument()
})

const operatorPassword = 'operator-password'
const nextPassword = '   new-password '

function fillPassword(form: HTMLElement, confirmation = nextPassword) {
  fireEvent.change(within(form).getByLabelText('Ваш текущий пароль'), {
    target: { value: operatorPassword },
  })
  fireEvent.change(within(form).getByLabelText('Новый пароль пользователя'), {
    target: { value: nextPassword },
  })
  fireEvent.change(within(form).getByLabelText('Повторите новый пароль'), {
    target: { value: confirmation },
  })
}

function expectClearedPassword(form: HTMLElement) {
  for (const input of form.querySelectorAll('input[type="password"]')) {
    expect(input).toHaveValue('')
  }
}

it('validates, clears credentials immediately and reports password success only after confirmation', async () => {
  rememberSession(admin)
  vi.spyOn(api, 'listAdminUsers').mockResolvedValue([
    adminRow,
    { ...adminRow, id: 'other', login: 'other-manager' },
    member,
  ])
  let confirmReset!: () => void
  const reset = vi
    .spyOn(api, 'resetAdminUserPassword')
    .mockReturnValue(new Promise((resolve) => (confirmReset = resolve)))
  mountApp()

  const trigger = await screen.findByRole('button', { name: 'Сменить пароль: member' })
  expect(screen.getAllByRole('button', { name: /^Сменить пароль:/ })).toEqual([trigger])
  fireEvent.click(trigger)
  const form = screen.getByRole('form', { name: 'Смена пароля · member' })
  const current = within(form).getByLabelText('Ваш текущий пароль')
  expect(current).toHaveFocus()
  expect(current).toHaveAttribute('autocomplete', 'current-password')
  expect(within(form).getByLabelText('Новый пароль пользователя')).toHaveAttribute(
    'autocomplete',
    'new-password',
  )

  fillPassword(form, 'mistyped')
  fireEvent.submit(form)
  expect(screen.getByRole('alert')).toHaveTextContent('Пароли не совпадают')
  expect(reset).not.toHaveBeenCalled()
  fillPassword(form)
  fireEvent.submit(form)
  fireEvent.submit(form)
  expect(reset).toHaveBeenCalledExactlyOnceWith(member.id, operatorPassword, nextPassword)
  expectClearedPassword(form)
  expect(screen.queryByText(/пароль изменён/)).not.toBeInTheDocument()
  expect(queryClient.getMutationCache().getAll()).toEqual([])
  for (const persisted of [
    window.location.href,
    JSON.stringify(window.history.state),
    JSON.stringify(localStorage),
    JSON.stringify(sessionStorage),
  ]) {
    expect(persisted).not.toContain(operatorPassword)
    expect(persisted).not.toContain(nextPassword)
  }

  await act(async () => confirmReset())
  expect(await screen.findByRole('status')).toHaveTextContent('пароль изменён')
  expect(form).not.toBeInTheDocument()
  expect(trigger).toHaveFocus()
})

it.each([
  [new ApiError(400, 'invalid_current_password'), 'Неверный текущий пароль'],
  [new ApiError(502, 'bad_gateway'), 'Не удалось подтвердить смену пароля'],
  [new ApiError(200, 'password_reset_unconfirmed'), 'Не удалось подтвердить смену пароля'],
  [new TypeError('Failed to fetch'), 'Не удалось подтвердить смену пароля'],
])('does not report success or retry on password failure %s', async (error, message) => {
  rememberSession(admin)
  vi.spyOn(api, 'listAdminUsers').mockResolvedValue([member])
  const reset = vi.spyOn(api, 'resetAdminUserPassword').mockRejectedValue(error)
  mountApp()

  const trigger = await screen.findByRole('button', { name: 'Сменить пароль: member' })
  fireEvent.click(trigger)
  const form = screen.getByRole('form', { name: 'Смена пароля · member' })
  fillPassword(form)
  fireEvent.submit(form)
  expect(await screen.findByRole('alert')).toHaveTextContent(message)
  expect(screen.queryByText(/пароль изменён/)).not.toBeInTheDocument()
  expectClearedPassword(form)
  expect(reset).toHaveBeenCalledOnce()

  fillPassword(form)
  act(() => window.dispatchEvent(new Event('pagehide')))
  expectClearedPassword(form)
  fillPassword(form)
  fireEvent.click(within(form).getByRole('button', { name: 'Отмена' }))
  fireEvent.click(trigger)
  expectClearedPassword(screen.getByRole('form', { name: 'Смена пароля · member' }))
  expect(reset).toHaveBeenCalledOnce()
})

it('unmounts the password editor offline and never restores the old outcome after reconnect', async () => {
  rememberSession(admin)
  vi.spyOn(api, 'listAdminUsers').mockResolvedValue([member])
  let confirmReset!: () => void
  const reset = vi
    .spyOn(api, 'resetAdminUserPassword')
    .mockReturnValue(new Promise((resolve) => (confirmReset = resolve)))
  mountApp()
  fireEvent.click(await screen.findByRole('button', { name: 'Сменить пароль: member' }))
  const form = screen.getByRole('form', { name: 'Смена пароля · member' })
  fillPassword(form)
  fireEvent.submit(form)

  setOnline(false)
  expect(form).not.toBeInTheDocument()
  expect(screen.queryByRole('link', { name: 'Пользователи' })).not.toBeInTheDocument()
  expect(screen.queryByRole('navigation', { name: 'Администрирование' })).not.toBeInTheDocument()
  setOnline(true)
  const newTrigger = await screen.findByRole('button', { name: 'Сменить пароль: member' })
  fireEvent.click(newTrigger)
  expectClearedPassword(screen.getByRole('form', { name: 'Смена пароля · member' }))
  await act(async () => confirmReset())
  expect(screen.queryByText(/пароль изменён/)).not.toBeInTheDocument()
  expect(reset).toHaveBeenCalledOnce()
})

it('discards the password editor and admin navigation on live role denial', async () => {
  rememberSession(admin)
  vi.spyOn(api, 'listAdminUsers').mockResolvedValue([member])
  vi.spyOn(api, 'resetAdminUserPassword').mockRejectedValue(new ApiError(403, 'admin_required'))
  vi.spyOn(api, 'me').mockResolvedValue({ ...admin, user: { ...admin.user, is_admin: false } })
  mountApp()
  fireEvent.click(await screen.findByRole('button', { name: 'Сменить пароль: member' }))
  const form = screen.getByRole('form', { name: 'Смена пароля · member' })
  fillPassword(form)
  fireEvent.submit(form)
  expect(await screen.findByRole('heading', { name: 'Словарь' })).toBeVisible()
  expect(form).not.toBeInTheDocument()
  expect(screen.queryByRole('link', { name: 'Пользователи' })).not.toBeInTheDocument()
})

it('allows retrying a failed list and requires fresh state after a rejected stale action', async () => {
  rememberSession(admin)
  const list = vi
    .spyOn(api, 'listAdminUsers')
    .mockRejectedValueOnce(new TypeError('Failed to fetch'))
    .mockResolvedValueOnce([member])
    .mockResolvedValueOnce([{ ...member, is_admin: true }])
  const patch = vi
    .spyOn(api, 'setAdminUserBlocked')
    .mockRejectedValue(new ApiError(409, 'admin_user_immutable'))
  mountApp()
  expect(await screen.findByRole('alert')).toHaveTextContent('Не удалось загрузить список.')
  fireEvent.click(screen.getByRole('button', { name: 'Повторить' }))
  const block = await screen.findByRole('button', { name: 'Заблокировать: member' })
  fireEvent.click(block)
  expect(await screen.findByRole('alert')).toHaveTextContent('Аккаунт администратора нельзя')
  fireEvent.click(block)
  expect(patch).toHaveBeenCalledOnce()

  fireEvent.click(screen.getByRole('button', { name: 'Обновить список' }))
  expect(await screen.findByText(/Администратор/)).toBeVisible()
  expect(screen.queryByRole('button', { name: 'Заблокировать: member' })).not.toBeInTheDocument()
  expect(list).toHaveBeenCalledTimes(3)
})

it('hides data on disconnect and refetches only online, without replaying a pending change', async () => {
  online = false
  rememberSession(admin)
  const list = vi.spyOn(api, 'listAdminUsers').mockResolvedValue([member])
  let resolveChange!: (user: AdminUser) => void
  const patch = vi
    .spyOn(api, 'setAdminUserBlocked')
    .mockReturnValue(new Promise((resolve) => (resolveChange = resolve)))
  mountApp()
  expect(screen.getByRole('status')).toHaveTextContent('недоступно без подключения')
  expect(list).not.toHaveBeenCalled()
  setOnline(true)
  fireEvent.click(await screen.findByRole('button', { name: 'Заблокировать: member' }))
  await waitFor(() => expect(patch).toHaveBeenCalledOnce())

  setOnline(false)
  expect(screen.getByRole('status')).toHaveTextContent('недоступно без подключения')
  expect(screen.queryByText('Участник')).not.toBeInTheDocument()
  await act(async () => resolveChange({ ...member, is_blocked: true }))
  expect(list).toHaveBeenCalledOnce()
  setOnline(true)
  expect(await screen.findByRole('button', { name: 'Заблокировать: member' })).toBeVisible()
  expect(list).toHaveBeenCalledTimes(2)
  expect(patch).toHaveBeenCalledOnce()
})

it('aborts reads and isolates an old list when the account changes', async () => {
  rememberSession(admin)
  let finishOldRead!: (users: AdminUser[]) => void
  const list = vi
    .spyOn(api, 'listAdminUsers')
    .mockReturnValueOnce(new Promise((resolve) => (finishOldRead = resolve)))
    .mockResolvedValueOnce([])
  mountApp()
  expect(await screen.findByRole('status')).toHaveTextContent('Загружаем пользователей')
  const oldSignal = list.mock.calls[0]?.[0]
  act(() => rememberSession({ ...admin, user: { ...admin.user, id: 'new', login: 'new-manager' } }))
  expect(await screen.findByText('Нет пользователей.')).toBeVisible()
  expect(oldSignal?.aborted).toBe(true)
  await act(async () => finishOldRead([member]))
  expect(screen.queryByText('Участник')).not.toBeInTheDocument()
  expect(list).toHaveBeenCalledTimes(2)
})

it('drops the list and link on a PATCH role denial without waiting for session refresh', async () => {
  rememberSession(admin)
  vi.spyOn(api, 'listAdminUsers').mockResolvedValue([member])
  vi.spyOn(api, 'setAdminUserBlocked').mockRejectedValue(new ApiError(403, 'admin_required'))
  let resolveSession!: (session: Session) => void
  vi.spyOn(api, 'me').mockReturnValue(new Promise((resolve) => (resolveSession = resolve)))
  mountApp()

  fireEvent.click(await screen.findByRole('button', { name: 'Заблокировать: member' }))
  expect(await screen.findByRole('heading', { name: 'Словарь' })).toBeVisible()
  expect(screen.queryByText('Участник')).not.toBeInTheDocument()
  expect(screen.queryByRole('link', { name: 'Пользователи' })).not.toBeInTheDocument()
  await act(async () => resolveSession({ ...admin, user: { ...admin.user, is_admin: false } }))
})

it('does not restore the admin role from an older offline session check', async () => {
  rememberSession(admin)
  let resolveOlder!: (session: Session) => void
  const memberSession = { ...admin, user: { ...admin.user, is_admin: false } }
  const me = vi
    .spyOn(api, 'me')
    .mockReturnValueOnce(new Promise((resolve) => (resolveOlder = resolve)))
    .mockResolvedValueOnce(memberSession)
  vi.spyOn(api, 'listAdminUsers').mockRejectedValue(new ApiError(403, 'admin_required'))
  const oldCheck = verifyOfflineSession(getSessionRevision(), admin.user.id)
  mountApp()
  expect(await screen.findByRole('heading', { name: 'Словарь' })).toBeVisible()
  expect(me).toHaveBeenCalledTimes(2)

  await act(async () => {
    resolveOlder(admin)
    await expect(oldCheck).resolves.toEqual(memberSession.user)
  })
  expect(screen.queryByRole('link', { name: 'Пользователи' })).not.toBeInTheDocument()
})

it('detects demotion on the active page within the polling interval without offline practice', async () => {
  vi.useFakeTimers()
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
  rememberSession(admin)
  const list = vi
    .spyOn(api, 'listAdminUsers')
    .mockResolvedValueOnce([member])
    .mockRejectedValue(new ApiError(403, 'admin_required'))
  const me = vi
    .spyOn(api, 'me')
    .mockResolvedValue({ ...admin, user: { ...admin.user, is_admin: false } })
  mountApp()
  await act(async () => vi.advanceTimersByTimeAsync(1))
  expect(screen.getByText('Участник')).toBeVisible()
  expect(list).toHaveBeenCalledOnce()

  await act(async () => vi.advanceTimersByTimeAsync(30_000))
  await act(async () => vi.advanceTimersByTimeAsync(1))
  // The account session refresh can detect demotion first and unmount the list
  // before its own poll runs.
  expect(me).toHaveBeenCalledOnce()
  expect(screen.queryByText('Участник')).not.toBeInTheDocument()
  expect(screen.queryByRole('link', { name: 'Пользователи' })).not.toBeInTheDocument()
})

it('revalidates immediately when the admin page becomes visible and drops a revoked role', async () => {
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
  rememberSession(admin)
  const list = vi
    .spyOn(api, 'listAdminUsers')
    .mockResolvedValueOnce([member])
    .mockRejectedValue(new ApiError(403, 'admin_required'))
  const me = vi
    .spyOn(api, 'me')
    .mockResolvedValue({ ...admin, user: { ...admin.user, is_admin: false } })
  mountApp()
  expect(await screen.findByText('Участник')).toBeVisible()

  act(() => {
    visibility.mockReturnValue('hidden')
    document.dispatchEvent(new Event('visibilitychange', { bubbles: true }))
    visibility.mockReturnValue('visible')
    document.dispatchEvent(new Event('visibilitychange', { bubbles: true }))
  })
  expect(await screen.findByRole('heading', { name: 'Словарь' })).toBeVisible()
  expect(screen.queryByRole('link', { name: 'Пользователи' })).not.toBeInTheDocument()
  expect(list).toHaveBeenCalledTimes(2)
  expect(me).toHaveBeenCalledOnce()
})

it.each([
  new TypeError('Failed to fetch'),
  new DOMException('Timed out', 'TimeoutError'),
  new ApiError(502, 'bad_gateway'),
])(
  'reconciles a committed update when PATCH reports %s, without retrying the write',
  async (error) => {
    rememberSession(admin)
    let serverUser = member
    let resolveRefresh!: (users: AdminUser[]) => void
    const list = vi
      .spyOn(api, 'listAdminUsers')
      .mockResolvedValueOnce([member])
      .mockReturnValueOnce(new Promise((resolve) => (resolveRefresh = resolve)))
    const patch = vi
      .spyOn(api, 'setAdminUserBlocked')
      .mockImplementation(async (_id, isBlocked) => {
        serverUser = { ...serverUser, is_blocked: isBlocked }
        throw error
      })
    mountApp()
    fireEvent.click(await screen.findByRole('button', { name: 'Заблокировать: member' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('Не удалось подтвердить изменение')
    expect(screen.queryByText('Вход разрешён')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Заблокировать: member' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Обновить список' }))
    expect(screen.queryByText('Вход разрешён')).not.toBeInTheDocument()
    await act(async () => resolveRefresh([serverUser]))

    expect(await screen.findByRole('button', { name: 'Разблокировать: member' })).toBeVisible()
    expect(screen.getByText('Вход заблокирован')).toBeVisible()
    expect(list).toHaveBeenCalledTimes(2)
    expect(patch).toHaveBeenCalledExactlyOnceWith(member.id, true)
  },
)
