import { skipToken, useQuery } from '@tanstack/react-query'
import { useId, useLayoutEffect, useRef, useState, type FormEvent } from 'react'
import { ApiError, api, errorMessage, type AdminTrainingSession, type AdminUser } from '../api'
import ui from '../components/ui.module.css'
import { useAutoDismiss } from '../notices'
import { AdminAccountSelection } from './AdminAccountSelection'
import { adminReadOptions, useAdminScope } from './adminAccess'
import rows from './AdminUsersPage.module.css'
import css from './pages.module.css'

const utcDateTime = new Intl.DateTimeFormat('ru-RU', {
  dateStyle: 'medium',
  timeStyle: 'short',
  timeZone: 'UTC',
})

const modes = new Map([
  ['choice', 'Выбор ответа'],
  ['input', 'Письменный ответ'],
  ['matching', 'Сопоставление пар'],
  ['cards', 'Карточки'],
  ['cloze', 'Слово в примере'],
])
const directions = new Map([
  ['en_ru', 'EN → RU'],
  ['ru_en', 'RU → EN'],
  ['en_en', 'EN → EN'],
])
const purposes = new Map([
  ['scheduled', 'По расписанию'],
  ['free', 'Свободная практика'],
])
const statuses = new Map([
  ['active', 'Активна'],
  ['finished', 'Завершена'],
])

function SessionTime({ value }: { value: string }) {
  return <time dateTime={value}>{utcDateTime.format(new Date(value))} UTC</time>
}

function SessionInfo({ session }: { session: AdminTrainingSession }) {
  return (
    <div className={rows.accountInfo}>
      <p>
        {modes.get(session.mode) ?? 'Неизвестный режим'} ·{' '}
        {directions.get(session.direction) ?? '—'} ·{' '}
        {purposes.get(session.purpose) ?? 'Неизвестная цель'}
      </p>
      <p>
        {session.status === 'active' && session.is_offline && session.offline_retired
          ? 'Заменена на устройстве'
          : (statuses.get(session.status) ?? 'Неизвестный статус')}{' '}
        · {session.is_offline ? 'Офлайн' : 'Онлайн'}
      </p>
      <p>Сессия: {session.id}</p>
      <p>
        Начало: <SessionTime value={session.created_at} />
      </p>
      {session.finished_at && (
        <p>
          Завершение: <SessionTime value={session.finished_at} />
        </p>
      )}
    </div>
  )
}

