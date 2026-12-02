import { useQuery } from '@tanstack/react-query'
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import {
  ApiError,
  api,
  errorMessage,
  isCurrentApiError,
  type AdminUser,
  type AdminWord,
  type WordInput,
} from '../api'
import { WordForm } from '../components/WordForm'
import ui from '../components/ui.module.css'
import { refreshAdminSession, revokeLocalSession } from '../session'
import { ADMIN_REVALIDATE_MS, isCurrentAdminActor, isOnline, useAdminActor } from './adminAccess'
import rows from './AdminUsersPage.module.css'
import css from './pages.module.css'

// Each mounted view has its own cache keys and completion lifetime. Reads are
// abortable; a sent write may still commit after this view has been discarded.
function useAdminScope() {
  const actor = useAdminActor()
  const { revision, userId, sessionGeneration } = actor
  const scopeId = useId()
  const lifetime = useRef({ active: true, generation: 0 })
  useLayoutEffect(() => {
    const mounted = lifetime.current
    mounted.active = true
    return () => {
      mounted.active = false
      mounted.generation++
    }
  }, [])

  function current(started: number, signal?: AbortSignal) {
    return (
      lifetime.current.active &&
      started === lifetime.current.generation &&
      !signal?.aborted &&
      isOnline() &&
      isCurrentAdminActor(actor)
    )
  }

  async function run<T>(request: () => Promise<T>, signal?: AbortSignal) {
    const started = lifetime.current.generation
    const check = () => {
      if (!current(started, signal)) throw new DOMException('Admin view changed', 'AbortError')
    }
    check()
    try {
      const result = await request()
      check()
      return result
    } catch (error) {
      check()
      if (error instanceof ApiError && isCurrentApiError(error)) {
        if (error.status === 401) revokeLocalSession()
        if (error.status === 403 && error.message === 'admin_required')
          refreshAdminSession(revision, userId, true)
        if (error.status === 403 && error.message === 'csrf_failed')
          refreshAdminSession(revision, userId, false)
      }
      throw error
    }
  }

  return {
    run,
    current: () => current(lifetime.current.generation),
    key: ['admin-words', userId, revision, sessionGeneration, scopeId],
  }
}

const queryOptions = {
  gcTime: 0,
  networkMode: 'always',
  refetchOnReconnect: false,
  retry: false,
} as const

function ReadError({ error, retry }: { error: unknown; retry: () => void }) {
  return (
    <>
      <p className={ui.error} role="alert">
        {error instanceof ApiError && error.status === 404
          ? 'Аккаунт или слово больше недоступны.'
          : errorMessage(error)}
      </p>
      <div>
        <button type="button" className={ui.button} onClick={retry}>
          Повторить
        </button>
      </div>
    </>
  )
}

