import { useQuery } from '@tanstack/react-query'
import { Fragment, useEffect, useLayoutEffect, useState, type ReactNode } from 'react'
import { useLocation, useSearchParams } from 'react-router'
import { api, errorMessage, type AdminUser } from '../api'
import ui from '../components/ui.module.css'
import { confirmDraftLeave, isDraftDirty, setDraftDirty } from '../drafts'
import admin from './AdminUsersPage.module.css'
import { ADMIN_REVALIDATE_MS, adminReadOptions, useAdminScope } from './adminAccess'

// Only the active editor registers a dirty flag; its contents stay with the editor.
export function AdminDraftGuard({ dirty }: { dirty: boolean }) {
  useLayoutEffect(() => {
    if (!dirty) return
    setDraftDirty(true)
    return () => setDraftDirty(false)
  }, [dirty])
  return null
}

export function AdminAccountSelection({
  area,
  children,
}: {
  area: 'admin-words' | 'admin-tags' | 'admin-training'
  children: (account: AdminUser) => ReactNode
}) {
  const { key, state } = useLocation()
  const [searchParams, setSearchParams] = useSearchParams()
  const urlAccount = searchParams.get('account')
  // Clearing a preselection after a manual switch is still the same visit.
  // History stores only its opaque key, never the manually selected owner or draft.
  const replacedVisit =
    urlAccount === null
      ? (state as { adminAccountVisit?: string } | null)?.adminAccountVisit
      : undefined
  const visit = replacedVisit ?? key
  const [selection, setSelection] = useState({ visit, urlAccount, accountId: urlAccount ?? '' })
  if (selection.visit !== visit || selection.urlAccount !== urlAccount) {
    setSelection({
      visit,
      urlAccount,
      accountId: replacedVisit === selection.visit ? selection.accountId : (urlAccount ?? ''),
    })
  }
  const { accountId } = selection
  const [accountQuery, setAccountQuery] = useState('')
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
  const needle = accountQuery.trim().toLocaleLowerCase('ru-RU')
  const visibleAccounts = accounts.data.filter(
    (candidate) =>
      candidate.id === account?.id ||
      !needle ||
      [candidate.login, candidate.display_name ?? ''].some((value) =>
        value.toLocaleLowerCase('ru-RU').includes(needle),
      ),
  )
  return (
    <>
      <div className={admin.accountPicker}>
        <label className={`${ui.field} ${admin.selection}`}>
          <span className={ui.label}>Поиск аккаунта</span>
          <input
            type="search"
            className={ui.input}
            value={accountQuery}
            maxLength={80}
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => setAccountQuery(event.target.value)}
          />
        </label>
        <label className={`${ui.field} ${admin.selection}`}>
          <span className={ui.label}>Аккаунт</span>
          <select
            className={ui.input}
            value={account?.id ?? ''}
            onChange={(event) => {
              const next = event.target.value
              if (next === accountId || !scope.current()) return
              const select = event.currentTarget
              const apply = () => {
                setSelection((current) => ({ ...current, accountId: next }))
                if (searchParams.has('account'))
                  setSearchParams(
                    (current) => {
                      const params = new URLSearchParams(current)
                      params.delete('account')
                      return params
                    },
                    { replace: true, state: { adminAccountVisit: visit } },
                  )
              }
              if (!isDraftDirty()) {
                apply()
                return
              }
              select.value = account?.id ?? ''
              void confirmDraftLeave().then((leave) => {
                if (leave && scope.current()) apply()
              })
            }}
          >
            <option value="">Выберите аккаунт</option>
            {visibleAccounts.map(({ id, login, display_name, is_blocked }) => (
              <option key={id} value={id}>
                {login}
                {display_name ? ` — ${display_name}` : ''}
                {is_blocked ? ' (вход заблокирован)' : ''}
              </option>
            ))}
          </select>
        </label>
        {needle && visibleAccounts.length === 0 && <p className={ui.muted}>Аккаунты не найдены.</p>}
      </div>
      {account && (
        <Fragment key={JSON.stringify([visit, account.id])}>{children(account)}</Fragment>
      )}
    </>
  )
}
