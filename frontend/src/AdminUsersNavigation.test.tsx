import { QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ApiError, api, setCsrfToken, type AdminUser, type Session } from './api'
import { App } from './App'
import { DEFAULT_SPEECH_DTO } from './pages/adminPreferenceDraft'
import { getSessionRevision, queryClient, rememberSession, verifyOfflineSession } from './session'
import { acceptDialog, cancelDialog, dialog } from './testDialogs'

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
  vi.spyOn(api, 'getAdminAiTranslationDefault').mockResolvedValue({ ai_translation_enabled: false })
  vi.spyOn(api, 'getAdminUserPassword').mockResolvedValue('member-current-password')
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

it('edits independent US, UK and RU sources for a member with legacy speech preferences', async () => {
  const speech = {
    ...DEFAULT_SPEECH_DTO,
    en_locale: 'en-AU',
    engine_en: 'browser' as const,
  }
  delete speech.engine_en_us
  delete speech.engine_en_gb
  vi.spyOn(api, 'getAdminUserPreferences').mockResolvedValue({
    revision: 3,
    preferences: { speech },
  })
  const saved = {
    ...speech,
    engine_en_us: 'auto',
    engine_en_gb: 'server',
    engine_ru: 'server',
  } as const
  const patch = vi.spyOn(api, 'updateAdminUserPreferences').mockResolvedValue({
    revision: 4,
    preferences: { speech: saved },
  })
  const user = await openMemberPreferences()
  const us = await screen.findByRole('combobox', { name: 'Источник US' })
  const uk = screen.getByRole('combobox', { name: 'Источник UK' })
  const ru = screen.getByRole('combobox', { name: 'Источник RU' })
  expect(us).toHaveValue('browser')
  expect(uk).toHaveValue('browser')
  expect(ru).toHaveValue('auto')
  await user.selectOptions(us, 'auto')
  expect(uk).toHaveValue('browser')
  expect(ru).toHaveValue('auto')
  await user.selectOptions(uk, 'server')
  await user.selectOptions(ru, 'server')
  expect(us).toHaveValue('auto')
  expect(screen.getByRole('combobox', { name: 'Источник EN' })).toHaveValue('browser')
  expect(screen.getByRole('combobox', { name: 'Английский акцент' })).toHaveValue('en-AU')
  await user.click(screen.getByRole('button', { name: 'Сохранить настройки' }))
  expect(await screen.findByText('Настройки сохранены.')).toBeVisible()
  expect(patch).toHaveBeenCalledExactlyOnceWith(member.id, { revision: 3, speech: saved })
  expect(screen.getByRole('combobox', { name: 'Источник US' })).toHaveValue('auto')
  expect(screen.getByRole('combobox', { name: 'Источник UK' })).toHaveValue('server')
  expect(screen.getByRole('combobox', { name: 'Источник RU' })).toHaveValue('server')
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
  block.focus()
  await user.keyboard('{Enter}')
  expect(dialog()).toHaveTextContent('Заблокировать «member»?')
  expect(dialog()).toHaveTextContent('Все сеансы пользователя будут завершены.')
  await cancelDialog()
  expect(patch).not.toHaveBeenCalled()

  await user.keyboard('{Enter}')
  await acceptDialog('Заблокировать')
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

const currentPasswordValue = 'member-current-password'
const nextPassword = '   new-password '

function fillNewPassword(form: HTMLElement, value = nextPassword, confirmation = value) {
  fireEvent.change(within(form).getByLabelText('Новый пароль пользователя'), {
    target: { value },
  })
  fireEvent.change(within(form).getByLabelText('Повторите новый пароль'), {
    target: { value: confirmation },
  })
}

function expectClearedPasswordInputs(form: HTMLElement) {
  for (const input of form.querySelectorAll('input[type="password"]')) {
    expect(input).toHaveValue('')
  }
}

function expectNoStoredSecret(secret: string) {
  for (const persisted of [
    window.location.href,
    JSON.stringify(window.history.state),
    JSON.stringify(localStorage),
    JSON.stringify(sessionStorage),
    JSON.stringify(
      queryClient
        .getQueryCache()
        .getAll()
        .map((query) => query.state.data),
    ),
  ]) {
    expect(persisted).not.toContain(secret)
  }
}

it.each(['profile', 'preferences', 'password'])(
  'keeps a %s draft in the same account until the switch is confirmed',
  async (editor) => {
    rememberSession(admin)
    vi.spyOn(api, 'listAdminUsers').mockResolvedValue([adminRow, member])
    vi.spyOn(api, 'listAdminTags').mockResolvedValue([])
    vi.spyOn(api, 'getAdminUserPreferences').mockResolvedValue({
      revision: 1,
      preferences: { speech: DEFAULT_SPEECH_DTO },
    })
    const [label, field, value] =
      editor === 'profile'
        ? ['Изменить профиль', 'Отображаемое имя', 'Черновик профиля']
        : editor === 'preferences'
          ? ['Настройки', 'Скорость речи', '1.25']
          : ['Пароль', 'Новый пароль пользователя', nextPassword]
    const user = userEvent.setup()
    mountApp()
    const current = await screen.findByRole('button', { name: `${label}: member` })
    await user.click(current)
    const input = await screen.findByLabelText(field)
    fireEvent.change(input, { target: { value } })
    const next = screen.getByRole('button', { name: 'Изменить профиль: manager' })
    await user.click(next)
    expect(dialog()).toHaveTextContent('Несохранённые изменения будут потеряны.')
    await cancelDialog()
    expect(current).toHaveAttribute('aria-expanded', 'true')
    expect(next).toHaveAttribute('aria-expanded', 'false')
    expect(input).toHaveValue(value)
    if (editor === 'password') expectNoStoredSecret(value)
    await user.click(next)
    await acceptDialog('Продолжить')
    expect(next).toHaveAttribute('aria-expanded', 'true')
    expect(input).not.toBeInTheDocument()
  },
)

it('loads and shows the current password in the password panel without caching it', async () => {
  rememberSession(admin)
  vi.spyOn(api, 'listAdminUsers').mockResolvedValue([adminRow, member])
  let resolvePassword!: (value: string | null) => void
  const get = vi.mocked(api.getAdminUserPassword)
  get.mockReturnValueOnce(new Promise((resolve) => (resolvePassword = resolve)))
  mountApp()

  const trigger = await screen.findByRole('button', { name: 'Пароль: member' })
  expect(get).not.toHaveBeenCalled()
  fireEvent.click(trigger)
  expect(trigger).toHaveAttribute('aria-expanded', 'true')
  const panel = screen.getByRole('region', { name: 'Пароль · member' })
  expect(within(panel).getByRole('heading', { name: 'Пароль · member' })).toBeVisible()
  expect(within(panel).getByText('Загружаем текущий пароль…')).toBeVisible()
  expect(get).toHaveBeenCalledExactlyOnceWith(member.id, expect.any(AbortSignal))
  const form = within(panel).getByRole('form', { name: 'Пароль · member' })
  const next = within(form).getByLabelText('Новый пароль пользователя')
  expect(next).toHaveFocus()
  expect(next).toHaveAttribute('autocomplete', 'new-password')
  expect(next).toHaveAccessibleDescription('От 12 до 128 символов.')
  expect(within(form).getByLabelText('Повторите новый пароль')).toHaveAttribute(
    'autocomplete',
    'new-password',
  )

  await act(async () => resolvePassword(currentPasswordValue))
  const secret = await within(panel).findByText(currentPasswordValue)
  expect(secret).toBeVisible()
  expect(secret.tagName).toBe('CODE')
  expect(within(panel).getByText('Текущий пароль')).toBeVisible()
  expectNoStoredSecret(currentPasswordValue)
})

it('shows the unavailable state when no recoverable current password exists', async () => {
  rememberSession(admin)
  vi.spyOn(api, 'listAdminUsers').mockResolvedValue([member])
  vi.mocked(api.getAdminUserPassword).mockResolvedValueOnce(null)
  mountApp()

  fireEvent.click(await screen.findByRole('button', { name: 'Пароль: member' }))
  const panel = screen.getByRole('region', { name: 'Пароль · member' })
  expect(
    await within(panel).findByText(/Текущий пароль недоступен.*после следующего входа/),
  ).toBeVisible()
  expect(within(panel).getByText(/установки нового пароля/)).toBeVisible()
  expect(within(panel).queryByRole('alert')).not.toBeInTheDocument()
})

it('retries a failed current-password load', async () => {
  rememberSession(admin)
  vi.spyOn(api, 'listAdminUsers').mockResolvedValue([member])
  const get = vi
    .mocked(api.getAdminUserPassword)
    .mockRejectedValueOnce(new TypeError('Failed to fetch'))
    .mockResolvedValueOnce('retried-current-password')
  mountApp()

  fireEvent.click(await screen.findByRole('button', { name: 'Пароль: member' }))
  const panel = screen.getByRole('region', { name: 'Пароль · member' })
  expect(await within(panel).findByRole('alert')).toHaveTextContent('Нет связи с сервером.')
  fireEvent.click(within(panel).getByRole('button', { name: 'Повторить' }))
  expect(await within(panel).findByText('retried-current-password')).toBeVisible()
  expect(get).toHaveBeenCalledTimes(2)
  expect(get).toHaveBeenLastCalledWith(member.id, expect.any(AbortSignal))
})

it('validates, clears credentials immediately and reports password success only after confirmation', async () => {
  rememberSession(admin)
  vi.spyOn(api, 'listAdminUsers').mockResolvedValue([
    adminRow,
    { ...adminRow, id: 'other', login: 'other-manager' },
    member,
  ])
  vi.mocked(api.getAdminUserPassword).mockResolvedValueOnce(currentPasswordValue)
  let confirmReset!: () => void
  const reset = vi
    .spyOn(api, 'resetAdminUserPassword')
    .mockReturnValue(new Promise((resolve) => (confirmReset = resolve)))
  mountApp()

  const trigger = await screen.findByRole('button', { name: 'Пароль: member' })
  expect(screen.getAllByRole('button', { name: /^Пароль:/ })).toEqual([trigger])
  fireEvent.click(trigger)
  const form = await screen.findByRole('form', { name: 'Пароль · member' })
  expect(await screen.findByText(currentPasswordValue)).toBeVisible()
  const next = within(form).getByLabelText('Новый пароль пользователя')
  expect(next).toHaveFocus()
  expect(next).toHaveAttribute('autocomplete', 'new-password')
  expect(within(form).getByLabelText('Повторите новый пароль')).toHaveAttribute(
    'autocomplete',
    'new-password',
  )
  expect(within(form).getByText('От 12 до 128 символов.')).toBeVisible()

  fillNewPassword(form, 'a'.repeat(11))
  fireEvent.submit(form)
  expect(within(form).getByRole('alert')).toHaveTextContent('от 12 до 128 символов')
  fillNewPassword(form, '😀'.repeat(129))
  fireEvent.submit(form)
  expect(within(form).getByRole('alert')).toHaveTextContent('от 12 до 128 символов')
  fillNewPassword(form, nextPassword, 'mistyped')
  fireEvent.submit(form)
  expect(within(form).getByRole('alert')).toHaveTextContent('Пароли не совпадают')
  expect(reset).not.toHaveBeenCalled()

  const emojiPassword = '😀'.repeat(12)
  fillNewPassword(form, emojiPassword)
  fireEvent.submit(form)
  fireEvent.submit(form)
  expect(reset).toHaveBeenCalledExactlyOnceWith(member.id, emojiPassword)
  expectClearedPasswordInputs(form)
  expect(screen.queryByText(currentPasswordValue)).not.toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Показать текущий пароль' })).toBeDisabled()
  expect(screen.queryByText(/пароль изменён/)).not.toBeInTheDocument()
  expect(queryClient.getMutationCache().getAll()).toEqual([])
  expectNoStoredSecret(currentPasswordValue)
  expectNoStoredSecret(emojiPassword)

  await act(async () => confirmReset())
  expect(await screen.findByRole('status')).toHaveTextContent('пароль изменён')
  expect(form).not.toBeInTheDocument()
  expect(trigger).toHaveFocus()
  expect(trigger).toHaveAttribute('aria-expanded', 'false')
})

it.each([
  [new ApiError(422, 'validation_error'), 'Проверьте введённые данные'],
  [new ApiError(502, 'bad_gateway'), 'Не удалось подтвердить смену пароля'],
  [new ApiError(200, 'password_reset_unconfirmed'), 'Не удалось подтвердить смену пароля'],
  [new TypeError('Failed to fetch'), 'Не удалось подтвердить смену пароля'],
])('does not report success or retry on password failure %s', async (error, message) => {
  rememberSession(admin)
  vi.spyOn(api, 'listAdminUsers').mockResolvedValue([member])
  vi.mocked(api.getAdminUserPassword).mockResolvedValue(currentPasswordValue)
  const reset = vi.spyOn(api, 'resetAdminUserPassword').mockRejectedValue(error)
  mountApp()

  const trigger = await screen.findByRole('button', { name: 'Пароль: member' })
  fireEvent.click(trigger)
  const form = await screen.findByRole('form', { name: 'Пароль · member' })
  expect(await screen.findByText(currentPasswordValue)).toBeVisible()
  fillNewPassword(form)
  fireEvent.submit(form)
  expect(await screen.findByRole('alert')).toHaveTextContent(message)
  expect(screen.queryByText(/пароль изменён/)).not.toBeInTheDocument()
  expectClearedPasswordInputs(form)
  expect(reset).toHaveBeenCalledExactlyOnceWith(member.id, nextPassword)
  expect(screen.queryByText(currentPasswordValue)).not.toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Показать текущий пароль' })).toBeEnabled()

  fillNewPassword(form)
  act(() => window.dispatchEvent(new Event('pagehide')))
  await screen.findByText('Текущий пароль скрыт.')
  expectClearedPasswordInputs(form)
  expect(screen.queryByText(currentPasswordValue)).not.toBeInTheDocument()
  fillNewPassword(form)
  fireEvent.click(within(form).getByRole('button', { name: 'Отмена' }))
  fireEvent.click(trigger)
  const reopened = await screen.findByRole('form', { name: 'Пароль · member' })
  await waitFor(() => expect(vi.mocked(api.getAdminUserPassword)).toHaveBeenCalledTimes(2))
  expectClearedPasswordInputs(reopened)
  expect(reset).toHaveBeenCalledOnce()
})

it.each(['pagehide', 'reset'])(
  'ignores a late current-password response after %s and clears inputs',
  async (action) => {
    rememberSession(admin)
    vi.spyOn(api, 'listAdminUsers').mockResolvedValue([member])
    let resolvePassword!: (value: string | null) => void
    const get = vi
      .mocked(api.getAdminUserPassword)
      .mockReturnValueOnce(new Promise((resolve) => (resolvePassword = resolve)))
    mountApp()

    fireEvent.click(await screen.findByRole('button', { name: 'Пароль: member' }))
    const panel = screen.getByRole('region', { name: 'Пароль · member' })
    const form = within(panel).getByRole('form', { name: 'Пароль · member' })
    fillNewPassword(form)
    const signal = get.mock.calls[0]?.[1]
    expect(signal?.aborted).toBe(false)

    if (action === 'reset') {
      vi.spyOn(api, 'resetAdminUserPassword').mockRejectedValue(new TypeError('Failed to fetch'))
      fireEvent.submit(form)
      await screen.findByRole('alert')
    } else {
      act(() => window.dispatchEvent(new Event('pagehide')))
    }
    expect(signal?.aborted).toBe(true)
    expectClearedPasswordInputs(form)
    expect(await within(panel).findByText('Текущий пароль скрыт.')).toBeVisible()
    await act(async () => resolvePassword('late-secret'))
    expect(within(panel).queryByText('late-secret')).not.toBeInTheDocument()
    expect(within(panel).getByText('Текущий пароль скрыт.')).toBeVisible()

    get.mockResolvedValueOnce('fresh-secret')
    fireEvent.click(within(panel).getByRole('button', { name: 'Показать текущий пароль' }))
    expect(await within(panel).findByText('fresh-secret')).toBeVisible()
    expect(get).toHaveBeenCalledTimes(2)
  },
)

it.each(['offline', 'role loss', 'account loss'])(
  'clears the loaded password secret and inputs on %s',
  async (boundary) => {
    rememberSession(admin)
    vi.spyOn(api, 'listAdminUsers').mockResolvedValue([member])
    vi.mocked(api.getAdminUserPassword).mockResolvedValue(currentPasswordValue)
    mountApp()

    fireEvent.click(await screen.findByRole('button', { name: 'Пароль: member' }))
    const form = await screen.findByRole('form', { name: 'Пароль · member' })
    expect(await screen.findByText(currentPasswordValue)).toBeVisible()
    fillNewPassword(form)

    if (boundary === 'offline') {
      setOnline(false)
      expect(screen.queryByText(currentPasswordValue)).not.toBeInTheDocument()
      expect(screen.queryByRole('form', { name: 'Пароль · member' })).not.toBeInTheDocument()
      expect(screen.queryByRole('link', { name: 'Пользователи' })).not.toBeInTheDocument()
      setOnline(true)
      fireEvent.click(await screen.findByRole('button', { name: 'Пароль: member' }))
      const reopened = await screen.findByRole('form', { name: 'Пароль · member' })
      expectClearedPasswordInputs(reopened)
    } else if (boundary === 'role loss') {
      act(() =>
        queryClient.setQueryData<Session>(['session'], {
          ...admin,
          user: { ...admin.user, is_admin: false },
        }),
      )
      expect(await screen.findByRole('heading', { name: 'Словарь' })).toBeVisible()
      expect(screen.queryByText(currentPasswordValue)).not.toBeInTheDocument()
      expect(screen.queryByRole('form', { name: 'Пароль · member' })).not.toBeInTheDocument()
    } else {
      act(() =>
        rememberSession({
          ...admin,
          user: { ...admin.user, id: 'other-manager', login: 'other-manager' },
        }),
      )
      await waitFor(() =>
        expect(screen.queryByRole('form', { name: 'Пароль · member' })).not.toBeInTheDocument(),
      )
      expect(screen.queryByText(currentPasswordValue)).not.toBeInTheDocument()
    }
  },
)

it('unmounts the password editor offline and never restores the old outcome after reconnect', async () => {
  rememberSession(admin)
  vi.spyOn(api, 'listAdminUsers').mockResolvedValue([member])
  vi.mocked(api.getAdminUserPassword).mockResolvedValue(currentPasswordValue)
  let confirmReset!: () => void
  const reset = vi
    .spyOn(api, 'resetAdminUserPassword')
    .mockReturnValue(new Promise((resolve) => (confirmReset = resolve)))
  mountApp()
  fireEvent.click(await screen.findByRole('button', { name: 'Пароль: member' }))
  const form = await screen.findByRole('form', { name: 'Пароль · member' })
  expect(await screen.findByText(currentPasswordValue)).toBeVisible()
  fillNewPassword(form)
  fireEvent.submit(form)

  setOnline(false)
  expect(form).not.toBeInTheDocument()
  expect(screen.queryByText(currentPasswordValue)).not.toBeInTheDocument()
  expect(screen.queryByRole('link', { name: 'Пользователи' })).not.toBeInTheDocument()
  expect(screen.queryByRole('navigation', { name: 'Администрирование' })).not.toBeInTheDocument()
  setOnline(true)
  const newTrigger = await screen.findByRole('button', { name: 'Пароль: member' })
  fireEvent.click(newTrigger)
  const reopened = await screen.findByRole('form', { name: 'Пароль · member' })
  expectClearedPasswordInputs(reopened)
  await act(async () => confirmReset())
  expect(screen.queryByText(/пароль изменён/)).not.toBeInTheDocument()
  expect(reset).toHaveBeenCalledOnce()
})

it('discards the password editor and admin navigation on live role denial', async () => {
  rememberSession(admin)
  vi.spyOn(api, 'listAdminUsers').mockResolvedValue([member])
  vi.mocked(api.getAdminUserPassword).mockResolvedValue(currentPasswordValue)
  vi.spyOn(api, 'resetAdminUserPassword').mockRejectedValue(new ApiError(403, 'admin_required'))
  vi.spyOn(api, 'me').mockResolvedValue({ ...admin, user: { ...admin.user, is_admin: false } })
  mountApp()
  fireEvent.click(await screen.findByRole('button', { name: 'Пароль: member' }))
  const form = await screen.findByRole('form', { name: 'Пароль · member' })
  expect(await screen.findByText(currentPasswordValue)).toBeVisible()
  fillNewPassword(form)
  fireEvent.submit(form)
  expect(await screen.findByRole('heading', { name: 'Словарь' })).toBeVisible()
  expect(form).not.toBeInTheDocument()
  expect(screen.queryByText(currentPasswordValue)).not.toBeInTheDocument()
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
  await acceptDialog('Заблокировать')
  expect(await screen.findByRole('alert')).toHaveTextContent('Аккаунт администратора нельзя')
  fireEvent.click(block)
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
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
  await acceptDialog('Заблокировать')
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
  await acceptDialog('Заблокировать')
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
    await acceptDialog('Заблокировать')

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

it('filters users by login or display name and status while keeping the active editor visible', async () => {
  rememberSession(admin)
  const blocked: AdminUser = {
    ...member,
    id: 'blocked',
    login: 'blocked-user',
    display_name: 'Заблокированный',
    is_blocked: true,
  }
  vi.spyOn(api, 'listAdminUsers').mockResolvedValue([adminRow, member, blocked])
  const user = userEvent.setup()
  mountApp()
  expect(await screen.findAllByRole('listitem')).toHaveLength(3)
  const search = screen.getByRole('searchbox', { name: 'Поиск пользователей' })
  const scope = screen.getByRole('combobox', { name: 'Показывать' })
  const count = screen.getByText(/Показано:/)
  expect(count).toHaveTextContent('Показано: 3 из 3')

  await user.type(search, 'участ')
  expect(screen.getAllByRole('listitem')).toHaveLength(1)
  expect(screen.getByText('Участник')).toBeVisible()
  expect(count).toHaveTextContent('Показано: 1 из 3')

  await user.clear(search)
  await user.selectOptions(scope, 'blocked')
  expect(screen.getAllByRole('listitem')).toHaveLength(1)
  expect(screen.getByRole('heading', { name: 'blocked-user' })).toBeVisible()
  await user.selectOptions(scope, 'admins')
  expect(screen.getAllByRole('listitem')).toHaveLength(1)
  expect(screen.getByRole('heading', { name: 'manager' })).toBeVisible()

  await user.type(search, 'нет такого')
  expect(screen.queryByRole('listitem')).not.toBeInTheDocument()
  expect(screen.getByText('Никого не найдено.')).toBeVisible()
  expect(count).toHaveTextContent('Показано: 0 из 3')

  await user.click(screen.getByRole('button', { name: 'Сбросить' }))
  expect(screen.getAllByRole('listitem')).toHaveLength(3)
  expect(search).toHaveValue('')
  expect(scope).toHaveValue('all')
  expect(count).toHaveTextContent('Показано: 3 из 3')

  await user.click(screen.getByRole('button', { name: 'Изменить профиль: member' }))
  const name = await screen.findByLabelText('Отображаемое имя')
  fireEvent.change(name, { target: { value: 'Черновик' } })
  await user.type(search, 'manager')
  expect(screen.getAllByRole('listitem')).toHaveLength(2)
  expect(screen.getByRole('form', { name: 'Профиль · member' })).toBeVisible()
  expect(name).toHaveValue('Черновик')
})

it('opens the words, tags and training tabs for the selected user from account links', async () => {
  rememberSession(admin)
  vi.spyOn(api, 'listAdminUsers').mockResolvedValue([adminRow, member])
  const search = vi
    .spyOn(api, 'searchAdminWords')
    .mockResolvedValue({ items: [], next_offset: null })
  const user = userEvent.setup()
  mountApp()
  const words = await screen.findByRole('link', { name: 'Слова: member' })
  const card = words.closest('li')
  expect(card).not.toBeNull()
  expect(within(card!).getByRole('link', { name: 'Теги: member' })).toHaveAttribute(
    'href',
    '/admin/tags?account=member',
  )
  expect(within(card!).getByRole('link', { name: 'Тренировки: member' })).toHaveAttribute(
    'href',
    '/admin/training?account=member',
  )
  expect(words).toHaveAttribute('href', '/admin/words?account=member')

  await user.click(words)
  expect(await screen.findByRole('heading', { name: 'Слова аккаунтов' })).toBeVisible()
  expect(window.location.pathname).toBe('/admin/words')
  expect(window.location.search).toBe('?account=member')
  const selector = await screen.findByRole('combobox', { name: 'Аккаунт' })
  expect(selector).toHaveValue('member')
  await waitFor(() =>
    expect(search).toHaveBeenCalledWith('member', { q: '', offset: 0 }, expect.any(AbortSignal)),
  )
  expect(await screen.findByText('Нет подходящих слов.')).toBeVisible()

  await user.selectOptions(selector, 'manager')
  expect(selector).toHaveValue('manager')
  expect(window.location.search).toBe('')
  await waitFor(() =>
    expect(search).toHaveBeenLastCalledWith(
      'manager',
      { q: '', offset: 0 },
      expect.any(AbortSignal),
    ),
  )
})
