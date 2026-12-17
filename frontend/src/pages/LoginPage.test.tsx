import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'
import { setCsrfToken, type Session } from '../api'
import { queryClient } from '../session'
import { LoginPage } from './LoginPage'

const credentials = {
  login: 'New_User',
  display_name: 'Новый пользователь',
  password: ` ${'🌿'.repeat(126)} `,
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status })
}

function mockFetch() {
  const fetchMock = vi.fn<(url: string, init: RequestInit) => Promise<Response>>()
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

function field(name: string) {
  return screen.getByLabelText<HTMLInputElement>(name)
}

async function openRegistration(password = credentials.password) {
  const user = userEvent.setup()
  render(<LoginPage />)
  await user.tab()
  await user.tab()
  await user.tab()
  await user.tab()
  expect(screen.getByRole('button', { name: 'Регистрация' })).toHaveFocus()
  await user.keyboard('{Enter}')
  expect(screen.getByRole('heading', { name: 'Регистрация' })).toHaveFocus()
  expect(field('Логин')).toHaveAttribute('autocomplete', 'username')
  expect(field('Отображаемое имя')).toHaveAttribute('autocomplete', 'nickname')
  expect(field('Пароль')).toHaveAttribute('autocomplete', 'new-password')
  fireEvent.change(field('Логин'), { target: { value: credentials.login } })
  fireEvent.change(field('Отображаемое имя'), { target: { value: credentials.display_name } })
  fireEvent.change(field('Пароль'), { target: { value: password } })
  return user
}

function createAccount() {
  return screen.getByRole('button', { name: 'Зарегистрироваться' })
}

afterEach(() => {
  cleanup()
  queryClient.clear()
  setCsrfToken('')
  localStorage.clear()
  sessionStorage.clear()
  vi.unstubAllGlobals()
})

it('shows registration requirements before submission without changing field names', async () => {
  const user = userEvent.setup()
  render(<LoginPage />)
  expect(field('Логин')).not.toHaveAccessibleDescription()
  expect(field('Пароль')).not.toHaveAccessibleDescription()
  await user.click(screen.getByRole('button', { name: 'Регистрация' }))
  const loginHint = 'От 3 до 32 символов: латинские буквы, цифры и знак _.'
  const passwordHint = 'От 12 до 128 символов. Пробелы разрешены.'
  expect(screen.getByText(loginHint)).toBeVisible()
  expect(screen.getByText(passwordHint)).toBeVisible()
  expect(field('Логин')).toHaveAccessibleName('Логин')
  expect(field('Логин')).toHaveAccessibleDescription(loginHint)
  expect(field('Пароль')).toHaveAccessibleName('Пароль')
  expect(field('Пароль')).toHaveAccessibleDescription(passwordHint)
  expect(screen.queryByRole('alert')).not.toBeInTheDocument()
})

it('registers a Unicode password unchanged, then returns to an explicit sign-in', async () => {
  const session: Session = {
    user: {
      id: 'new-user',
      login: 'new_user',
      is_admin: false,
      difficulty: 'medium',
      ai_translation_enabled: false,
    },
    csrf_token: 'session-csrf',
  }
  const fetchMock = mockFetch()
    .mockResolvedValueOnce(json({ csrf_token: 'preauth' }))
    .mockResolvedValueOnce(new Response(null, { status: 201 }))
    .mockResolvedValueOnce(json(session))
  const user = await openRegistration()
  await user.click(createAccount())

  const success = await screen.findByText('Аккаунт создан. Теперь войдите.')
  expect(success).toHaveAttribute('role', 'status')
  expect(success).toHaveFocus()
  expect(field('Логин')).toHaveValue(credentials.login)
  expect(field('Пароль')).toHaveValue('')
  expect(field('Пароль')).toHaveAttribute('autocomplete', 'current-password')
  expect(fetchMock).toHaveBeenCalledTimes(2)
  expect(queryClient.getQueryData(['session'])).toBeUndefined()
  expect(fetchMock).toHaveBeenNthCalledWith(
    1,
    '/api/auth/csrf',
    expect.objectContaining({ method: 'GET', credentials: 'same-origin' }),
  )
  expect(fetchMock).toHaveBeenNthCalledWith(
    2,
    '/api/auth/register',
    expect.objectContaining({
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': 'preauth' },
      credentials: 'same-origin',
      body: JSON.stringify(credentials),
    }),
  )

  await user.tab()
  expect(field('Логин')).toHaveFocus()
  await user.tab()
  expect(field('Пароль')).toHaveFocus()
  fireEvent.change(field('Пароль'), { target: { value: credentials.password } })
  await user.keyboard('{Enter}')
  expect(fetchMock).toHaveBeenLastCalledWith(
    '/api/auth/login',
    expect.objectContaining({
      body: JSON.stringify({ login: credentials.login, password: credentials.password }),
    }),
  )
  await waitFor(() => expect(queryClient.getQueryData(['session'])).toEqual(session))
})

it.each([
  [403, 'csrf_failed', 'Не удалось подтвердить запрос'],
  [409, 'login_taken', 'Этот логин уже занят'],
  [429, 'too_many_attempts', 'Слишком много попыток регистрации'],
  [422, [{ loc: ['body', 'display_name'] }], 'Проверьте данные для регистрации'],
  [200, '', 'Не удалось подтвердить регистрацию'],
])(
  'keeps form data and obtains a fresh challenge when retrying after %i',
  async (status, detail, message) => {
    const fetchMock = mockFetch()
      .mockResolvedValueOnce(json({ csrf_token: 'old' }))
      .mockResolvedValueOnce(json({ detail }, status))
      .mockResolvedValueOnce(json({ csrf_token: 'fresh' }))
      .mockResolvedValueOnce(new Response(null, { status: 201 }))
    const user = await openRegistration()
    await user.click(createAccount())

    expect(await screen.findByRole('alert')).toHaveTextContent(message)
    expect(field('Отображаемое имя')).toHaveValue(credentials.display_name)
    expect(field('Пароль')).toHaveValue(credentials.password)
    if (status === 409) {
      expect(field('Логин')).toHaveFocus()
      expect(field('Логин')).toHaveAccessibleDescription(
        'Этот логин уже занят. От 3 до 32 символов: латинские буквы, цифры и знак _.',
      )
      await user.clear(field('Логин'))
      await user.type(field('Логин'), 'Other_User')
    }
    await user.click(createAccount())
    expect(await screen.findByRole('status')).toHaveTextContent('Аккаунт создан')
    expect(fetchMock).toHaveBeenCalledTimes(4)
    expect(fetchMock).toHaveBeenNthCalledWith(3, '/api/auth/csrf', expect.anything())
    expect(fetchMock).toHaveBeenLastCalledWith(
      '/api/auth/register',
      expect.objectContaining({ headers: expect.objectContaining({ 'X-CSRF-Token': 'fresh' }) }),
    )
  },
)

it('blocks repeat submission and view switching while pending, then allows returning', async () => {
  let resolve!: (response: Response) => void
  const fetchMock = mockFetch().mockReturnValueOnce(new Promise((done) => (resolve = done)))
  const user = await openRegistration()
  const submit = createAccount()
  const back = screen.getByRole('button', { name: 'Назад ко входу' })
  const form = submit.closest('form')!
  act(() => {
    fireEvent.submit(form)
    fireEvent.submit(form)
    fireEvent.click(back)
  })

  expect(fetchMock).toHaveBeenCalledOnce()
  expect(screen.getByRole('status')).toHaveTextContent('Создаём аккаунт')
  expect(submit).toBeDisabled()
  expect(back).toBeDisabled()
  await user.click(back)
  expect(screen.getByRole('heading', { name: 'Регистрация' })).toBeVisible()

  await act(async () => resolve(json({ detail: 'too_many_attempts' }, 429)))
  await user.click(back)
  const register = screen.getByRole('button', { name: 'Регистрация' })
  expect(register).toHaveFocus()
  expect(field('Пароль')).toHaveValue('')
  await user.click(register)
  expect(field('Пароль')).toHaveValue('')
  expect(screen.queryByRole('alert')).not.toBeInTheDocument()
})

it('validates ASCII login and counts short Unicode passwords by code point before any requests', async () => {
  const fetchMock = mockFetch()
  const user = await openRegistration('😀'.repeat(11))
  fireEvent.change(field('Логин'), { target: { value: 'Сyrillic' } })
  await user.click(createAccount())
  expect(field('Логин')).toHaveFocus()
  expect(field('Логин')).toHaveAccessibleDescription(/от 3 до 32/)
  fireEvent.change(field('Логин'), { target: { value: credentials.login } })
  await user.click(createAccount())
  expect(field('Пароль')).toHaveFocus()
  expect(field('Пароль')).toHaveAccessibleDescription(/от 12 до 128/)
  expect(fetchMock).not.toHaveBeenCalled()
})
