import { useEffect, useRef, useState, type FormEvent } from 'react'
import { ApiError, api, errorMessage, type RegistrationInput } from '../api'
import ui from '../components/ui.module.css'
import { loginSession, requiresExplicitLogin } from '../session'
import css from './pages.module.css'

type View = 'login' | 'register' | 'back' | 'registered'
type FormError = { message: string; field?: keyof RegistrationInput }

function validateRegistration({
  login,
  display_name,
  password,
}: RegistrationInput): FormError | null {
  if (!/^[a-zA-Z0-9_]{3,32}$/.test(login))
    return { field: 'login', message: 'Логин: от 3 до 32 латинских букв, цифр или знаков _.' }
  const nameLength = [...display_name.trim()].length
  if (nameLength < 1 || nameLength > 80)
    return { field: 'display_name', message: 'Имя: от 1 до 80 символов.' }
  const passwordLength = [...password].length
  if (passwordLength < 12 || passwordLength > 128)
    return { field: 'password', message: 'Пароль: от 12 до 128 символов, включая пробелы.' }
  return null
}

function registrationError(error: unknown): FormError {
  if (error instanceof ApiError) {
    if (error.status === 409 && error.message === 'login_taken')
      return { field: 'login', message: 'Этот логин уже занят.' }
    if (error.status === 403 && error.message === 'csrf_failed')
      return { message: 'Не удалось подтвердить запрос. Попробуйте ещё раз.' }
    if (error.status === 429)
      return { message: 'Слишком много попыток регистрации. Попробуйте позже.' }
    if (error.status === 422) return { message: 'Проверьте данные для регистрации.' }
    if (error.message === 'registration_unconfirmed')
      return { message: 'Не удалось подтвердить регистрацию.' }
  }
  return { message: errorMessage(error) }
}

const authFields = [
  {
    name: 'login',
    label: 'Логин',
    autoComplete: 'username',
    hint: 'От 3 до 32 символов: латинские буквы, цифры и знак _.',
  },
  { name: 'display_name', label: 'Отображаемое имя', autoComplete: 'nickname', hint: null },
  {
    name: 'password',
    label: 'Пароль',
    autoComplete: 'new-password',
    hint: 'От 12 до 128 символов. Пробелы разрешены.',
  },
] as const

export function LoginPage() {
  const [view, setView] = useState<View>('login')
  const [login, setLogin] = useState('')
  const [error, setError] = useState<FormError | null>(null)
  const [pending, setPending] = useState(false)
  const locked = useRef(false)
  const form = useRef<HTMLFormElement>(null)
  const heading = useRef<HTMLHeadingElement>(null)
  const registrationButton = useRef<HTMLButtonElement>(null)
  const successMessage = useRef<HTMLParagraphElement>(null)
  const errorMessageBox = useRef<HTMLParagraphElement>(null)
  const registering = view === 'register'

  useEffect(() => {
    if (view === 'register') heading.current?.focus()
    if (view === 'back') registrationButton.current?.focus()
    if (view === 'registered') successMessage.current?.focus()
  }, [view])

  useEffect(() => {
    if (!error || pending) return
    const input = error.field && form.current?.elements.namedItem(error.field)
    if (input instanceof HTMLInputElement) input.focus()
    else errorMessageBox.current?.focus()
  }, [error, pending])

  function switchView() {
    if (locked.current || pending) return
    if (!registering && form.current) {
      const fields = new FormData(form.current)
      setLogin(String(fields.get('login') ?? ''))
    }
    setError(null)
    setView(registering ? 'back' : 'register')
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (locked.current || pending) return
    setError(null)
    const fields = new FormData(event.currentTarget)
    const submittedLogin = String(fields.get('login') ?? '').trim()
    const password = String(fields.get('password') ?? '')
    const registration = {
      login: submittedLogin,
      display_name: String(fields.get('display_name') ?? ''),
      password,
    }
    if (registering) {
      const validation = validateRegistration(registration)
      if (validation) {
        setError(validation)
        return
      }
    }

    locked.current = true
    setPending(true)
    try {
      if (registering) {
        await api.register(registration)
        setLogin(submittedLogin)
        setView('registered')
      } else {
        if (view === 'registered') setView('login')
        const result = await loginSession(submittedLogin, password)
        if (result.kind === 'error') setError({ message: errorMessage(result.error) })
      }
    } catch (failure) {
      setError(registering ? registrationError(failure) : { message: errorMessage(failure) })
    } finally {
      locked.current = false
      setPending(false)
    }
  }

  return (
    <main className={css.center}>
      <form
        key={registering ? 'register' : 'login'}
        ref={form}
        className={`${ui.card} ${css.loginForm}`}
        method="post"
        onSubmit={submit}
        noValidate={registering}
      >
        {registering ? (
          <h1 className={css.logo} tabIndex={-1} ref={heading}>
            Регистрация
          </h1>
        ) : (
          <>
            <h1 className={css.logo}>Lexicona</h1>
            {view !== 'registered' && requiresExplicitLogin() && (
              <p className={ui.muted}>Сессия завершена. Для продолжения войдите снова.</p>
            )}
          </>
        )}
        <p
          role="status"
          tabIndex={view === 'registered' ? -1 : undefined}
          ref={successMessage}
          className={pending || view === 'registered' ? undefined : css.visuallyHidden}
        >
          {pending
            ? registering
              ? 'Создаём аккаунт…'
              : 'Входим…'
            : view === 'registered'
              ? 'Аккаунт создан. Теперь войдите.'
              : ''}
        </p>
        {authFields
          .filter(({ name }) => registering || name !== 'display_name')
          .map(({ name, label, autoComplete, hint }) => {
            const id = `auth-${name}`
            const hintId = registering && hint ? `${id}-hint` : undefined
            const invalid = error?.field === name
            const description = [invalid ? 'auth-error' : undefined, hintId]
              .filter(Boolean)
              .join(' ')
            return (
              <div key={name} className={ui.field}>
                <label htmlFor={id} className={ui.label}>
                  {label}
                </label>
                <input
                  className={ui.input}
                  id={id}
                  name={name}
                  type={name === 'password' ? 'password' : 'text'}
                  autoComplete={
                    name === 'password' && !registering ? 'current-password' : autoComplete
                  }
                  autoCapitalize={name === 'login' ? 'none' : undefined}
                  autoCorrect={name === 'login' ? 'off' : undefined}
                  spellCheck={name === 'login' ? false : undefined}
                  defaultValue={name === 'login' ? login : undefined}
                  aria-invalid={invalid || undefined}
                  aria-describedby={description || undefined}
                  readOnly={pending}
                  required
                />
                {hintId && (
                  <small id={hintId} className={ui.muted}>
                    {hint}
                  </small>
                )}
              </div>
            )
          })}
        {error && (
          <p className={ui.error} id="auth-error" role="alert" tabIndex={-1} ref={errorMessageBox}>
            {error.message}
          </p>
        )}
        <button type="submit" className={ui.primary} disabled={pending}>
          {registering ? 'Зарегистрироваться' : 'Войти'}
        </button>
        <button
          type="button"
          className={ui.button}
          disabled={pending}
          ref={registering ? undefined : registrationButton}
          onClick={switchView}
        >
          {registering ? 'Назад ко входу' : 'Регистрация'}
        </button>
      </form>
    </main>
  )
}
