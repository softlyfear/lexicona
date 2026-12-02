import { useId, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { type AdminProfileUpdate, type AdminUser, type Difficulty } from '../api'
import ui from '../components/ui.module.css'
import { difficultyLabels } from '../difficultyLabels'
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
    // A document restored from the back/forward cache must not restore a password draft.
    const clearPasswords = () => {
      node?.querySelectorAll<HTMLInputElement>('input[type="password"]').forEach((input) => {
        input.value = ''
      })
    }
    window.addEventListener('pagehide', clearPasswords)
    return () => window.removeEventListener('pagehide', clearPasswords)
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
        <p className={ui.error} role="alert">
          {error}
        </p>
      )}
    </EditorForm>
  )
}

export function PasswordEditor({
  account,
  save,
  ...form
}: EditorProps & { save: (current: string, next: string) => boolean }) {
  const [error, setError] = useState('')
  const lengthHint = useId()
  const current = useRef<HTMLInputElement>(null)
  const next = useRef<HTMLInputElement>(null)
  const confirmation = useRef<HTMLInputElement>(null)

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (form.busy) return
    const currentPassword = current.current?.value ?? ''
    const newPassword = next.current?.value ?? ''
    const currentLength = [...currentPassword].length
    const length = [...newPassword].length
    if (currentLength < 1 || currentLength > 256)
      setError('Введите текущий пароль длиной от 1 до 256 символов.')
    else if (length < 12 || length > 128)
      setError('Новый пароль должен содержать от 12 до 128 символов.')
    else if (newPassword !== confirmation.current?.value) setError('Пароли не совпадают.')
    else {
      setError('')
      if (save(currentPassword, newPassword)) event.currentTarget.reset()
    }
  }

  return (
    <EditorForm
      {...form}
      title={`Смена пароля · ${account.login}`}
      submitLabel="Сменить пароль"
      onSubmit={submit}
    >
      <label className={ui.field}>
        <span className={ui.label}>Ваш текущий пароль</span>
        <input
          ref={current}
          className={ui.input}
          type="password"
          autoComplete="current-password"
          required
        />
      </label>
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
      {error && (
        <p className={ui.error} role="alert">
          {error}
        </p>
      )}
    </EditorForm>
  )
}
