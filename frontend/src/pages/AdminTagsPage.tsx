import { useQuery } from '@tanstack/react-query'
import { useId, useLayoutEffect, useRef, useState, type FormEvent } from 'react'
import { ApiError, api, errorMessage, type AdminUser, type Tag } from '../api'
import ui from '../components/ui.module.css'
import { useAutoDismiss } from '../notices'
import { normalizeTagName } from '../words'
import { AdminAccountSelection, AdminDraftGuard } from './AdminAccountSelection'
import dictionary from './AdminDictionary.module.css'
import { AdminTagMembershipPanel } from './AdminTagMembershipPanel'
import { adminReadOptions, useAdminScope } from './adminAccess'
import rows from './AdminUsersPage.module.css'
import css from './pages.module.css'

type Editor = { kind: 'create' } | { kind: 'rename' | 'delete'; snapshot: Tag }

export function AdminTagsPage() {
  return (
    <>
      <h1 className={css.title}>Теги аккаунтов</h1>
      <AdminAccountSelection area="admin-tags">
        {(account) => <AccountTags account={account} />}
      </AdminAccountSelection>
    </>
  )
}

function AccountTags({ account }: { account: AdminUser }) {
  const scope = useAdminScope('admin-tags')
  const tags = useQuery({
    ...adminReadOptions,
    queryKey: [...scope.key, 'tags', account.id],
    queryFn: ({ signal }) => scope.run(() => api.listAdminTags(account.id, signal), signal),
    refetchOnWindowFocus: false,
  })
  const listHeading = useRef<HTMLHeadingElement>(null)
  const editorHeading = useRef<HTMLHeadingElement>(null)
  const editorHeadingId = useId()
  const locked = useRef(false)
  const [editor, setEditor] = useState<Editor>()
  const [nameDraft, setNameDraft] = useState('')
  const [membershipId, setMembershipId] = useState<string>()
  const [pending, setPending] = useState(false)
  const [errorText, setErrorText] = useState('')
  const [notice, setNotice] = useState('')
  useAutoDismiss(notice, () => setNotice(''))
  const dirty = Boolean(
    editor &&
    editor.kind !== 'delete' &&
    nameDraft !== (editor.kind === 'rename' ? editor.snapshot.name : ''),
  )

  useLayoutEffect(() => {
    if (editor) editorHeading.current?.focus()
  }, [editor])

  function open(next: Editor) {
    setErrorText('')
    setNotice('')
    setNameDraft(next.kind === 'rename' ? next.snapshot.name : '')
    setEditor(next)
  }

  function close() {
    setErrorText('')
    setNameDraft('')
    setEditor(undefined)
    listHeading.current?.focus()
  }

  function closeMembership() {
    setMembershipId(undefined)
    listHeading.current?.focus()
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!editor || locked.current || !scope.current()) return
    const name = normalizeTagName(nameDraft)
    if (editor.kind !== 'delete' && (!name || Array.from(name).length > 80)) {
      setErrorText('Имя тега должно содержать от 1 до 80 символов.')
      return
    }

    locked.current = true
    setPending(true)
    setErrorText('')
    try {
      if (editor.kind === 'create') {
        await scope.run(() => api.createAdminTag(account.id, name))
      } else if (editor.kind === 'rename') {
        await scope.run(() => api.renameAdminTag(account.id, editor.snapshot, name))
      } else {
        await scope.run(() => api.deleteAdminTag(account.id, editor.snapshot))
      }
      if (!scope.current()) return
      close()
      setNotice(editor.kind === 'delete' ? 'Тег удалён.' : 'Тег сохранён.')
      await tags.refetch()
    } catch (error) {
      if (!scope.current()) return
      if (
        !(error instanceof ApiError) ||
        error.status >= 500 ||
        error.message === 'tag_write_unconfirmed'
      ) {
        close()
        setErrorText('Не удалось подтвердить изменение. Проверьте список тегов перед повтором.')
      } else if (error.status === 412) {
        close()
        setErrorText('Тег изменился. Проверьте обновлённый список и повторите действие.')
      } else if (error.status === 404 || error.status === 403) {
        close()
        setErrorText(
          error.status === 404
            ? 'Аккаунт или тег больше недоступны.'
            : 'Запрос отклонён. Проверьте список тегов перед повтором.',
        )
      } else {
        setErrorText(errorMessage(error))
        return
      }
      await tags.refetch()
    } finally {
      locked.current = false
      if (scope.current()) setPending(false)
    }
  }

  const membershipTag = tags.data?.find(({ id }) => id === membershipId)

  return (
    <>
      <AdminDraftGuard dirty={dirty} />
      <h2 ref={listHeading} tabIndex={-1}>
        Теги · {account.login}
      </h2>
      {errorText && !editor && (
        <p className={`${ui.error} ${rows.errorNotice}`} role="alert">
          {errorText}
        </p>
      )}
      {notice && (
        <p role="status" className={rows.notice}>
          {notice}
        </p>
      )}
      {membershipId ? (
        membershipTag ? (
          <AdminTagMembershipPanel
            account={account}
            tag={membershipTag}
            tagsError={tags.isError}
            refreshTags={() => tags.refetch()}
            close={closeMembership}
          />
        ) : (
          <>
            <p role="alert" className={`${ui.error} ${rows.errorNotice}`}>
              Тег больше недоступен.
            </p>
            <div className={rows.actions}>
              <button type="button" className={ui.button} onClick={closeMembership}>
                К списку тегов
              </button>
            </div>
          </>
        )
      ) : editor ? (
        <form
          aria-labelledby={editorHeadingId}
          className={`${ui.card} ${css.stack}`}
          autoComplete="off"
          spellCheck={false}
          onSubmit={(event) => void submit(event)}
        >
          <h3 id={editorHeadingId} ref={editorHeading} tabIndex={-1}>
            {editor.kind === 'create'
              ? 'Новый тег'
              : editor.kind === 'rename'
                ? 'Переименование тега'
                : 'Удаление тега'}
          </h3>
          {editor.kind === 'delete' ? (
            <p>
              Удалить «{editor.snapshot.name}» из аккаунта «{account.login}»?
            </p>
          ) : (
            <label className={ui.field}>
              <span className={ui.label}>Имя тега</span>
              <input
                className={ui.input}
                name="name"
                required
                value={nameDraft}
                onChange={(event) => setNameDraft(event.target.value)}
                disabled={pending}
              />
            </label>
          )}
          {errorText && (
            <p className={`${ui.error} ${rows.errorNotice}`} role="alert">
              {errorText}
            </p>
          )}
          {pending && (
            <p role="status" className={rows.notice}>
              Сохраняем изменение…
            </p>
          )}
          <div className={css.actions}>
            <button
              type="submit"
              className={
                editor.kind === 'delete' ? `${ui.danger} ${rows.dangerAction}` : ui.primary
              }
              disabled={pending}
            >
              {editor.kind === 'delete' ? 'Подтвердить удаление' : 'Сохранить'}
            </button>
            <button type="button" className={ui.button} disabled={pending} onClick={close}>
              Отмена
            </button>
          </div>
        </form>
      ) : tags.isFetching ? (
        <p role="status" className={rows.notice}>
          Загружаем теги…
        </p>
      ) : tags.isError ? (
        <>
          <p className={`${ui.error} ${rows.errorNotice}`} role="alert">
            {tags.error instanceof ApiError && tags.error.status === 404
              ? 'Аккаунт больше недоступен.'
              : errorMessage(tags.error)}
          </p>
          <div className={rows.actions}>
            <button type="button" className={ui.button} onClick={() => void tags.refetch()}>
              Повторить
            </button>
          </div>
        </>
      ) : tags.data ? (
        <>
          <div className={rows.actions}>
            <button
              type="button"
              className={ui.primary}
              disabled={pending}
              onClick={() => open({ kind: 'create' })}
            >
              Добавить тег
            </button>
          </div>
          {tags.data.length ? (
            <ul className={dictionary.list} role="list">
              {tags.data.map((tag) => (
                <li key={tag.id} className={`${ui.card} ${dictionary.row}`}>
                  <div className={dictionary.description}>{tag.name}</div>
                  <div className={`${dictionary.actions} ${dictionary.rowActions}`}>
                    <button
                      type="button"
                      className={ui.button}
                      aria-label={`Слова тега: ${tag.name}`}
                      disabled={pending}
                      onClick={() => {
                        setErrorText('')
                        setNotice('')
                        setMembershipId(tag.id)
                      }}
                    >
                      Слова
                    </button>
                    <button
                      type="button"
                      className={ui.button}
                      aria-label={`Переименовать: ${tag.name}`}
                      disabled={pending}
                      onClick={() => open({ kind: 'rename', snapshot: tag })}
                    >
                      Переименовать
                    </button>
                    <button
                      type="button"
                      className={`${ui.danger} ${rows.dangerAction}`}
                      aria-label={`Удалить: ${tag.name}`}
                      disabled={pending}
                      onClick={() => open({ kind: 'delete', snapshot: tag })}
                    >
                      Удалить
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          ) : (
            <p className={rows.notice}>У аккаунта нет тегов.</p>
          )}
        </>
      ) : null}
    </>
  )
}
