import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useLayoutEffect, useRef, useState } from 'react'
import { ApiError, api, errorMessage, type AdminUser } from '../api'
import { useConfirmAction } from '../components/confirmDialogStore'
import ui from '../components/ui.module.css'
import { useAutoDismiss } from '../notices'
import { AdminDraftGuard } from './AdminAccountSelection'
import dictionary from './AdminDictionary.module.css'
import { adminReadOptions, useAdminScope } from './adminAccess'
import rows from './AdminUsersPage.module.css'

const utcDateTime = new Intl.DateTimeFormat('ru-RU', {
  dateStyle: 'medium',
  timeStyle: 'short',
  timeZone: 'UTC',
})

function ScheduleTime({ value }: { value: string | null }) {
  if (!value) return '—'
  return <time dateTime={value}>{utcDateTime.format(new Date(value))} UTC</time>
}

function readError(error: unknown) {
  return error instanceof ApiError && error.status === 404
    ? 'Аккаунт или слово больше недоступны.'
    : errorMessage(error)
}

function writeError(error: unknown, resetting: boolean) {
  if (!(error instanceof ApiError) || error.status >= 500 || error.status < 400)
    return `Не удалось подтвердить ${resetting ? 'сброс' : 'сохранение прогресса'}. Проверьте текущее состояние перед повторным действием.`
  if (error.status === 412)
    return resetting
      ? 'Прогресс изменился. Проверьте текущее состояние и подтвердите сброс заново.'
      : 'Прогресс изменился. Проверьте текущее значение и заново внесите правку.'
  return readError(error)
}