export function AdminWordsPage() {
  const scope = useAdminScope()
  // Account metadata is also the live access probe, even with no target or while editing.
  const accounts = useQuery({
    ...queryOptions,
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

  return (
    <>
      <h1 className={css.title}>Слова аккаунтов</h1>
      {accounts.isError ? (
        <ReadError error={accounts.error} retry={() => void refetch()} />
      ) : accounts.data ? (
        <AccountSelection accounts={accounts.data} />
      ) : (
        <p role="status">Загружаем аккаунты…</p>
      )}
    </>
  )
}

function AccountSelection({ accounts }: { accounts: AdminUser[] }) {
  const [accountId, setAccountId] = useState('')
  const account = accounts.find(({ id }) => id === accountId)
  return (
    <>
      <label className={ui.field}>
        <span className={ui.label}>Аккаунт</span>
        <select
          className={ui.input}
          value={account?.id ?? ''}
          onChange={(event) => setAccountId(event.target.value)}
        >
          <option value="">Выберите аккаунт</option>
          {accounts.map(({ id, login, display_name, is_blocked }) => (
            <option key={id} value={id}>
              {login}
              {display_name ? ` — ${display_name}` : ''}
              {is_blocked ? ' (вход заблокирован)' : ''}
            </option>
          ))}
        </select>
      </label>
      {account && <AccountWords key={account.id} account={account} />}
    </>
  )
}

type EditorView = { kind: 'new' } | { kind: 'edit' | 'delete'; wordId: string }

function AccountWords({ account }: { account: AdminUser }) {
  const [query, setQuery] = useState('')
  const [offsets, setOffsets] = useState([0])
  const [view, setView] = useState<EditorView>()
  const [notice, setNotice] = useState<WriteOutcome>()
  const offset = offsets.at(-1) ?? 0

  return view ? (
    <AdminWordEditor
      account={account}
      view={view}
      close={() => setView(undefined)}
      reconcile={(result) => {
        setNotice(result)
        setOffsets([0])
        setView(undefined)
      }}
    />
  ) : (
    <>
      <form
        className={css.actions}
        autoComplete="off"
        spellCheck={false}
        onSubmit={(event) => {
          event.preventDefault()
          const value = new FormData(event.currentTarget).get('query')
          if (typeof value !== 'string') return
          setQuery(value.trim())
          setOffsets([0])
        }}
      >
        <label className={ui.field}>
          <span className={ui.label}>Поиск по словам и переводам</span>
          <input
            type="search"
            name="query"
            className={ui.input}
            defaultValue={query}
            maxLength={200}
          />
        </label>
        <button type="submit" className={ui.button}>
          Найти
        </button>
        <button
          type="button"
          className={ui.primary}
          onClick={() => {
            setNotice(undefined)
            setView({ kind: 'new' })
          }}
        >
          Добавить слово
        </button>
      </form>
      {notice === 'uncertain' || notice === 'forbidden' ? (
        <p className={ui.error} role="alert">
          {notice === 'uncertain'
            ? 'Не удалось подтвердить изменение. Проверьте текущее состояние словаря перед повторным действием.'
            : 'Запрос отклонён. Перед повторным действием проверьте состояние словаря.'}
        </p>
      ) : notice ? (
        <p role="status">{notice === 'saved' ? 'Слово сохранено.' : 'Слово удалено.'}</p>
      ) : null}
      <WordResults
        accountId={account.id}
        query={query}
        offset={offset}
        pageNumber={offsets.length}
        previous={() =>
          setOffsets((current) =>
            current.length > 1 && current.at(-1) === offset ? current.slice(0, -1) : current,
          )
        }
        next={(nextOffset) =>
          setOffsets((current) => (current.at(-1) === offset ? [...current, nextOffset] : current))
        }
        open={(kind, wordId) => {
          setNotice(undefined)
          setView({ kind, wordId })
        }}
      />
    </>
  )
}

function WordResults({
  accountId,
  query,
  offset,
  pageNumber,
  previous,
  next,
  open,
}: {
  accountId: string
  query: string
  offset: number
  pageNumber: number
  previous: () => void
  next: (offset: number) => void
  open: (kind: 'edit' | 'delete', wordId: string) => void
}) {
  const scope = useAdminScope()
  const words = useQuery({
    ...queryOptions,
    queryKey: [...scope.key, 'search', accountId, query, offset],
    queryFn: ({ signal }) =>
      scope.run(() => api.searchAdminWords(accountId, { q: query, offset }, signal), signal),
  })
  if (words.isError) return <ReadError error={words.error} retry={() => void words.refetch()} />
  if (!words.data) return <p role="status">Загружаем слова…</p>
  const { items, next_offset: nextOffset } = words.data
  return (
    <>
      {items.length ? (
        <ul className={rows.users} role="list">
          {items.map((word) => (
            <li key={word.id} className={`${ui.card} ${rows.user}`}>
              <div>
                <h2 lang="en">{word.headword}</h2>
                <p>{word.translations.join(', ')}</p>
                <p className={ui.muted}>
                  {[
                    ...(word.is_excluded ? ['Исключено'] : []),
                    ...(word.is_learned ? ['Выучено'] : []),
                    ...word.tags.map(({ name }) => name),
                  ].join(' · ')}
                </p>
              </div>
              <button
                type="button"
                className={ui.button}
                aria-label={`Изменить: ${word.headword}`}
                onClick={() => open('edit', word.id)}
              >
                Изменить
              </button>
              <button
                type="button"
                className={ui.danger}
                aria-label={`Удалить: ${word.headword}`}
                onClick={() => open('delete', word.id)}
              >
                Удалить
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p>Нет подходящих слов.</p>
      )}
      {(pageNumber > 1 || nextOffset !== null) && (
        <nav className={css.actions} aria-label="Страницы словаря">
          <button
            type="button"
            className={ui.button}
            disabled={pageNumber === 1}
            onClick={previous}
          >
            Назад
          </button>
          <span role="status">Страница {pageNumber}</span>
          <button
            type="button"
            className={ui.button}
            disabled={nextOffset === null}
            onClick={() => nextOffset !== null && next(nextOffset)}
          >
            Далее
          </button>
        </nav>
      )}
    </>
  )
}

type WriteOutcome = 'saved' | 'deleted' | 'uncertain' | 'forbidden'

type EditorProps = {
  account: AdminUser
  view: EditorView
  close: () => void
  reconcile: (result: WriteOutcome) => void
}

function AdminWordEditor(props: EditorProps) {
  const [review, setReview] = useState(0)
  return (
    <EditorSnapshot key={review} {...props} reload={() => setReview((current) => current + 1)} />
  )
}

function EditorSnapshot({
  account,
  view,
  close,
  reconcile,
  reload,
}: EditorProps & { reload: () => void }) {
  const scope = useAdminScope()
  const wordId = view.kind === 'new' ? null : view.wordId
  const deleting = view.kind === 'delete'
  const heading = useRef<HTMLHeadingElement>(null)
  useLayoutEffect(() => {
    if (wordId) heading.current?.focus()
  }, [wordId])
  const locked = useRef(false)
  const [pending, setPending] = useState(false)
  const [failure, setFailure] = useState<{ message: string; review: boolean }>()
  const detail = useQuery({
    ...queryOptions,
    queryKey: [...scope.key, 'detail', account.id, wordId],
    queryFn: ({ signal }) => scope.run(() => api.getAdminWord(account.id, wordId!, signal), signal),
    enabled: wordId !== null,
  })
  const tags = useQuery({
    ...queryOptions,
    queryKey: [...scope.key, 'tags', account.id],
    queryFn: ({ signal }) => scope.run(() => api.listAdminTags(account.id, signal), signal),
    enabled: !deleting,
  })
  const snapshot = detail.data

  async function write(word?: WordInput) {
    if (locked.current || failure?.review || !scope.current()) return
    locked.current = true
    setPending(true)
    setFailure(undefined)
    try {
      if (deleting && snapshot) {
        await scope.run(() => api.deleteAdminWord(account.id, snapshot))
      } else if (word && !snapshot && view.kind === 'new') {
        await scope.run(() => api.createAdminWord(account.id, word))
      } else if (word && snapshot) {
        if (!(await saveEdit(snapshot, word))) return
      } else {
        return
      }
      if (scope.current()) reconcile(deleting ? 'deleted' : 'saved')
    } catch (error) {
      if (!scope.current()) return
      if (!(error instanceof ApiError) || error.status >= 500) {
        reconcile('uncertain')
      } else if (
        error.status === 412 ||
        error.status === 428 ||
        error.message === 'invalid_word_precondition'
      ) {
        setFailure({
          message: 'Слово изменилось. Загрузите текущую версию, проверьте её и повторите действие.',
          review: true,
        })
      } else if (error.status === 404) {
        setFailure({ message: 'Аккаунт или слово больше недоступны.', review: true })
      } else if (error.status === 403) {
        reconcile('forbidden')
      } else {
        setFailure({ message: errorMessage(error), review: false })
      }
    } finally {
      locked.current = false
      if (scope.current()) setPending(false)
    }
  }

  async function saveEdit(snapshot: AdminWord, word: WordInput) {
    try {
      await scope.run(() => api.updateAdminWord(account.id, snapshot, word))
    } catch (error) {
      if (!(
        error instanceof ApiError &&
        error.status === 409 &&
        error.message === 'confirm_word_reset'
      ))
        throw error
      if (
        !scope.current() ||
        !window.confirm(
          `Сохранить правку «${snapshot.headword}» в аккаунте «${account.login}»? Прогресс и расписание повторений этого слова будут сброшены.`,
        )
      )
        return false
      await scope.run(() => api.updateAdminWord(account.id, snapshot, word, true))
    }
    return true
  }

  return (
    <>
      <h2 ref={heading} tabIndex={-1}>
        {deleting ? 'Удаление слова' : wordId ? 'Редактирование слова' : 'Новое слово'} ·{' '}
        {account.login}
      </h2>
      {pending && <p role="status">Сохраняем изменение…</p>}
      {detail.isError && wordId ? (
        <ReadError error={detail.error} retry={reload} />
      ) : wordId && !snapshot ? (
        <p role="status">Загружаем слово…</p>
      ) : deleting && snapshot ? (
        <>
          <p>
            Удалить «{snapshot.headword}» из словаря аккаунта «{account.login}»? Восстановить слово
            и его прогресс нельзя.
          </p>
          <p>{snapshot.translations.join(', ')}</p>
          {failure && (
            <p className={ui.error} role="alert">
              {failure.message}
            </p>
          )}
          <div className={css.actions}>
            <button
              type="button"
              className={ui.danger}
              disabled={pending || failure?.review}
              onClick={() => void write()}
            >
              Подтвердить удаление
            </button>
          </div>
        </>
      ) : (
        <WordForm
          manualOnly
          word={snapshot}
          pending={pending || failure?.review === true}
          error={failure?.message ?? null}
          availableTags={tags.data ?? []}
          tagsLoading={tags.isPending}
          tagsError={tags.isError ? errorMessage(tags.error) : null}
          onSubmit={(word) => void write(word)}
          onCancel={close}
        />
      )}
      {failure?.review && (
        <button type="button" className={ui.button} onClick={reload}>
          Загрузить текущую версию без черновика
        </button>
      )}
      {(deleting || (wordId && !snapshot) || failure?.review) && (
        <button type="button" className={ui.button} disabled={pending} onClick={close}>
          К списку слов
        </button>
      )}
    </>
  )
}
