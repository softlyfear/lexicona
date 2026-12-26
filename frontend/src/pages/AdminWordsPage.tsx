import { useQuery } from '@tanstack/react-query'
import { useLayoutEffect, useRef, useState } from 'react'
import {
  ApiError,
  api,
  errorMessage,
  type AdminUser,
  type AdminWord,
  type AdminWordState,
  type WordInput,
} from '../api'
import { useConfirmAction } from '../components/confirmDialogStore'
import { WordForm } from '../components/WordForm'
import ui from '../components/ui.module.css'
import { confirmDraftLeave } from '../drafts'
import { useAutoDismiss } from '../notices'
import { AdminAccountSelection, AdminDraftGuard } from './AdminAccountSelection'
import dictionary from './AdminDictionary.module.css'
import { AdminWordProgressPanel } from './AdminWordProgressPanel'
import { adminReadOptions, useAdminScope } from './adminAccess'
import rows from './AdminUsersPage.module.css'
import css from './pages.module.css'

function ReadError({ error, retry }: { error: unknown; retry: () => void }) {
  return (
    <>
      <p className={`${ui.error} ${rows.errorNotice}`} role="alert">
        {error instanceof ApiError && error.status === 404
          ? 'Аккаунт или слово больше недоступны.'
          : errorMessage(error)}
      </p>
      <div className={rows.actions}>
        <button type="button" className={ui.button} onClick={retry}>
          Повторить
        </button>
      </div>
    </>
  )
}

export function AdminWordsPage() {
  return (
    <>
      <h1 className={css.title}>Слова аккаунтов</h1>
      <AdminAccountSelection area="admin-words">
        {(account) => <AccountWords account={account} />}
      </AdminAccountSelection>
    </>
  )
}

type EditorView = { kind: 'new' } | { kind: 'edit' | 'delete'; wordId: string }