export function AdminWordProgressPanel({
  account,
  wordId,
  close,
}: {
  account: AdminUser
  wordId: string
  close: () => void
}) {
  const scope = useAdminScope('admin-words')
  const confirmAction = useConfirmAction(wordId)
  const queryClient = useQueryClient()
  const heading = useRef<HTMLHeadingElement>(null)
  const locked = useRef(false)
  const [pending, setPending] = useState<'save' | 'reset'>()
  const [outcome, setOutcome] = useState<
    { kind: 'reset' | 'saved' } | { kind: 'error'; message: string }
  >()
  const [hiddenOutcome, setHiddenOutcome] = useState<typeof outcome>()
  const successNoticeVisible = outcome !== hiddenOutcome
  useAutoDismiss(outcome?.kind === 'error' ? null : outcome, () => setHiddenOutcome(outcome))
  const [draft, setDraft] = useState<{ token: string; value: string }>()
  useLayoutEffect(() => heading.current?.focus(), [])

  const queryKey = [...scope.key, 'progress', account.id, wordId]
  const progress = useQuery({
    ...adminReadOptions,
    queryKey,
    refetchOnWindowFocus: false,
    queryFn: async ({ signal }) => {
      // Read the label after the token so a newer semantic edit cannot make it
      // possible to reset a word different from the one reviewed.
      const state = await scope.run(
        () => api.getAdminWordProgress(account.id, wordId, signal),
        signal,
      )
      const { headword } = await scope.run(
        () => api.getAdminWord(account.id, wordId, signal),
        signal,
      )
      return { headword, state }
    },
  })
  const snapshot = progress.data
  const value =
    draft && draft.token === snapshot?.state.reset_token
      ? draft.value
      : String(snapshot?.state.progress ?? '')
  const scoreChanged = Boolean(snapshot && value !== String(snapshot.state.progress))

  async function write(kind: 'save' | 'reset') {
    if (
      !snapshot ||
      progress.isFetching ||
      progress.isError ||
      (kind === 'reset' && outcome?.kind === 'reset') ||
      locked.current ||
      !scope.current()
    )
      return
    const resetting = kind === 'reset'
    const score = Number(value)
    if (!resetting) {
      if (!/^\d+$/.test(value) || !Number.isInteger(score) || score > 100) {
        setOutcome({ kind: 'error', message: 'Введите целое число от 0 до 100.' })
        return
      }
      if (score === snapshot.state.progress) return
    } else {
      const confirmed = await confirmAction({
        title: `Сбросить прогресс слова «${snapshot.headword}»?`,
        message: `В аккаунте «${account.login}» балл, расписание и счётчики повторений будут сброшены. История ответов сохранится.`,
        confirmLabel: 'Сбросить',
        tone: 'danger',
      })
      if (!confirmed || locked.current || !scope.current()) return
    }

    locked.current = true
    setPending(kind)
    setOutcome(undefined)
    if (!resetting) heading.current?.focus()
    try {
      const state = await scope.run(() =>
        resetting
          ? api.resetAdminWordProgress(account.id, wordId, snapshot.state.reset_token)
          : api.updateAdminWordProgress(account.id, wordId, snapshot.state, score),
      )
      if (!scope.current()) return
      setDraft(undefined)
      if (resetting) {
        queryClient.setQueryData(queryKey, { headword: snapshot.headword, state })
        setOutcome({ kind: 'reset' })
      } else {
        const fresh = await progress.refetch()
        if (!scope.current()) return
        setOutcome(
          fresh.isSuccess &&
            fresh.data.state.progress === score &&
            fresh.data.state.reset_token === state.reset_token
            ? { kind: 'saved' }
            : {
                kind: 'error',
                message: 'Не удалось подтвердить сохранение прогресса. Проверьте текущее значение.',
              },
        )
      }
    } catch (error) {
      if (!scope.current()) return
      setDraft(undefined)
      setOutcome({ kind: 'error', message: writeError(error, resetting) })
      await progress.refetch()
    } finally {
      locked.current = false
      if (scope.current()) setPending(undefined)
    }
  }

  const schedule = snapshot?.state.schedule
  return (
    <>
      <AdminDraftGuard dirty={scoreChanged} />
      <h2 ref={heading} tabIndex={-1}>
        Прогресс · {account.login}
      </h2>
      {outcome?.kind === 'reset' && successNoticeVisible && (
        <p role="status" className={rows.notice}>
          Прогресс сброшен.
        </p>
      )}
      {outcome?.kind === 'saved' && successNoticeVisible && (
        <p role="status" className={rows.notice}>
          Прогресс сохранён.
        </p>
      )}
      {outcome?.kind === 'error' && (
        <p className={`${ui.error} ${rows.errorNotice}`} role="alert">
          {outcome.message}
        </p>
      )}
      {progress.isFetching ? (
        <p role="status" className={rows.notice}>
          Загружаем прогресс…
        </p>
      ) : progress.isError ? (
        <>
          <p className={`${ui.error} ${rows.errorNotice}`} role="alert">
            {readError(progress.error)}
          </p>
          <div className={rows.actions}>
            <button type="button" className={ui.button} onClick={() => void progress.refetch()}>
              Повторить загрузку
            </button>
          </div>
        </>
      ) : snapshot ? (
        <section className={`${ui.card} ${dictionary.panel}`} aria-label="Прогресс слова">
          <h3 lang="en">{snapshot.headword}</h3>
          <p>
            Видимый прогресс: <strong>{snapshot.state.progress}%</strong>
          </p>
          <form
            aria-label="Изменение видимого прогресса"
            className={dictionary.toolbar}
            autoComplete="off"
            noValidate
            onSubmit={(event) => {
              event.preventDefault()
              void write('save')
            }}
          >
            <label className={`${ui.field} ${dictionary.score}`}>
              <span className={ui.label}>Новый балл (0–100)</span>
              <input
                type="number"
                min={0}
                max={100}
                step={1}
                className={ui.input}
                value={value}
                disabled={Boolean(pending)}
                onChange={(event) => {
                  setDraft({ token: snapshot.state.reset_token, value: event.target.value })
                  if (outcome?.kind !== 'reset') setOutcome(undefined)
                }}
              />
            </label>
            <button
              type="submit"
              className={ui.primary}
              disabled={Boolean(pending) || !scoreChanged}
            >
              Сохранить балл
            </button>
          </form>
          {schedule ? (
            <dl className={dictionary.schedule}>
              <div>
                <dt>Ступень</dt>
                <dd>{schedule.stage}</dd>
              </div>
              <div>
                <dt>Были повторения</dt>
                <dd>{schedule.has_review ? 'Да' : 'Нет'}</dd>
              </div>
              <div>
                <dt>Следующее повторение</dt>
                <dd>
                  <ScheduleTime value={schedule.due_at} />
                </dd>
              </div>
              <div>
                <dt>Последнее повторение</dt>
                <dd>
                  <ScheduleTime value={schedule.last_review_at} />
                </dd>
              </div>
              <div>
                <dt>Серия успехов</dt>
                <dd>{schedule.success_streak}</dd>
              </div>
              <div>
                <dt>Число повторений</dt>
                <dd>{schedule.review_count}</dd>
              </div>
              <div>
                <dt>Ошибки по расписанию</dt>
                <dd>{schedule.lapse_count}</dd>
              </div>
            </dl>
          ) : (
            <p>Расписание повторений отсутствует.</p>
          )}
          {pending && (
            <p role="status" className={rows.notice}>
              {pending === 'reset' ? 'Выполняем сброс…' : 'Сохраняем балл…'}
            </p>
          )}
        </section>
      ) : null}
      <div className={rows.actions}>
        {snapshot && !progress.isFetching && !progress.isError && outcome?.kind !== 'reset' && (
          <button
            type="button"
            className={`${ui.danger} ${rows.dangerAction}`}
            disabled={Boolean(pending)}
            onClick={() => void write('reset')}
          >
            Сбросить прогресс
          </button>
        )}
        <button type="button" className={ui.button} disabled={Boolean(pending)} onClick={close}>
          К списку слов
        </button>
      </div>
    </>
  )
}
