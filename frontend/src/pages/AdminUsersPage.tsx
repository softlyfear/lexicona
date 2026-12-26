import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useMemo, useRef, useState, type MouseEvent } from 'react'
import { Link } from 'react-router'
import { ApiError, api, errorMessage, type AdminUser, type Session } from '../api'
import { useConfirmAction } from '../components/confirmDialogStore'
import ui from '../components/ui.module.css'
import { difficultyLabels } from '../difficultyLabels'
import { confirmDraftLeave, isDraftDirty, useDraftNavigationGuard } from '../drafts'
import { useAutoDismiss } from '../notices'
import { updateSessionAiAccess } from '../session'
import { ADMIN_REVALIDATE_MS, useAdminActor, useAdminScope } from './adminAccess'
import { AdminPreferencesEditor } from './AdminPreferencesEditor'
import { PasswordPanel, ProfileEditor } from './AdminUserEditors'
import admin from './AdminUsersPage.module.css'
import css from './pages.module.css'

type Operation = 'profile' | 'password' | 'block' | 'ai-translation' | 'ai-default'
type EditorKind = 'profile' | 'password' | 'preferences'
type Editor = { kind: EditorKind; id: string; trigger: HTMLButtonElement }
type UserScope = 'all' | 'active' | 'blocked' | 'admins'
type FailedNotice = { kind: 'error'; text: string; reload?: 'stale' | 'unknown' | 'forbidden' }
type Notice = { kind: 'success'; text: string } | FailedNotice

function failure(operation: Operation, error: unknown): FailedNotice {
  const status = error instanceof ApiError ? error.status : null
  const detail = error instanceof ApiError ? error.message : ''
  const problem = (text: string, reload?: FailedNotice['reload']): FailedNotice => ({
    kind: 'error',
    text,
    reload,
  })

  if (status === 403)
    return problem(
      detail === 'csrf_failed'
        ? 'Не удалось подтвердить запрос. Обновите список и повторите действие.'
        : 'Нет доступа к управлению пользователями.',
      'forbidden',
    )
  if (status === 404) return problem('Аккаунт больше недоступен.', 'stale')
  if (status === 409) {
    if (operation === 'block')
      return problem('Аккаунт администратора нельзя заблокировать или разблокировать.', 'stale')
    if (operation === 'password' && detail === 'admin_protected')
      return problem('Пароль администратора нельзя изменить здесь.', 'stale')
    return problem('Аккаунт или сеанс изменился. Обновите список.', 'stale')
  }
  if (status === null || status >= 500 || (status >= 200 && status < 300)) {
    if (operation === 'password')
      return problem(
        'Не удалось подтвердить смену пароля. Проверьте, удаётся ли войти с новым паролем.',
      )
    return problem(
      'Не удалось подтвердить изменение. Обновите список, чтобы проверить состояние аккаунта.',
      'unknown',
    )
  }
  if (status === 422) return problem('Проверьте введённые данные.')
  return problem(`Не удалось выполнить действие. Ошибка сервера (${status}).`)
}