function AccountWords({ account }: { account: AdminUser }) {
  const [query, setQuery] = useState('')
  const [offsets, setOffsets] = useState([0])
  const [view, setView] = useState<EditorView | { kind: 'progress'; wordId: string }>()
  const [notice, setNotice] = useState<WriteOutcome>()
  const offset = offsets.at(-1) ?? 0
  useAutoDismiss(notice === 'saved' || notice === 'deleted' ? notice : null, () =>
    setNotice(undefined),
  )

  if (view?.kind === 'progress')
    return (
      <AdminWordProgressPanel
        key={view.wordId}
        account={account}
        wordId={view.wordId}
        close={() => setView(undefined)}
      />
    )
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
        className={dictionary.toolbar}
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
        <label className={`${ui.field} ${dictionary.search}`}>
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
        <p className={`${ui.error} ${rows.errorNotice}`} role="alert">
          {notice === 'uncertain'
            ? 'Не удалось подтвердить изменение. Проверьте текущее состояние словаря перед повторным действием.'
            : 'Запрос отклонён. Перед повторным действием проверьте состояние словаря.'}
        </p>
      ) : notice ? (
        <p role="status" className={rows.notice}>
          {notice === 'saved' ? 'Слово сохранено.' : 'Слово удалено.'}
        </p>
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
  open: (kind: 'edit' | 'delete' | 'progress', wordId: string) => void
}) {
  const scope = useAdminScope('admin-words')
  const words = useQuery({
    ...adminReadOptions,
    queryKey: [...scope.key, 'search', accountId, query, offset],
    queryFn: ({ signal }) =>
      scope.run(() => api.searchAdminWords(accountId, { q: query, offset }, signal), signal),
  })
  if (words.isError) return <ReadError error={words.error} retry={() => void words.refetch()} />
  if (!words.data)
    return (
      <p role="status" className={rows.notice}>
        Загружаем слова…
      </p>
    )
  const { items, next_offset: nextOffset } = words.data
  return (
    <>
      {items.length ? (
        <ul className={dictionary.list} role="list">
          {items.map((word) => (
            <li key={word.id} className={`${ui.card} ${dictionary.row}`}>
              <div className={dictionary.description}>
                <h2 lang="en">{word.headword}</h2>
                <p>{word.translations.join(', ')}</p>
                {(word.is_excluded || word.is_learned || word.tags.length > 0) && (
                  <p className={ui.muted}>
                    {[
                      ...(word.is_excluded ? ['Исключено'] : []),
                      ...(word.is_learned ? ['Выучено'] : []),
                      ...word.tags.map(({ name }) => name),
                    ].join(' · ')}
                  </p>
                )}
              </div>
              <div className={`${dictionary.actions} ${dictionary.rowActions}`}>
                <button
                  type="button"
                  className={ui.button}
                  aria-label={`Прогресс: ${word.headword}`}
                  onClick={() => open('progress', word.id)}
                >
                  Прогресс
                </button>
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
                  className={`${ui.danger} ${rows.dangerAction}`}
                  aria-label={`Удалить: ${word.headword}`}
                  onClick={() => open('delete', word.id)}
                >
                  Удалить
                </button>
              </div>
            </li>
          ))}
        </ul>
      ) : (
        <p className={rows.notice}>Нет подходящих слов.</p>
      )}
      {(pageNumber > 1 || nextOffset !== null) && (
        <nav className={rows.pagination} aria-label="Страницы словаря">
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
  const scope = useAdminScope('admin-words')
  const confirmAction = useConfirmAction()
  const wordId = view.kind === 'new' ? null : view.wordId
  const deleting = view.kind === 'delete'
  const heading = useRef<HTMLHeadingElement>(null)
  useLayoutEffect(() => {
    if (wordId) heading.current?.focus()
  }, [wordId])
  const locked = useRef(false)
  const [pending, setPending] = useState(false)
  const [failure, setFailure] = useState<{ message: string; review: boolean }>()
  const [contentDirty, setContentDirty] = useState(false)
  const [stateDraft, setStateDraft] = useState<AdminWordState>()
  const [stateNotice, setStateNotice] = useState<{ message: string; error: boolean }>()
  useAutoDismiss(stateNotice?.error === false ? stateNotice : null, () =>
    setStateNotice((current) => (current?.error === false ? undefined : current)),
  )
  const detailKey = [...scope.key, 'detail', account.id, wordId]
  const detail = useQuery({
    ...adminReadOptions,
    queryKey: detailKey,
    queryFn: ({ signal }) => scope.run(() => api.getAdminWord(account.id, wordId!, signal), signal),
    enabled: wordId !== null,
  })
  const tags = useQuery({
    ...adminReadOptions,
    queryKey: [...scope.key, 'tags', account.id],
    queryFn: ({ signal }) => scope.run(() => api.listAdminTags(account.id, signal), signal),
    enabled: !deleting,
  })
  const snapshot = detail.data
  const state = stateDraft ?? snapshot
  const stateChanged =
    snapshot &&
    state &&
    (state.is_learned !== snapshot.is_learned || state.is_excluded !== snapshot.is_excluded)
  const needsFreshDetail = Boolean(wordId && snapshot && detail.isError)

  async function readCurrent(expectedToken: string) {
    setStateDraft(undefined)
    const fresh = await detail.refetch()
    if (!scope.current() || !fresh.isSuccess) return undefined
    if (fresh.data.edit_token !== expectedToken) {
      setFailure({
        message: 'Содержимое слова изменилось. Загрузите текущую версию без черновика.',
        review: true,
      })
      return undefined
    }
    return fresh.data
  }

  function changeState(flag: keyof AdminWordState, checked: boolean) {
    if (!state || locked.current || failure?.review || !scope.current()) return
    setStateNotice(undefined)
    setStateDraft({ is_learned: state.is_learned, is_excluded: state.is_excluded, [flag]: checked })
  }

  async function saveState() {
    if (
      !snapshot ||
      !state ||
      !stateChanged ||
      detail.isError ||
      detail.isFetching ||
      locked.current ||
      failure?.review ||
      !scope.current()
    )
      return
    locked.current = true
    setPending(true)
    setStateNotice(undefined)
    const unconfirmed = 'Не удалось подтвердить изменение статуса. Проверьте текущий статус.'
    try {
      const saved = await scope.run(() => api.updateAdminWordState(account.id, snapshot, state))
      if (!scope.current()) return
      const fresh = await readCurrent(snapshot.edit_token)
      if (!scope.current()) return
      const confirmed =
        fresh?.id === snapshot.id &&
        fresh.is_learned === saved.is_learned &&
        fresh.is_excluded === saved.is_excluded
      setStateNotice(
        confirmed
          ? { message: 'Статус обучения сохранён.', error: false }
          : { message: unconfirmed, error: true },
      )
    } catch (error) {
      if (!scope.current()) return
      if (error instanceof ApiError && error.status === 403) {
        reconcile('forbidden')
        return
      }
      const uncertain = !(error instanceof ApiError) || error.status < 400 || error.status >= 500
      const stale =
        error instanceof ApiError &&
        (error.status === 412 ||
          error.status === 428 ||
          error.message === 'invalid_word_precondition')
      setStateNotice({
        message: uncertain
          ? unconfirmed
          : stale
            ? 'Слово или статус изменились. Проверьте текущий статус.'
            : error instanceof ApiError && error.status === 404
              ? 'Аккаунт или слово больше недоступны.'
              : errorMessage(error),
        error: true,
      })
      if (uncertain || stale || (error instanceof ApiError && error.status === 404)) {
        await readCurrent(snapshot.edit_token)
      }
    } finally {
      locked.current = false
      if (scope.current()) setPending(false)
    }
  }

  async function write(word?: WordInput) {
    if (
      locked.current ||
      detail.isError ||
      detail.isFetching ||
      failure?.review ||
      (word && stateChanged) ||
      !scope.current()
    )
      return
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
      if (!scope.current()) return false
      const confirmed = await confirmAction({
        title: `Сохранить правку «${snapshot.headword}»?`,
        message: `В аккаунте «${account.login}» прогресс и расписание повторений этого слова будут сброшены.`,
        confirmLabel: 'Сохранить',
        tone: 'danger',
      })
      if (!confirmed || !scope.current()) return false
      await scope.run(() => api.updateAdminWord(account.id, snapshot, word, true))
    }
    return true
  }

  return (
    <>
      <AdminDraftGuard dirty={contentDirty || Boolean(stateChanged)} />
      <h2 ref={heading} tabIndex={-1}>
        {deleting ? 'Удаление слова' : wordId ? 'Редактирование слова' : 'Новое слово'} ·{' '}
        {account.login}
      </h2>
      {pending && (
        <p role="status" className={rows.notice}>
          Сохраняем изменение…
        </p>
      )}
      {detail.isError && wordId && !snapshot ? (
        <ReadError error={detail.error} retry={reload} />
      ) : wordId && !snapshot ? (
        <p role="status" className={rows.notice}>
          Загружаем слово…
        </p>
      ) : deleting && snapshot ? (
        <>
          <p>
            Удалить «{snapshot.headword}» из словаря аккаунта «{account.login}»? Восстановить слово
            и его прогресс нельзя.
          </p>
          <p>{snapshot.translations.join(', ')}</p>
          {failure && (
            <p className={`${ui.error} ${rows.errorNotice}`} role="alert">
              {failure.message}
            </p>
          )}
          <div className={rows.actions}>
            <button
              type="button"
              className={`${ui.danger} ${rows.dangerAction}`}
              disabled={pending || detail.isFetching || needsFreshDetail || failure?.review}
              onClick={() => void write()}
            >
              Подтвердить удаление
            </button>
          </div>
        </>
      ) : (
        <>
          <WordForm
            manualOnly
            word={snapshot}
            pending={pending || detail.isFetching || needsFreshDetail || failure?.review === true}
            saveBlocked={stateChanged}
            error={failure?.message ?? null}
            availableTags={tags.data ?? []}
            tagsLoading={tags.isPending}
            tagsError={tags.isError ? errorMessage(tags.error) : null}
            onDirtyChange={setContentDirty}
            onSubmit={(word) => void write(word)}
            onCancel={() => {
              if (!stateChanged) {
                close()
                return
              }
              void confirmDraftLeave().then((leave) => {
                if (leave) close()
              })
            }}
          />
          {stateChanged && !pending && !failure?.review && (
            <p className={rows.notice} role="status">
              Чтобы сохранить слово, сначала сохраните статус обучения или верните прежние значения.
            </p>
          )}
          {view.kind === 'edit' && snapshot && state && (
            <form
              aria-label="Статус обучения"
              className={`${ui.card} ${css.form}`}
              onSubmit={(event) => {
                event.preventDefault()
                void saveState()
              }}
            >
              <p>
                «<span lang="en">{snapshot.headword}</span>» · {account.login}
              </p>
              <fieldset
                className={rows.wordState}
                disabled={pending || detail.isFetching || needsFreshDetail || failure?.review}
              >
                <legend>Статус обучения</legend>
                <label className={rows.preferenceToggle}>
                  <input
                    type="checkbox"
                    checked={state.is_learned}
                    onChange={(event) => changeState('is_learned', event.target.checked)}
                  />
                  Выучено
                </label>
                <label className={rows.preferenceToggle}>
                  <input
                    type="checkbox"
                    checked={state.is_excluded}
                    onChange={(event) => changeState('is_excluded', event.target.checked)}
                  />
                  Исключено из обучения
                </label>
                <div>
                  <button type="submit" className={ui.primary} disabled={!stateChanged}>
                    Сохранить статус обучения
                  </button>
                </div>
              </fieldset>
            </form>
          )}
        </>
      )}
      {snapshot && needsFreshDetail && (
        <ReadError
          error={detail.error}
          retry={() => {
            if (!locked.current && !detail.isFetching && scope.current())
              void readCurrent(snapshot.edit_token)
          }}
        />
      )}
      {stateNotice && (
        <p
          role={stateNotice.error ? 'alert' : 'status'}
          className={stateNotice.error ? `${ui.error} ${rows.errorNotice}` : rows.notice}
        >
          {stateNotice.message}
        </p>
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
