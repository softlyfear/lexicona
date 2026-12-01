import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useRef, useSyncExternalStore } from 'react'
import { ApiError, api, errorMessage, isCurrentApiError, type AdminUser } from '../api'
import ui from '../components/ui.module.css'
import { isCurrentAdminSession, refreshAdminSession } from '../session'
import css from './pages.module.css'
import admin from './AdminUsersPage.module.css'

const REVALIDATE_MS = 30_000

function subscribeToConnection(listener: () => void) {
  window.addEventListener('online', listener)
  window.addEventListener('offline', listener)
  return () => {
    window.removeEventListener('online', listener)
    window.removeEventListener('offline', listener)
  }
}

function isOnline() {
  return navigator.onLine
}

export function AdminUsersPage({
  userId,
  revision,
  suspended,
}: {
  userId: string
  revision: number
  suspended: boolean
}) {
  const online = useSyncExternalStore(subscribeToConnection, isOnline)
  return (
    <section className={css.stack}>
      <h1 className={css.title}>Пользователи</h1>
      {online && !suspended ? (
        <AdminUsersList userId={userId} revision={revision} />
      ) : (
        <p role="status">Управление пользователями недоступно без подключения.</p>
      )}
    </section>
  )
}

function checkAccess(revision: number, userId: string) {
  if (!isOnline()) throw new DOMException('No network connection', 'NetworkError')
  if (!isCurrentAdminSession(revision, userId)) throw new ApiError(403, 'admin_required')
}

function AdminUsersList({ userId, revision }: { userId: string; revision: number }) {
  const queryClient = useQueryClient()
  const queryKey = ['admin-users', userId, revision]
  const locked = useRef(false)
  const change = useMutation({
    mutationFn: async ({ id, is_blocked }: Pick<AdminUser, 'id' | 'is_blocked'>) => {
      checkAccess(revision, userId)
      try {
        return await api.setAdminUserBlocked(id, is_blocked)
      } catch (error) {
        if (error instanceof ApiError && error.status === 403 && isCurrentApiError(error))
          refreshAdminSession(revision, userId, error.message === 'admin_required')
        throw error
      }
    },
    gcTime: 0,
    networkMode: 'always',
    onSettled: () => {
      locked.current = false
    },
  })
  const users = useQuery({
    queryKey,
    queryFn: async ({ signal }) => {
      checkAccess(revision, userId)
      try {
        return await api.listAdminUsers(signal)
      } catch (error) {
        if (
          !signal.aborted &&
          error instanceof ApiError &&
          error.status === 403 &&
          isCurrentApiError(error)
        )
          refreshAdminSession(revision, userId, true)
        throw error
      }
    },
    gcTime: 0,
    networkMode: 'always',
    refetchOnReconnect: false,
    refetchInterval: change.isPending ? false : REVALIDATE_MS,
    refetchOnWindowFocus: () => !locked.current,
  })

  const changeStatus = change.error instanceof ApiError ? change.error.status : null
  const forbidden =
    changeStatus === 403 || (users.error instanceof ApiError && users.error.status === 403)

  // A transport/server error cannot tell us whether the write reached the server.
  const uncertain = change.isError && (changeStatus === null || changeStatus >= 500)
  const needsRefresh = uncertain || changeStatus === 404 || changeStatus === 409
  const busy = change.isPending || users.isFetching || needsRefresh

  function setBlocked(user: AdminUser) {
    if (
      locked.current ||
      busy ||
      user.is_admin ||
      !isOnline() ||
      !isCurrentAdminSession(revision, userId)
    )
      return
    if (
      !user.is_blocked &&
      !window.confirm(`Заблокировать «${user.login}» и завершить все сеансы?`)
    )
      return
    locked.current = true
    change.mutate(
      { id: user.id, is_blocked: !user.is_blocked },
      {
        onSuccess: (updated) => {
          if (!isCurrentAdminSession(revision, userId) || !isOnline()) return
          queryClient.setQueryData<AdminUser[]>(queryKey, (current) =>
            current?.map((row) => (row.id === updated.id ? updated : row)),
          )
        },
      },
    )
  }

  async function refresh() {
    const result = await users.refetch({ cancelRefetch: false })
    if (result.isSuccess) change.reset()
  }

  if (forbidden) {
    return (
      <>
        <p role="alert" className={ui.error}>
          {change.error instanceof ApiError && change.error.message === 'csrf_failed'
            ? 'Не удалось подтвердить запрос. Обновите список и повторите действие.'
            : 'Нет доступа к управлению пользователями.'}
        </p>
        <div>
          <button type="button" className={ui.button} disabled={users.isFetching} onClick={refresh}>
            Обновить список
          </button>
        </div>
      </>
    )
  }
  if (users.isPending || (users.isFetching && !users.data))
    return <p role="status">Загружаем пользователей…</p>
  if (users.isError) {
    return (
      <>
        <p role="alert" className={ui.error}>
          Не удалось загрузить список. {errorMessage(users.error)}
        </p>
        <div>
          <button type="button" className={ui.button} onClick={refresh}>
            Повторить
          </button>
        </div>
      </>
    )
  }

  return (
    <>
      {change.isPending && <p role="status">Сохраняем изменение…</p>}
      {change.isSuccess && (
        <p role="status">
          «{change.data.login}»:{' '}
          {change.data.is_blocked ? 'аккаунт заблокирован' : 'вход снова доступен'}.
        </p>
      )}
      {change.isError && (
        <p role="alert" className={ui.error}>
          {changeStatus === 404
            ? 'Аккаунт больше недоступен.'
            : changeStatus === 409
              ? 'Аккаунт администратора нельзя заблокировать или разблокировать.'
              : uncertain
                ? 'Не удалось подтвердить изменение. Обновите список, чтобы проверить состояние аккаунта.'
                : `Не удалось изменить состояние аккаунта. ${errorMessage(change.error)}`}
        </p>
      )}
      {needsRefresh && (
        <div>
          <button type="button" className={ui.button} disabled={users.isFetching} onClick={refresh}>
            Обновить список
          </button>
        </div>
      )}
      {!uncertain && users.data?.length === 0 && <p>Нет пользователей.</p>}
      {!uncertain && !!users.data?.length && (
        <ul className={admin.users} role="list">
          {users.data.map((user) => {
            const action = user.is_blocked ? 'Разблокировать' : 'Заблокировать'
            return (
              <li key={user.id} className={`${ui.card} ${admin.user}`}>
                <div>
                  <h2>{user.login}</h2>
                  {user.display_name && <p>{user.display_name}</p>}
                  <p className={ui.muted}>
                    {user.is_admin && 'Администратор · '}
                    {user.is_blocked ? 'Вход заблокирован' : 'Вход разрешён'}
                  </p>
                </div>
                {!user.is_admin && (
                  <button
                    type="button"
                    className={user.is_blocked ? ui.button : ui.danger}
                    aria-label={`${action}: ${user.login}`}
                    aria-disabled={busy}
                    onClick={() => setBlocked(user)}
                  >
                    {action}
                  </button>
                )}
              </li>
            )
          })}
        </ul>
      )}
    </>
  )
}
