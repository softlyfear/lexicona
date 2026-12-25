import { useQuery } from '@tanstack/react-query'
import { useId, useLayoutEffect, useRef, useState } from 'react'
import { ApiError, api, errorMessage, type AdminUser, type AdminWord, type Tag } from '../api'
import ui from '../components/ui.module.css'
import { useAutoDismiss } from '../notices'
import dictionary from './AdminDictionary.module.css'
import { adminReadOptions, useAdminScope } from './adminAccess'
import rows from './AdminUsersPage.module.css'

function writeError(error: unknown) {
  if (!(error instanceof ApiError) || error.status >= 500 || error.status < 400)
    return 'Не удалось подтвердить изменение связи. Проверьте обновлённый список.'
  if (error.status === 412 || error.status === 428 || error.message === 'invalid_word_precondition')
    return 'Слово или тег изменились. Проверьте обновлённый список.'
  if (error.status === 404) return 'Аккаунт, слово или тег больше недоступны.'
  if (error.message === 'word_tag_limit') return 'У слова уже 20 тегов.'
  return errorMessage(error)
}

export function AdminTagMembershipPanel({
  account,
  tag,
  tagsError,
  refreshTags,
  close,
}: {
  account: AdminUser
  tag: Tag
  tagsError: boolean
  refreshTags: () => Promise<unknown>
  close: () => void
}) {
  const scope = useAdminScope('admin-tags')
  const heading = useRef<HTMLHeadingElement>(null)
  const pageStatus = useRef<HTMLParagraphElement>(null)
  const headingId = useId()
  const locked = useRef(false)
  const verification = useRef<AbortController | null>(null)
  const [linked, setLinked] = useState(true)
  const [query, setQuery] = useState('')
  const [offsets, setOffsets] = useState([0])
  const [pending, setPending] = useState(false)
  const [notice, setNotice] = useState<{ error: boolean; message: string }>()
  useAutoDismiss(notice?.error === false ? notice : null, () =>
    setNotice((current) => (current?.error === false ? undefined : current)),
  )
  const offset = offsets.at(-1) ?? 0
  useLayoutEffect(() => {
    heading.current?.focus()
    return () => verification.current?.abort()
  }, [])

  const words = useQuery({
    ...adminReadOptions,
    queryKey: [...scope.key, 'membership', account.id, tag.id, linked, query, offset],
    queryFn: ({ signal }) =>
      scope.run(
        () =>
          api.searchAdminWords(
            account.id,
            { q: query, offset, tag: { id: tag.id, linked } },
            signal,
          ),
        signal,
      ),
    refetchOnWindowFocus: false,
  })

  async function changeMembership(word: AdminWord) {
    if (
      locked.current ||
      tagsError ||
      words.isError ||
      words.isFetching ||
      !scope.current() ||
      word.tags.some(({ id }) => id === tag.id) !== linked
    )
      return
    locked.current = true
    setPending(true)
    setNotice(undefined)
    // The row may no longer be present after refreshing the current page.
    heading.current?.focus()
    try {
      await scope.run(() => api.updateAdminWordTag(account.id, word, tag, !linked))
      if (!scope.current()) return
      const { fresh, current } = await verifyMembership(word)
      if (!scope.current()) return
      const membership = fresh?.tags.find(({ id }) => id === tag.id)
      if (
        !current.isSuccess ||
        fresh?.id !== word.id ||
        (linked ? membership !== undefined : membership?.name !== tag.name)
      ) {
        setNotice({
          error: true,
          message: 'Не удалось подтвердить изменение связи. Проверьте обновлённый список.',
        })
      } else {
        setNotice({
          error: false,
          message: linked ? 'Тег снят со слова.' : 'Тег добавлен к слову.',
        })
      }
    } catch (error) {
      if (!scope.current()) return
      setNotice({ error: true, message: writeError(error) })
      await Promise.all([refreshTags(), words.refetch()])
    } finally {
      locked.current = false
      if (scope.current()) setPending(false)
    }
  }

  async function verifyMembership(word: AdminWord) {
    const controller = new AbortController()
    verification.current = controller
    try {
      const [fresh, current] = await Promise.all([
        scope
          .run(() => api.getAdminWord(account.id, word.id, controller.signal), controller.signal)
          .catch(() => undefined),
        words.refetch(),
      ])
      return { fresh, current }
    } finally {
      verification.current = null
    }
  }

  const { items = [], next_offset: nextOffset = null } = words.data ?? {}
  const canGoBack = offsets.length > 1
  const pagingBlocked = pending || words.isFetching || words.isError

  function changePage(direction: 'back' | 'next') {
    if (locked.current || pagingBlocked) return
    // Keep a focus target before the results even while rows and controls are unavailable.
    if (direction === 'back' && canGoBack) {
      pageStatus.current?.focus()
      setOffsets((current) =>
        current.at(-1) === offset && current.length > 1 ? current.slice(0, -1) : current,
      )
    } else if (direction === 'next' && nextOffset !== null) {
      pageStatus.current?.focus()
      setOffsets((current) => (current.at(-1) === offset ? [...current, nextOffset] : current))
    }
  }

  return (
    <section className={`${ui.card} ${dictionary.panel}`} aria-labelledby={headingId}>
      <h3 id={headingId} ref={heading} tabIndex={-1}>
        Слова тега «{tag.name}» · {account.login}
      </h3>
      <div className={dictionary.actions} role="group" aria-label="Связь слов с тегом">
        {([true, false] as const).map((value) => (
          <button
            key={String(value)}
            type="button"
            className={ui.button}
            aria-pressed={linked === value}
            disabled={pending}
            onClick={() => {
              if (locked.current || value === linked) return
              setLinked(value)
              setOffsets([0])
              setNotice(undefined)
            }}
          >
            {value ? 'С тегом' : 'Без тега'}
          </button>
        ))}
      </div>
      <form
        className={dictionary.toolbar}
        autoComplete="off"
        spellCheck={false}
        onSubmit={(event) => {
          event.preventDefault()
          if (locked.current) return
          const value = new FormData(event.currentTarget).get('query')
          if (typeof value !== 'string') return
          setQuery(value.trim())
          setOffsets([0])
          setNotice(undefined)
        }}
      >
        <label className={`${ui.field} ${dictionary.search}`}>
          <span className={ui.label}>Поиск по словам и переводам</span>
          <input
            type="search"
            className={ui.input}
            name="query"
            maxLength={200}
            disabled={pending}
          />
        </label>
        <button type="submit" className={ui.button} disabled={pending}>
          Найти
        </button>
      </form>
      {pending && (
        <p role="status" className={rows.notice}>
          Обновляем связь…
        </p>
      )}
      {notice && (
        <p
          role={notice.error ? 'alert' : 'status'}
          className={notice.error ? `${ui.error} ${rows.errorNotice}` : rows.notice}
        >
          {notice.message}
        </p>
      )}
      {tagsError && (
        <div className={dictionary.actions}>
          <p role="alert" className={`${ui.error} ${rows.errorNotice}`}>
            Не удалось обновить список тегов.
          </p>
          <button
            type="button"
            className={ui.button}
            disabled={pending}
            onClick={() => void refreshTags()}
          >
            Повторить загрузку тегов
          </button>
        </div>
      )}
      <p role="status" ref={pageStatus} tabIndex={-1} className={dictionary.pageStatus}>
        {words.isFetching ? 'Загружаем слова…' : `Страница ${offsets.length}`}
      </p>
      {words.isFetching ? null : words.isError ? (
        <div className={dictionary.actions}>
          <p role="alert" className={`${ui.error} ${rows.errorNotice}`}>
            {words.error instanceof ApiError && words.error.status === 404
              ? 'Аккаунт или тег больше недоступны.'
              : errorMessage(words.error)}
          </p>
          <button
            type="button"
            className={ui.button}
            disabled={pending}
            onClick={() => {
              pageStatus.current?.focus()
              void words.refetch()
            }}
          >
            Повторить загрузку слов
          </button>
        </div>
      ) : items.length ? (
        <ul className={dictionary.list} role="list">
          {items.map((word) => (
            <li key={word.id} className={`${ui.card} ${dictionary.row}`}>
              <div className={dictionary.description}>
                <h3 lang="en">{word.headword}</h3>
                <p>{word.translations.join(', ')}</p>
              </div>
              <div className={`${dictionary.actions} ${dictionary.rowActions}`}>
                <button
                  type="button"
                  className={ui.button}
                  aria-label={`${linked ? 'Снять тег' : 'Добавить тег'}: ${word.headword}`}
                  disabled={
                    pending || tagsError || word.tags.some(({ id }) => id === tag.id) !== linked
                  }
                  onClick={() => void changeMembership(word)}
                >
                  {linked ? 'Снять тег' : 'Добавить тег'}
                </button>
              </div>
            </li>
          ))}
        </ul>
      ) : (
        <p className={rows.notice}>Нет подходящих слов.</p>
      )}
      {(canGoBack || nextOffset !== null) && (
        <nav className={rows.pagination} aria-label="Страницы слов тега">
          <button
            type="button"
            className={ui.button}
            disabled={pagingBlocked || !canGoBack}
            onClick={() => changePage('back')}
          >
            Назад
          </button>
          <button
            type="button"
            className={ui.button}
            disabled={pagingBlocked || nextOffset === null}
            onClick={() => changePage('next')}
          >
            Далее
          </button>
        </nav>
      )}
      <div className={rows.actions}>
        <button type="button" className={ui.button} disabled={pending} onClick={close}>
          К списку тегов
        </button>
      </div>
    </section>
  )
}
