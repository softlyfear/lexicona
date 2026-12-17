import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from 'react'
import {
  ApiError,
  api,
  errorMessage,
  type AdminProfileUpdate,
  type AdminUser,
  type Difficulty,
} from '../api'
import ui from '../components/ui.module.css'
import { difficultyLabels } from '../difficultyLabels'
import { AdminDraftGuard } from './AdminAccountSelection'
import { useAdminScope } from './adminAccess'
import admin from './AdminUsersPage.module.css'

type EditorProps = {
  account: AdminUser
  busy: boolean
  pending: boolean
  close: () => void
}

function EditorForm({
  title,
  submitLabel,
  disabled,
  busy,
  pending,
  close,
  onSubmit,
  children,
}: Omit<EditorProps, 'account'> & {
  title: string
  submitLabel: string
  disabled?: boolean
  onSubmit: (event: FormEvent<HTMLFormElement>) => void
  children: ReactNode
}) {
  const heading = useId()
  const form = useRef<HTMLFormElement>(null)
  useLayoutEffect(() => {
    const node = form.current
    node?.querySelector('input')?.focus()
  }, [])

  return (
    <form
      ref={form}
      method="post"
      aria-labelledby={heading}
      className={admin.editor}
      onSubmit={onSubmit}
      noValidate
    >
      <h3 id={heading}>{title}</h3>
      <fieldset disabled={pending}>{children}</fieldset>
      <div className={admin.editorActions}>
        <button type="submit" className={ui.primary} aria-disabled={busy || Boolean(disabled)}>
          {submitLabel}
        </button>
        <button type="button" className={ui.button} disabled={pending} onClick={close}>
          Отмена
        </button>
      </div>
    </form>
  )
}

export function ProfileEditor({
  account,
  save,
  ...form
}: EditorProps & { save: (body: AdminProfileUpdate) => boolean }) {
  const [initial] = useState(account)
  const [name, setName] = useState(initial.display_name ?? '')
  const [difficulty, setDifficulty] = useState(initial.difficulty)
  const [error, setError] = useState('')
  const normalizedName = name.trim() || null
  const body: AdminProfileUpdate = {
    ...(normalizedName !== (initial.display_name?.trim() || null) && {
      display_name: normalizedName,
    }),
    ...(difficulty !== initial.difficulty && { difficulty }),
  }
  const changed = Object.keys(body).length > 0

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (form.busy || !changed) return
    setError('')
    if (typeof body.display_name === 'string' && [...body.display_name].length > 80) {
      setError('Отображаемое имя должно содержать не более 80 символов.')
      return
    }
    save(body)
  }

  return (
    <EditorForm
      {...form}
      title={`Профиль · ${account.login}`}
      submitLabel="Сохранить профиль"
      disabled={!changed}
      onSubmit={submit}
    >
      <AdminDraftGuard dirty={changed} />
      <label className={ui.field}>
        <span className={ui.label}>Отображаемое имя</span>
        <input
          className={ui.input}
          value={name}
          autoComplete="off"
          onChange={(event) => setName(event.target.value)}
        />
      </label>
      <label className={ui.field}>
        <span className={ui.label}>Сложность</span>
        <select
          className={ui.input}
          value={difficulty}
          onChange={(event) => setDifficulty(event.target.value as Difficulty)}
        >
          {Object.entries(difficultyLabels).map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
      </label>
      {error && (
        <p className={`${ui.error} ${admin.errorNotice}`} role="alert">
          {error}
        </p>
      )}
    </EditorForm>
  )
}

type CurrentPasswordState =
  | { status: 'loading' }
  | { status: 'loaded'; password: string | null }
  | { status: 'error'; error: unknown }
  | { status: 'cleared' }

function currentPasswordError(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 404) return 'Аккаунт больше недоступен.'
    if (error.status === 403) return 'Нет доступа к управлению пользователями.'
    if (error.status === 409) return 'Пароль администратора недоступен здесь.'
  }
  return errorMessage(error)
}