export function AdminUsersPage() {
  const actor = useAdminActor()
  const scope = useAdminScope('admin-users')
  const confirmAction = useConfirmAction()
  const queryClient = useQueryClient()
  const guardNavigation = useDraftNavigationGuard()
  const locked = useRef(false)
  const [pending, setPending] = useState(false)
  const [editor, setEditor] = useState<Editor>()
  const [notice, setNotice] = useState<Notice>()
  useAutoDismiss(notice?.kind === 'success' ? notice : null, () =>
    setNotice((current) => (current?.kind === 'success' ? undefined : current)),
  )
  const [userSearch, setUserSearch] = useState('')
  const [userScope, setUserScope] = useState<UserScope>('all')
  const users = useQuery({
    queryKey: scope.key,
    queryFn: ({ signal }) => scope.run(() => api.listAdminUsers(signal), signal),
    gcTime: 0,
    networkMode: 'always',
    retry: false,
    refetchOnReconnect: false,
    refetchInterval: pending ? false : ADMIN_REVALIDATE_MS,
    refetchOnWindowFocus: () => !locked.current,
  })
  const defaultKey = [...scope.key, 'ai-default']
  const defaults = useQuery({
    queryKey: defaultKey,
    queryFn: ({ signal }) => scope.run(() => api.getAdminAiTranslationDefault(signal), signal),
    gcTime: 0,
    networkMode: 'always',
    retry: false,
    refetchOnReconnect: false,
    refetchInterval: pending ? false : ADMIN_REVALIDATE_MS,
    refetchOnWindowFocus: () => !locked.current,
  })
  const reload = notice?.kind === 'error' ? notice.reload : undefined
  const busy = pending || users.isFetching || Boolean(reload)
  const filteredUsers = useMemo(() => {
    if (!users.data) return []
    const needle = userSearch.trim().toLocaleLowerCase('ru-RU')
    return users.data.filter((user) => {
      // Keep the active editor reachable while the list is filtered.
      if (editor?.id === user.id) return true
      if (userScope === 'active' && user.is_blocked) return false
      if (userScope === 'blocked' && !user.is_blocked) return false
      if (userScope === 'admins' && !user.is_admin) return false
      if (!needle) return true
      return [user.login, user.display_name ?? ''].some((value) =>
        value.toLocaleLowerCase('ru-RU').includes(needle),
      )
    })
  }, [editor?.id, userScope, userSearch, users.data])
  const userFilterActive = userSearch.trim() !== '' || userScope !== 'all'

  function closeEditor() {
    editor?.trigger.focus()
    setEditor(undefined)
  }

  function applySelection(kind: EditorKind, user: AdminUser, trigger: HTMLButtonElement) {
    if (editor?.kind === kind && editor.id === user.id) closeEditor()
    else setEditor({ kind, id: user.id, trigger })
    setNotice(undefined)
  }

  function select(kind: EditorKind, user: AdminUser, event: MouseEvent<HTMLButtonElement>) {
    if (busy || locked.current || !scope.current()) return
    const trigger = event.currentTarget
    if (editor && isDraftDirty()) {
      void confirmDraftLeave().then((leave) => {
        if (leave && !locked.current && scope.current()) applySelection(kind, user, trigger)
      })
      return
    }
    applySelection(kind, user, trigger)
  }

  function updateActorGrant(enabled: boolean) {
    if (!scope.current()) return
    updateSessionAiAccess(actor.revision, actor.userId, enabled)
  }

  async function setDefault(enabled: boolean) {
    if (busy || defaults.isFetching || locked.current || !scope.current()) return
    locked.current = true
    setPending(true)
    setNotice(undefined)
    try {
      const saved = await scope.run(() => api.setAdminAiTranslationDefault(enabled))
      if (!scope.current()) return
      void queryClient.cancelQueries({ queryKey: scope.key, exact: true })
      void queryClient.cancelQueries({ queryKey: defaultKey, exact: true })
      queryClient.setQueryData(defaultKey, saved)
      queryClient.setQueryData<AdminUser[]>(scope.key, (current) =>
        current?.map((row) =>
          row.ai_translation_override === null
            ? { ...row, ai_translation_enabled: saved.ai_translation_enabled }
            : row,
        ),
      )
      const own = users.data?.find((row) => row.id === actor.userId)
      if (own) updateActorGrant(own.ai_translation_override ?? saved.ai_translation_enabled)
      const refreshed = await users.refetch({ cancelRefetch: true })
      if (!scope.current()) return
      const refreshedActor = refreshed.isSuccess
        ? refreshed.data.find((row) => row.id === actor.userId)
        : undefined
      if (refreshedActor) updateActorGrant(refreshedActor.ai_translation_enabled)
      void queryClient.invalidateQueries({ queryKey: ['session'], exact: true })
      if (refreshed.isSuccess)
        setNotice({ kind: 'success', text: 'Настройка по умолчанию сохранена.' })
    } catch (error) {
      if (scope.current()) setNotice(failure('ai-default', error))
    } finally {
      locked.current = false
      if (scope.current()) setPending(false)
    }
  }

  // Keep write arguments, especially passwords, out of the mutation cache.
  function submit(operation: Operation, user: AdminUser, request: () => Promise<AdminUser | void>) {
    if (busy || locked.current || !scope.current()) return false
    if (
      (operation === 'block' || operation === 'password') &&
      (user.is_admin || user.id === actor.userId)
    )
      return false
    locked.current = true
    setPending(true)
    setNotice(undefined)
    void (async () => {
      try {
        const updated = await scope.run(request)
        if (!scope.current()) return
        if (operation !== 'password') {
          if (updated?.id !== user.id) throw new Error('invalid_admin_account_response')
          queryClient.setQueryData<AdminUser[]>(scope.key, (current) =>
            current?.map((row) => (row.id === updated.id ? updated : row)),
          )
          if (updated.id === actor.userId) {
            if (operation === 'ai-translation') updateActorGrant(updated.ai_translation_enabled)
            else
              queryClient.setQueryData<Session>(['session'], (current) =>
                current?.user.id === updated.id
                  ? { ...current, user: { ...current.user, difficulty: updated.difficulty } }
                  : undefined,
              )
          }
        }
        if (operation === 'profile' || operation === 'password') closeEditor()
        const result =
          operation === 'password'
            ? 'пароль изменён, прежние сеансы завершены'
            : operation === 'profile'
              ? 'профиль сохранён'
              : operation === 'ai-translation'
                ? updated && updated.ai_translation_enabled
                  ? 'ИИ-подсказки включены'
                  : 'ИИ-подсказки отключены'
                : updated && updated.is_blocked
                  ? 'аккаунт заблокирован'
                  : 'вход снова доступен'
        setNotice({ kind: 'success', text: `«${user.login}»: ${result}.` })
      } catch (error) {
        if (!scope.current()) return
        const outcome = failure(operation, error)
        if (outcome.reload) closeEditor()
        setNotice(outcome)
      } finally {
        locked.current = false
        if (scope.current()) setPending(false)
      }
    })()
    return true
  }

  async function refresh() {
    const [result, setting] = await Promise.all([
      users.refetch({ cancelRefetch: false }),
      defaults.refetch({ cancelRefetch: false }),
    ])
    if (result.isSuccess && setting.isSuccess && scope.current()) setNotice(undefined)
  }

  const listError = users.error
  const loadError =
    listError instanceof ApiError && listError.status === 403
      ? 'Нет доступа к управлению пользователями.'
      : listError && `Не удалось загрузить список. ${errorMessage(listError)}`
  const showList = !loadError && reload !== 'unknown' && reload !== 'forbidden'

  return (
    <>
      <h1 className={css.title}>Пользователи</h1>
      {(pending || !users.data) && !loadError && (
        <p role="status" className={admin.notice}>
          {pending ? 'Сохраняем изменение…' : 'Загружаем пользователей…'}
        </p>
      )}
      {notice && !loadError && (
        <p
          role={notice.kind === 'error' ? 'alert' : 'status'}
          className={notice.kind === 'error' ? `${ui.error} ${admin.errorNotice}` : admin.notice}
        >
          {notice.text}
        </p>
      )}
      {loadError && (
        <p role="alert" className={`${ui.error} ${admin.errorNotice}`}>
          {loadError}
        </p>
      )}
      {(reload || loadError) && (
        <div className={admin.actions}>
          <button type="button" className={ui.button} disabled={users.isFetching} onClick={refresh}>
            {reload ? 'Обновить список' : 'Повторить'}
          </button>
        </div>
      )}
      {showList && users.data?.length === 0 && <p className={admin.notice}>Нет пользователей.</p>}
      {showList && defaults.isSuccess && (
        <div className={admin.actions}>
          <button
            type="button"
            className={`${ui.button} ${admin.toggleAction}`}
            aria-label="ИИ-подсказки по умолчанию"
            aria-pressed={defaults.data.ai_translation_enabled}
            aria-disabled={busy || defaults.isFetching}
            onClick={() => void setDefault(!defaults.data.ai_translation_enabled)}
          >
            ИИ-подсказки по умолчанию: {defaults.data.ai_translation_enabled ? 'вкл.' : 'выкл.'}
          </button>
        </div>
      )}
      {showList && defaults.isPending && (
        <p role="status" className={admin.notice}>
          Загружаем настройку по умолчанию…
        </p>
      )}
      {showList && defaults.isError && (
        <div className={admin.actions}>
          <p role="alert" className={`${ui.error} ${admin.errorNotice}`}>
            Не удалось загрузить настройку по умолчанию. {errorMessage(defaults.error)}
          </p>
          <button
            type="button"
            className={ui.button}
            disabled={busy || defaults.isFetching}
            onClick={() => void defaults.refetch()}
          >
            Повторить загрузку настройки
          </button>
        </div>
      )}
      {showList && !!users.data?.length && (
        <div className={admin.userFilters}>
          <label className={`${ui.field} ${admin.userSearch}`}>
            <span className={ui.label}>Поиск пользователей</span>
            <input
              type="search"
              className={ui.input}
              value={userSearch}
              maxLength={80}
              autoComplete="off"
              spellCheck={false}
              onChange={(event) => setUserSearch(event.target.value)}
            />
          </label>
          <label className={`${ui.field} ${admin.userScope}`}>
            <span className={ui.label}>Показывать</span>
            <select
              className={ui.input}
              value={userScope}
              onChange={(event) => setUserScope(event.target.value as UserScope)}
            >
              <option value="all">Все</option>
              <option value="active">Активные</option>
              <option value="blocked">Заблокированные</option>
              <option value="admins">Администраторы</option>
            </select>
          </label>
          {userFilterActive && (
            <button
              type="button"
              className={ui.button}
              onClick={() => {
                setUserSearch('')
                setUserScope('all')
              }}
            >
              Сбросить
            </button>
          )}
        </div>
      )}
      {showList && !!users.data?.length && (
        <p className={`${ui.muted} ${admin.resultCount}`} aria-live="polite">
          Показано: <strong>{filteredUsers.length}</strong> из {users.data.length}
        </p>
      )}
      {showList && !!users.data?.length && filteredUsers.length === 0 && (
        <p className={admin.notice}>Никого не найдено.</p>
      )}
      {showList && filteredUsers.length > 0 && (
        <ul className={admin.users} role="list">
          {filteredUsers.map((user) => {
            const regular = !user.is_admin && user.id !== actor.userId
            const selected = editor?.id === user.id ? editor.kind : undefined
            const action = user.is_blocked ? 'Разблокировать' : 'Заблокировать'
            return (
              <li key={user.id} className={`${ui.card} ${admin.account}`}>
                <div className={admin.accountInfo}>
                  <h2>{user.login}</h2>
                  {user.display_name && <p>{user.display_name}</p>}
                  <p className={ui.muted}>
                    {user.is_admin && 'Администратор · '}
                    {user.is_blocked ? 'Вход заблокирован' : 'Вход разрешён'}
                  </p>
                  <p className={ui.muted}>Сложность: {difficultyLabels[user.difficulty]}</p>
                  <nav
                    className={admin.accountSections}
                    aria-label={`Разделы аккаунта ${user.login}`}
                  >
                    {(
                      [
                        ['words', 'Слова', `/admin/words?account=${encodeURIComponent(user.id)}`],
                        ['tags', 'Теги', `/admin/tags?account=${encodeURIComponent(user.id)}`],
                        [
                          'training',
                          'Тренировки',
                          `/admin/training?account=${encodeURIComponent(user.id)}`,
                        ],
                      ] as const
                    ).map(([area, label, to]) => (
                      <Link
                        key={area}
                        to={to}
                        aria-label={`${label}: ${user.login}`}
                        onClick={guardNavigation}
                      >
                        {label}
                      </Link>
                    ))}
                  </nav>
                </div>
                <div className={admin.accountActions}>
                  <button
                    type="button"
                    className={ui.button}
                    aria-label={`Изменить профиль: ${user.login}`}
                    aria-expanded={selected === 'profile'}
                    aria-disabled={busy}
                    onClick={(event) => select('profile', user, event)}
                  >
                    Профиль
                  </button>
                  <button
                    type="button"
                    className={ui.button}
                    aria-label={`Настройки: ${user.login}`}
                    aria-expanded={selected === 'preferences'}
                    aria-disabled={busy}
                    onClick={(event) => select('preferences', user, event)}
                  >
                    Настройки
                  </button>
                  <label className={`${ui.field} ${admin.aiField}`}>
                    <span className={ui.label}>ИИ-подсказки</span>
                    <select
                      className={ui.input}
                      aria-label={`ИИ-подсказки: ${user.login}`}
                      aria-describedby={
                        user.ai_translation_override === null
                          ? `ai-effective-${user.id}`
                          : undefined
                      }
                      disabled={busy}
                      value={
                        user.ai_translation_override === null
                          ? 'inherit'
                          : user.ai_translation_override
                            ? 'on'
                            : 'off'
                      }
                      onChange={(event) => {
                        const value = event.currentTarget.value
                        submit('ai-translation', user, () =>
                          api.setAdminUserAiTranslation(
                            user.id,
                            value === 'inherit' ? null : value === 'on',
                          ),
                        )
                      }}
                    >
                      <option value="inherit">По умолчанию</option>
                      <option value="on">Включено</option>
                      <option value="off">Выключено</option>
                    </select>
                    {user.ai_translation_override === null && (
                      <small id={`ai-effective-${user.id}`} className={ui.muted}>
                        {user.ai_translation_enabled ? 'Сейчас включено' : 'Сейчас выключено'}
                      </small>
                    )}
                  </label>
                  {regular && (
                    <>
                      <button
                        type="button"
                        className={`${ui.button} ${admin.passwordAction}`}
                        aria-label={`Пароль: ${user.login}`}
                        aria-expanded={selected === 'password'}
                        aria-disabled={busy}
                        onClick={(event) => select('password', user, event)}
                      >
                        Пароль
                      </button>
                      <button
                        type="button"
                        className={
                          user.is_blocked ? ui.button : `${ui.danger} ${admin.dangerAction}`
                        }
                        aria-label={`${action}: ${user.login}`}
                        aria-disabled={busy}
                        onClick={() => {
                          if (busy || locked.current || !scope.current()) return
                          if (user.is_blocked) {
                            submit('block', user, () =>
                              api.setAdminUserBlocked(user.id, !user.is_blocked),
                            )
                            return
                          }
                          void confirmAction({
                            title: `Заблокировать «${user.login}»?`,
                            message: 'Все сеансы пользователя будут завершены.',
                            confirmLabel: 'Заблокировать',
                            tone: 'danger',
                          }).then((confirmed) => {
                            if (!confirmed || locked.current || !scope.current()) return
                            submit('block', user, () =>
                              api.setAdminUserBlocked(user.id, !user.is_blocked),
                            )
                          })
                        }}
                      >
                        {action}
                      </button>
                    </>
                  )}
                </div>
                {selected === 'profile' && (
                  <ProfileEditor
                    account={user}
                    busy={busy}
                    pending={pending}
                    close={closeEditor}
                    save={(body) =>
                      submit('profile', user, () => api.updateAdminUserProfile(user.id, body))
                    }
                  />
                )}
                {selected === 'preferences' && (
                  <AdminPreferencesEditor account={user} blocked={pending} close={closeEditor} />
                )}
                {regular && selected === 'password' && (
                  <PasswordPanel
                    key={user.id}
                    account={user}
                    busy={busy}
                    pending={pending}
                    close={closeEditor}
                    save={(next) =>
                      submit('password', user, () => api.resetAdminUserPassword(user.id, next))
                    }
                  />
                )}
              </li>
            )
          })}
        </ul>
      )}
    </>
  )
}
