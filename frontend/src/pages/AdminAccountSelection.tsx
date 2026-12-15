import { useQuery } from '@tanstack/react-query'
import { Fragment, useEffect, useState, type ReactNode } from 'react'
import { api, errorMessage, type AdminUser } from '../api'
import ui from '../components/ui.module.css'
import admin from './AdminUsersPage.module.css'
import { ADMIN_REVALIDATE_MS, adminReadOptions, useAdminScope } from './adminAccess'

export function AdminAccountSelection({
  area,
  children,
}: {
  area: 'admin-words' | 'admin-tags' | 'admin-training'
  children: (account: AdminUser) => ReactNode
}) {
  const [accountId, setAccountId] = useState('')
  const scope = useAdminScope(area)
  // Account metadata is also the live access probe, even with no target or while editing.
  const accounts = useQuery({
    ...adminReadOptions,
    queryKey: [...scope.key, 'accounts'],
    queryFn: ({ signal }) => scope.run(() => api.listAdminUsers(signal), signal),
    refetchOnWindowFocus: 'always',
    refetchInterval: ADMIN_REVALIDATE_MS,
  })
  const { refetch } = accounts
  useEffect(() => {
    const onFocus = () => void refetch({ cancelRefetch: false })
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [refetch])

  if (accounts.isError)
    return (
      <>
        <p className={`${ui.error} ${admin.errorNotice}`} role="alert">
          {errorMessage(accounts.error)}
        </p>
        <div className={admin.actions}>
          <button type="button" className={ui.button} onClick={() => void refetch()}>
            Повторить
          </button>
        </div>
      </>
    )
  if (!accounts.data)
    return (
      <p role="status" className={admin.notice}>
        Загружаем аккаунты…
      </p>
    )

  const account = accounts.data.find(({ id }) => id === accountId)
  return (
    <>
      <label className={`${ui.field} ${admin.selection}`}>
        <span className={ui.label}>Аккаунт</span>
        <select
          className={ui.input}
          value={account?.id ?? ''}
          onChange={(event) => setAccountId(event.target.value)}
        >
          <option value="">Выберите аккаунт</option>
          {accounts.data.map(({ id, login, display_name, is_blocked }) => (
            <option key={id} value={id}>
              {login}
              {display_name ? ` — ${display_name}` : ''}
              {is_blocked ? ' (вход заблокирован)' : ''}
            </option>
          ))}
        </select>
      </label>
      {account && <Fragment key={account.id}>{children(account)}</Fragment>}
    </>
  )
}