export function PasswordPanel({
  account,
  busy,
  pending,
  close,
  save,
}: EditorProps & { save: (next: string) => boolean }) {
  const scope = useAdminScope('admin-users')
  const scopeRef = useRef(scope)
  const heading = useId()
  const lengthHint = useId()
  const next = useRef<HTMLInputElement>(null)
  const confirmation = useRef<HTMLInputElement>(null)
  const secret = useRef<HTMLElement>(null)
  const activeRequest = useRef<AbortController | null>(null)
  const submitting = useRef(false)
  const [load, setLoad] = useState<CurrentPasswordState>({ status: 'loading' })
  const [attempt, setAttempt] = useState(0)
  const [error, setError] = useState('')
  const [dirty, setDirty] = useState(false)

  useLayoutEffect(() => {
    scopeRef.current = scope
  })

  useLayoutEffect(() => {
    next.current?.focus()
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    activeRequest.current = controller
    let active = true
    void scopeRef.current
      .run(() => api.getAdminUserPassword(account.id, controller.signal), controller.signal)
      .then((password) => {
        if (!active || controller.signal.aborted || !scopeRef.current.current()) return
        setLoad({ status: 'loaded', password })
      })
      .catch((loadError: unknown) => {
        if (!active || controller.signal.aborted || !scopeRef.current.current()) return
        if (loadError instanceof DOMException && loadError.name === 'AbortError') return
        setLoad({ status: 'error', error: loadError })
      })
    return () => {
      active = false
      controller.abort()
      if (activeRequest.current === controller) activeRequest.current = null
    }
  }, [account.id, attempt])

  useEffect(() => {
    if (!pending) submitting.current = false
  }, [pending])

  useEffect(() => {
    const clearSensitive = () => {
      activeRequest.current?.abort()
      activeRequest.current = null
      submitting.current = false
      if (next.current) next.current.value = ''
      if (confirmation.current) confirmation.current.value = ''
      if (secret.current) secret.current.textContent = ''
      setError('')
      setDirty(false)
      setLoad({ status: 'cleared' })
    }
    window.addEventListener('pagehide', clearSensitive)
    window.addEventListener('offline', clearSensitive)
    return () => {
      window.removeEventListener('pagehide', clearSensitive)
      window.removeEventListener('offline', clearSensitive)
    }
  }, [])

  function retry() {
    if (pending || !scopeRef.current.current()) return
    setLoad({ status: 'loading' })
    setAttempt((value) => value + 1)
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy || submitting.current) return
    const newPassword = next.current?.value ?? ''
    const length = [...newPassword].length
    if (length < 12 || length > 128)
      setError('Новый пароль должен содержать от 12 до 128 символов.')
    else if (newPassword !== confirmation.current?.value) setError('Пароли не совпадают.')
    else {
      setError('')
      if (save(newPassword)) {
        submitting.current = true
        // Even a lost response may mean the server replaced the password.
        activeRequest.current?.abort()
        setLoad({ status: 'cleared' })
        event.currentTarget.reset()
        setDirty(false)
      }
    }
  }

  return (
    <section className={`${admin.editor} ${admin.passwordPanel}`} aria-labelledby={heading}>
      <AdminDraftGuard dirty={dirty} />
      <h3 id={heading}>Пароль · {account.login}</h3>
      <div className={admin.currentPassword}>
        <span className={ui.label}>Текущий пароль</span>
        {load.status === 'loading' && <p role="status">Загружаем текущий пароль…</p>}
        {load.status === 'error' && (
          <>
            <p className={`${ui.error} ${admin.errorNotice}`} role="alert">
              {currentPasswordError(load.error)}
            </p>
            <div className={admin.editorActions}>
              <button type="button" className={ui.button} disabled={pending} onClick={retry}>
                Повторить
              </button>
            </div>
          </>
        )}
        {load.status === 'cleared' && (
          <>
            <p className={ui.muted}>Текущий пароль скрыт.</p>
            <div className={admin.editorActions}>
              <button type="button" className={ui.button} disabled={pending} onClick={retry}>
                Показать текущий пароль
              </button>
            </div>
          </>
        )}
        {load.status === 'loaded' &&
          (load.password === null ? (
            <p className={ui.muted}>
              Текущий пароль недоступен. Он появится после следующего входа пользователя или
              установки нового пароля.
            </p>
          ) : (
            <code ref={secret} className={admin.passwordSecret}>
              {load.password}
            </code>
          ))}
      </div>
      <form
        method="post"
        aria-labelledby={heading}
        className={admin.passwordForm}
        onChange={() => setDirty(Boolean(next.current?.value || confirmation.current?.value))}
        onSubmit={submit}
        noValidate
      >
        <fieldset disabled={pending}>
          <label className={ui.field}>
            <span className={ui.label}>Новый пароль пользователя</span>
            <input
              ref={next}
              className={ui.input}
              type="password"
              autoComplete="new-password"
              aria-describedby={lengthHint}
              required
            />
          </label>
          <p className={ui.muted} id={lengthHint}>
            От 12 до 128 символов.
          </p>
          <label className={ui.field}>
            <span className={ui.label}>Повторите новый пароль</span>
            <input
              ref={confirmation}
              className={ui.input}
              type="password"
              autoComplete="new-password"
              required
            />
          </label>
        </fieldset>
        {error && (
          <p className={`${ui.error} ${admin.errorNotice}`} role="alert">
            {error}
          </p>
        )}
        <div className={admin.editorActions}>
          <button type="submit" className={ui.primary} aria-disabled={busy || pending}>
            Сменить пароль
          </button>
          <button type="button" className={ui.button} disabled={pending} onClick={close}>
            Отмена
          </button>
        </div>
      </form>
    </section>
  )
}