function Stats({ title, stats }: { title: string; stats: [string, string | number][] }) {
  return (
    <section className={`${ui.card} ${css.stack}`} aria-label={title}>
      <h3>{title}</h3>
      <dl className={css.statsList}>
        {stats.map(([label, value]) => (
          <div className={css.statsRow} key={label}>
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
    </section>
  )
}

function readError(error: unknown) {
  if (error instanceof ApiError && error.status === 404)
    return 'Аккаунт или тренировка больше недоступны.'
  if (error instanceof Error && error.message.startsWith('invalid_admin_training_'))
    return 'Сервер вернул неполные или некорректные данные о тренировках.'
  return errorMessage(error)
}

function finishError(error: unknown) {
  if (error instanceof ApiError) {
    if (error.message === 'offline_session_protected')
      return 'Офлайн-тренировку нельзя завершить из администрирования.'
    if (error.status === 409) return 'Состояние тренировки изменилось.'
    if (error.status === 403 || error.status === 404) return readError(error)
  }
  return 'Не удалось подтвердить завершение. Проверьте текущее состояние тренировки.'
}

function ReadFailure({ error, retry }: { error: unknown; retry: () => void }) {
  return (
    <>
      <p className={`${ui.error} ${rows.errorNotice}`} role="alert">
        {readError(error)}
      </p>
      <div className={rows.actions}>
        <button type="button" className={ui.button} onClick={retry}>
          Повторить загрузку
        </button>
      </div>
    </>
  )
}

function canFinish(session: AdminTrainingSession) {
  return session.status === 'active' && !session.is_offline && session.finished_at === null
}

export function AdminTrainingPage() {
  return (
    <>
      <h1 className={css.title}>Тренировки аккаунтов</h1>
      <AdminAccountSelection area="admin-training">
        {(account) => <AccountTraining account={account} />}
      </AdminAccountSelection>
    </>
  )
}

function AccountTraining({ account }: { account: AdminUser }) {
  const scope = useAdminScope('admin-training')
  const [offsets, setOffsets] = useState([0])
  const [sessionId, setSessionId] = useState<string>()
  const [confirming, setConfirming] = useState(false)
  const [pending, setPending] = useState(false)
  const [notice, setNotice] = useState<{ success: boolean; message: string }>()
  useAutoDismiss(notice?.success ? notice : null, () =>
    setNotice((current) => (current?.success ? undefined : current)),
  )
  const locked = useRef(false)
  const heading = useRef<HTMLHeadingElement>(null)
  const focusHeading = useRef(false)
  const confirmHeading = useRef<HTMLHeadingElement>(null)
  const confirmHeadingId = useId()
  const offset = offsets.at(-1) ?? 0
  const list = useQuery({
    ...adminReadOptions,
    queryKey: [...scope.key, account.id, 'list', offset],
    queryFn: ({ signal }) =>
      scope.run(() => api.listAdminTrainingSessions(account.id, offset, signal), signal),
    refetchOnWindowFocus: false,
  })
  const detail = useQuery({
    ...adminReadOptions,
    queryKey: [...scope.key, account.id, 'detail', sessionId],
    queryFn: sessionId
      ? ({ signal }) =>
          scope.run(() => api.getAdminTrainingSession(account.id, sessionId, signal), signal)
      : skipToken,
    refetchOnWindowFocus: false,
  })

  useLayoutEffect(() => {
    if (confirming) confirmHeading.current?.focus()
  }, [confirming])

  useLayoutEffect(() => {
    if (focusHeading.current) {
      focusHeading.current = false
      heading.current?.focus()
    }
  }, [sessionId, offset])

  function showSession(id?: string) {
    focusHeading.current = true
    setSessionId(id)
    setConfirming(false)
    setNotice(undefined)
  }

  function goToPage(next: number[]) {
    focusHeading.current = true
    setOffsets(next)
  }

  function closeConfirmation() {
    setConfirming(false)
    heading.current?.focus()
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (
      !confirming ||
      locked.current ||
      !scope.current() ||
      !sessionId ||
      !detail.data ||
      detail.isError ||
      detail.isFetching ||
      !canFinish(detail.data.session)
    )
      return
    locked.current = true
    setPending(true)
    setNotice(undefined)
    let response: AdminTrainingSession | undefined
    try {
      response = await scope.run(() => api.finishAdminTrainingSession(account.id, sessionId))
    } catch (error) {
      if (!scope.current()) return
      setNotice({ success: false, message: finishError(error) })
    } finally {
      if (scope.current()) {
        closeConfirmation()
        const [fresh] = await Promise.all([detail.refetch(), list.refetch()])
        if (scope.current()) {
          if (response) {
            const session = fresh.isSuccess ? fresh.data.session : undefined
            const confirmed =
              session?.id === response.id &&
              session.status === 'finished' &&
              !session.is_offline &&
              session.finished_at === response.finished_at
            setNotice(
              confirmed
                ? { success: true, message: 'Тренировка завершена.' }
                : {
                    success: false,
                    message: finishError(new Error('training_finish_unconfirmed')),
                  },
            )
          }
          setPending(false)
        }
      }
      locked.current = false
    }
  }

  const display = detail.isSuccess && !detail.isFetching ? detail.data : undefined
  const next = list.data?.next_offset
  return (
    <>
      <h2 ref={heading} tabIndex={-1}>
        {sessionId ? 'Итоги' : 'Тренировки'} · {account.login}
      </h2>
      {sessionId ? (
        <>
          <div className={rows.actions}>
            <button
              type="button"
              className={ui.button}
              disabled={pending}
              onClick={() => showSession()}
            >
              К списку тренировок
            </button>
          </div>
          {notice && (
            <p
              className={notice.success ? rows.notice : `${ui.error} ${rows.errorNotice}`}
              role={notice.success ? 'status' : 'alert'}
            >
              {notice.message}
            </p>
          )}
          {pending && !notice && (
            <p role="status" className={rows.notice}>
              Завершаем тренировку…
            </p>
          )}
          {detail.isFetching ? (
            <p role="status" className={rows.notice}>
              Загружаем итоги…
            </p>
          ) : detail.isError ? (
            <ReadFailure error={detail.error} retry={() => void detail.refetch()} />
          ) : display ? (
            <>
              <SessionInfo session={display.session} />
              <Stats
                title="Выполнение"
                stats={[
                  ['Всего заданий', display.summary.total],
                  ['Отвечено', display.summary.completion.answered],
                  ['С помощью', display.summary.completion.assisted],
                  ['Пропущено', display.summary.completion.skipped],
                  ['Недоступно', display.summary.completion.unavailable],
                  [
                    display.session.status === 'finished' ? 'Без ответа' : 'Ожидают ответа',
                    display.summary.completion.pending,
                  ],
                ]}
              />
              <Stats
                title="Первые ответы"
                stats={[
                  ['Верно', display.summary.first_attempt.correct],
                  ['Неверно', display.summary.first_attempt.incorrect],
                  ['С помощью', display.summary.first_attempt.assisted],
                  ['Нет данных', display.summary.first_attempt.unknown],
                  ['Без попытки', display.summary.first_attempt.not_attempted],
                  ['Не оценивается', display.summary.first_attempt.not_applicable],
                  [
                    'Точность',
                    display.summary.first_attempt.accuracy_percent === null
                      ? '—'
                      : `${display.summary.first_attempt.accuracy_percent}%`,
                  ],
                ]}
              />
              {canFinish(display.session) &&
                (confirming ? (
                  <form
                    className={`${ui.card} ${css.stack}`}
                    aria-labelledby={confirmHeadingId}
                    onSubmit={(event) => void submit(event)}
                  >
                    <h3 ref={confirmHeading} id={confirmHeadingId} tabIndex={-1}>
                      Завершение тренировки
                    </h3>
                    <p>
                      Завершить сессию «{sessionId}» аккаунта «{account.login}»?
                    </p>
                    <div className={rows.actions}>
                      <button
                        type="submit"
                        className={`${ui.danger} ${rows.dangerAction}`}
                        disabled={pending}
                      >
                        Подтвердить завершение
                      </button>
                      <button
                        type="button"
                        className={ui.button}
                        disabled={pending}
                        onClick={closeConfirmation}
                      >
                        Отмена
                      </button>
                    </div>
                  </form>
                ) : (
                  <div className={rows.actions}>
                    <button
                      type="button"
                      className={`${ui.danger} ${rows.dangerAction}`}
                      disabled={pending}
                      onClick={() => {
                        setNotice(undefined)
                        setConfirming(true)
                      }}
                    >
                      Завершить тренировку
                    </button>
                  </div>
                ))}
            </>
          ) : null}
        </>
      ) : (
        <>
          {list.isFetching ? (
            <p role="status" className={rows.notice}>
              Загружаем тренировки…
            </p>
          ) : list.isError ? (
            <ReadFailure error={list.error} retry={() => void list.refetch()} />
          ) : list.data?.items.length ? (
            <ul className={rows.users} role="list">
              {list.data.items.map((session) => (
                <li className={`${ui.card} ${rows.user}`} key={session.id}>
                  <SessionInfo session={session} />
                  <button
                    type="button"
                    className={ui.button}
                    aria-label={`Итоги: сессия ${session.id}`}
                    onClick={() => showSession(session.id)}
                  >
                    Итоги
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <p className={rows.notice}>
              {offset ? 'На этой странице нет тренировок.' : 'У аккаунта нет тренировок.'}
            </p>
          )}
          {(offsets.length > 1 || typeof next === 'number') && (
            <nav className={rows.pagination} aria-label="Страницы тренировок">
              <button
                type="button"
                className={ui.button}
                disabled={offsets.length === 1}
                onClick={() => goToPage(offsets.slice(0, -1))}
              >
                Назад
              </button>
              <span>Страница {offsets.length}</span>
              <button
                type="button"
                className={ui.button}
                disabled={typeof next !== 'number' || list.isFetching || list.isError}
                onClick={() => {
                  if (typeof next === 'number') goToPage([...offsets, next])
                }}
              >
                Далее
              </button>
            </nav>
          )}
        </>
      )}
    </>
  )
}
