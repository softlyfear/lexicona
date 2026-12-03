import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useLayoutEffect, useRef, useState } from 'react'
import { ApiError, api, errorMessage, type AdminUser } from '../api'
import ui from '../components/ui.module.css'
import { adminReadOptions, useAdminScope } from './adminAccess'
import css from './pages.module.css'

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

function resetError(error: unknown) {
  if (!(error instanceof ApiError) || error.status >= 500 || error.status < 400)
    return 'Не удалось подтвердить сброс. Проверьте текущее состояние перед повторным действием.'
  if (error.status === 412)
    return 'Прогресс изменился. Проверьте текущее состояние и подтвердите сброс заново.'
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
  const queryClient = useQueryClient()
  const heading = useRef<HTMLHeadingElement>(null)
  const locked = useRef(false)
  const [pending, setPending] = useState(false)
  const [outcome, setOutcome] = useState<{ kind: 'reset' } | { kind: 'error'; message: string }>()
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

  async function reset() {
    if (
      !snapshot ||
      progress.isFetching ||
      progress.isError ||
      outcome?.kind === 'reset' ||
      locked.current ||
      !scope.current()
    )
      return
    if (
      !window.confirm(
        `Сбросить прогресс слова «${snapshot.headword}» в аккаунте «${account.login}»? Балл, расписание и счётчики повторений будут сброшены. История ответов сохранится.`,
      )
    )
      return

    locked.current = true
    setPending(true)
    setOutcome(undefined)
    try {
      const state = await scope.run(() =>
        api.resetAdminWordProgress(account.id, wordId, snapshot.state.reset_token),
      )
      if (!scope.current()) return
      queryClient.setQueryData(queryKey, { headword: snapshot.headword, state })
      setOutcome({ kind: 'reset' })
    } catch (error) {
      if (!scope.current()) return
      setOutcome({ kind: 'error', message: resetError(error) })
      await progress.refetch()
    } finally {
      locked.current = false
      if (scope.current()) setPending(false)
    }
  }

  const schedule = snapshot?.state.schedule
  return (
    <>
      <h2 ref={heading} tabIndex={-1}>
        Прогресс · {account.login}
      </h2>
      {outcome?.kind === 'reset' && <p role="status">Прогресс сброшен.</p>}
      {outcome?.kind === 'error' && (
        <p className={ui.error} role="alert">
          {outcome.message}
        </p>
      )}
      {progress.isFetching ? (
        <p role="status">Загружаем прогресс…</p>
      ) : progress.isError ? (
        <>
          <p className={ui.error} role="alert">
            {readError(progress.error)}
          </p>
          <div>
            <button type="button" className={ui.button} onClick={() => void progress.refetch()}>
              Повторить загрузку
            </button>
          </div>
        </>
      ) : snapshot ? (
        <>
          <h3 lang="en">{snapshot.headword}</h3>
          <dl>
            <dt>Видимый прогресс</dt>
            <dd>{snapshot.state.progress}%</dd>
            {schedule && (
              <>
                <dt>Ступень</dt>
                <dd>{schedule.stage}</dd>
                <dt>Были повторения</dt>
                <dd>{schedule.has_review ? 'Да' : 'Нет'}</dd>
                <dt>Следующее повторение</dt>
                <dd>
                  <ScheduleTime value={schedule.due_at} />
                </dd>
                <dt>Последнее повторение</dt>
                <dd>
                  <ScheduleTime value={schedule.last_review_at} />
                </dd>
                <dt>Серия успехов</dt>
                <dd>{schedule.success_streak}</dd>
                <dt>Число повторений</dt>
                <dd>{schedule.review_count}</dd>
                <dt>Ошибки по расписанию</dt>
                <dd>{schedule.lapse_count}</dd>
              </>
            )}
          </dl>
          {!schedule && <p>Расписание повторений отсутствует.</p>}
          {pending && <p role="status">Выполняем сброс…</p>}
        </>
      ) : null}
      <div className={css.actions}>
        {snapshot && !progress.isFetching && !progress.isError && outcome?.kind !== 'reset' && (
          <button
            type="button"
            className={ui.danger}
            disabled={pending}
            onClick={() => void reset()}
          >
            Сбросить прогресс
          </button>
        )}
        <button type="button" className={ui.button} disabled={pending} onClick={close}>
          К списку слов
        </button>
      </div>
    </>
  )
}
