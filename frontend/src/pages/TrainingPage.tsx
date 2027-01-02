import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react'
import {
  DEFAULT_AUTO_CHECK_SECONDS,
  loadStoredTraining,
  scheduleTrainingSave,
  useTrainingSyncError,
} from '../accountPreferences'
import {
  ApiError,
  api,
  errorMessage,
  type CardGrade,
  type Direction,
  type TerminalResult,
  type NewTrainingMode,
  type ResumedItem,
  type ResumedSession,
  type TrainingFilters,
  type TrainingOrder,
  type TrainingPreferences,
  type TrainingPurpose,
  type TrainingSession,
  type TrainingSize,
} from '../api'
import { EditWordButton, TrainingWordEditor } from '../components/TrainingWordEdit'
import { wordEditOutcome } from '../wordEdit'
import { SpeakButton } from '../components/ui'
import ui from '../components/ui.module.css'
import { cancelSpeech, speak, speechEnabled, speechGeneration, useSpeech } from '../speech'
import { MatchingResumePosition, MatchingRun } from './MatchingRun'
import { TrainingSummary } from './TrainingSummary'
import { resumedResult } from './resume'
import experience from './TrainingExperience.module.css'
import css from './pages.module.css'
import { useAutoAdvance } from './useAutoAdvance'
import { getSessionRevision } from '../session'

const MODES: { mode: NewTrainingMode; direction: Direction; label: string }[] = [
  { mode: 'choice', direction: 'en_ru', label: 'Поиск перевода: EN → RU' },
  { mode: 'choice', direction: 'ru_en', label: 'Поиск слова: RU → EN' },
  { mode: 'matching', direction: 'en_ru', label: 'Сопоставление пар: EN → RU' },
  { mode: 'input', direction: 'en_ru', label: 'Написание перевода: EN → RU' },
  { mode: 'input', direction: 'ru_en', label: 'Написание слова: RU → EN' },
]
const SIZES = [5, 10, 20, 30, 50, 75, 100, 125, 150]
const WORD_ORDERS: { value: TrainingOrder; label: string }[] = [
  { value: 'reviewed_desc', label: 'Недавно пройденные слова' },
  { value: 'reviewed_asc', label: 'Давно пройденные слова' },
  { value: 'created_desc', label: 'Недавно добавленные слова' },
  { value: 'created_asc', label: 'Давно добавленные слова' },
  { value: 'progress_asc', label: 'С наименьшим процентом выученности' },
  { value: 'progress_desc', label: 'С наибольшим процентом выученности' },
  { value: 'random', label: 'В случайном порядке' },
]

const CARD_GRADES: { value: CardGrade; label: string }[] = [
  { value: 'again', label: 'Повторить' },
  { value: 'hard', label: 'Трудно' },
  { value: 'good', label: 'Хорошо' },
  { value: 'easy', label: 'Легко' },
]

function resumePosition(session: ResumedSession) {
  if (session.resume_error) return null
  const { items } = session
  if (items.every((item) => item.state === 'done')) return `Заданий пройдено: ${items.length}`
  if (session.mode === 'matching') return <MatchingResumePosition items={items} />
  return `Задание ${items.findIndex((item) => item.state !== 'done') + 1} / ${items.length}`
}

function resumeMode({ mode, direction }: ResumedSession) {
  const modeName = MODES.find((option) => option.mode === mode && option.direction === direction)
  if (modeName) return modeName.label
  const fallbackModes = {
    cards: 'Карточки',
    cloze: 'Заполнение пропусков',
    choice: 'Выбор ответа',
    input: 'Письменное задание',
    matching: 'Сопоставление пар',
  }
  const directionLabel =
    direction === 'en_en' ? 'EN → EN' : direction === 'en_ru' ? 'EN → RU' : 'RU → EN'
  return `${fallbackModes[mode]}: ${directionLabel}`
}

export function TrainingPage({
  userId,
  accountTraining,
  autoAdvance = false,
  autoCheck = false,
  autoCheckSeconds,
  paused = false,
}: {
  userId?: string
  accountTraining?: unknown
  autoAdvance?: boolean
  autoCheck?: boolean
  autoCheckSeconds?: number
  paused?: boolean
} = {}) {
  const { preferences } = useSpeech()
  const queryClient = useQueryClient()
  const latest = useQuery({
    queryKey: ['training', 'latest'],
    queryFn: ({ signal }) => api.latestTraining(signal),
    retry: false,
    gcTime: 0,
    staleTime: 0,
  })
  const [setup, setSetup] = useState(false)
  const active = useRef(true)
  useEffect(() => {
    active.current = true
    return () => {
      active.current = false
      cancelSpeech()
    }
  }, [])
  const [started, setStarted] = useState<{
    session: TrainingSession
    requestedSize: TrainingSize
  } | null>(null)
  const finishRevision = useRef<number | null>(null)
  const finish = useMutation({
    mutationFn: (id: string) => api.finishTraining(id),
    onSuccess: () => {
      // A finish started by the previous account must not clear the next
      // account's resume after this page has unmounted.
      if (!active.current || finishRevision.current !== getSessionRevision()) return
      setStarted(null)
      setSetup(true)
      queryClient.setQueryData(['training', 'latest'], null)
      void queryClient.invalidateQueries({ queryKey: ['words'] })
      void queryClient.invalidateQueries({ queryKey: ['statistics'] })
    },
  })
  if (started) {
    const props = {
      session: started.session,
      requestedSize: started.requestedSize,
      onFinish: () => {
        cancelSpeech()
        finishRevision.current = getSessionRevision()
        finish.mutate(started.session.id)
      },
      finishing: finish.isPending,
      autoAdvance,
      paused,
    }
    return (
      <>
        {finish.isError && (
          <p role="alert" className={ui.error}>
            Не удалось завершить занятие. {errorMessage(finish.error)} Попробуйте ещё раз.
          </p>
        )}
        {finish.isPending && <p role="status">Завершаем занятие…</p>}
        <div inert={finish.isPending}>
          {started.session.mode === 'matching' ? (
            <MatchingRun key={started.session.id} {...props} />
          ) : (
            <Run
              key={started.session.id}
              {...props}
              autoCheck={autoCheck}
              autoCheckSeconds={autoCheckSeconds}
            />
          )}
        </div>
      </>
    )
  }
  if (!setup && latest.isPending) return <p role="status">Загружаем последнее занятие…</p>
  if (!setup && latest.isError)
    return (
      <section className={css.stack}>
        <p role="alert">Не удалось загрузить последнее занятие. {errorMessage(latest.error)}</p>
        <button className={ui.button} onClick={() => void latest.refetch()}>
          Повторить
        </button>
      </section>
    )
  if (!setup && latest.data?.status === 'active') {
    const position = resumePosition(latest.data)
    return (
      <section className={`${ui.card} ${css.stack}`}>
        <h1>Последнее занятие</h1>
        <p>
          <strong>{resumeMode(latest.data)}</strong>
          {position && <span className={ui.muted}> · {position}</span>}
        </p>
        <p>
          {latest.data.resume_error
            ? 'Занятие нельзя продолжить из-за повреждённых данных.'
            : latest.data.mode === 'cards' || latest.data.mode === 'cloze'
              ? 'Этот режим больше недоступен для продолжения.'
              : 'Продолжите занятие или завершите его, чтобы начать новое.'}{' '}
          Завершение сохранит начисленный прогресс.
        </p>
        {finish.isError && (
          <p role="alert">Не удалось завершить занятие. {errorMessage(finish.error)}</p>
        )}
        <div className={css.actions}>
          {!latest.data.resume_error &&
            latest.data.mode !== 'cards' &&
            latest.data.mode !== 'cloze' && (
              <button
                className={ui.primary}
                disabled={finish.isPending}
                onClick={() =>
                  setStarted({
                    session: latest.data!,
                    requestedSize: latest.data!.requested_size ?? latest.data!.items.length,
                  })
                }
              >
                Продолжить
              </button>
            )}
          <button
            className={ui.button}
            disabled={finish.isPending}
            onClick={() => {
              finishRevision.current = getSessionRevision()
              finish.mutate(latest.data!.id)
            }}
          >
            Завершить и начать новое
          </button>
        </div>
        {finish.isPending && <p role="status">Завершаем занятие…</p>}
      </section>
    )
  }
  return (
    <Setup
      userId={userId}
      accountTraining={accountTraining}
      onStart={(session, requestedSize) => {
        if (!active.current) return
        setStarted({ session, requestedSize })
        const promptLanguage = trainingPromptLanguage(session, session.items[0])
        if (
          preferences.autoPrompt &&
          speechEnabled(promptLanguage, preferences) &&
          session.mode !== 'matching' &&
          session.items[0]
        )
          speak(session.items[0].prompt, promptLanguage)
      }}
    />
  )
}

function Setup({
  onStart,
  userId,
  accountTraining,
}: {
  onStart: (session: TrainingSession, requestedSize: TrainingSize) => void
  userId?: string
  accountTraining?: unknown
}) {
  const [draft] = useState(() => loadStoredTraining(userId, accountTraining))
  const [direction, setDirection] = useState<Direction>(draft.training.direction)
  const [mode, setMode] = useState<NewTrainingMode>(draft.training.mode)
  const [purpose, setPurpose] = useState<TrainingPurpose>(draft.training.purpose)
  const [includeNew, setIncludeNew] = useState(draft.training.include_new)
  const [sizeText, setSizeText] = useState(
    draft.training.size === 'all' ? '10' : String(draft.training.size),
  )
  const [sizeMode, setSizeMode] = useState<'number' | 'all'>(
    draft.training.size === 'all' ? 'all' : 'number',
  )
  const [tagIds, setTagIds] = useState<string[]>(draft.training.tag_ids)
  const [minimum, setMinimum] = useState(
    draft.training.progress_min === null ? '' : String(draft.training.progress_min),
  )
  const [maximum, setMaximum] = useState(
    draft.training.progress_max === null ? '' : String(draft.training.progress_max),
  )
  const [order, setOrder] = useState<TrainingOrder>(draft.training.order)
  const [shuffle, setShuffle] = useState(draft.training.shuffle)
  const [includeLearned, setIncludeLearned] = useState(draft.training.include_learned)
  // Opening the page must not upload defaults. A local copy is sent once when the
  // account has no training section yet. The flag stays set until that send starts:
  // StrictMode clears the module timer during its extra effect pass and must schedule it again.
  const scheduledTraining = useRef(JSON.stringify(draft.training))
  const pendingSeed = useRef(draft.source === 'local')
  const syncError = useTrainingSyncError()
  const tags = useQuery({ queryKey: ['tags'], queryFn: api.listTags })
  const selectedTagIds = useMemo(() => {
    if (!tags.data) return tagIds
    const known = new Set(tags.data.map((tag) => tag.id))
    return tagIds.filter((id) => known.has(id))
  }, [tags.data, tagIds])
  const parseBound = (value: string) =>
    value === ''
      ? null
      : /^\d+$/u.test(value) && Number.isSafeInteger(Number(value))
        ? Number(value)
        : undefined
  const min = parseBound(minimum)
  const max = parseBound(maximum)
  const validBounds =
    min !== undefined && max !== undefined && (min === null || max === null || min <= max)
  const size = Number(sizeText)
  const validSize = /^\d+$/u.test(sizeText) && Number.isSafeInteger(size) && size >= 1
  const validSetup = (sizeMode === 'all' || validSize) && validBounds
  const persisted = useMemo(() => {
    if (!userId || !validSetup || min === undefined || max === undefined) return null
    if (sizeMode === 'number' && size > 1_000_000) return null
    if ((min ?? 0) > 1_000_000_000 || (max ?? 0) > 1_000_000_000) return null
    const training: TrainingPreferences = {
      mode,
      direction: direction === 'ru_en' ? 'ru_en' : 'en_ru',
      purpose,
      include_new: includeNew,
      size: sizeMode === 'all' ? 'all' : size,
      tag_ids: [...new Set(selectedTagIds)].sort(),
      progress_min: min,
      progress_max: max,
      order,
      shuffle,
      include_learned: includeLearned,
    }
    return training
  }, [
    userId,
    validSetup,
    min,
    max,
    sizeMode,
    size,
    mode,
    direction,
    purpose,
    includeNew,
    selectedTagIds,
    order,
    shuffle,
    includeLearned,
  ])
  useEffect(() => {
    if (!userId || !persisted) return
    const serialized = JSON.stringify(persisted)
    if (serialized === scheduledTraining.current && !pendingSeed.current) return
    // A change back to the initial draft still has to replace a pending save.
    scheduledTraining.current = serialized
    scheduleTrainingSave(userId, persisted, pendingSeed.current ? 0 : 350, () => {
      pendingSeed.current = false
    })
  }, [userId, persisted])
  const requestedSize = sizeMode === 'all' ? 'all' : size
  const filters: TrainingFilters = {}
  if (selectedTagIds.length || min !== null || max !== null) {
    filters.tag_ids = [...selectedTagIds].sort()
    filters.progress_min = min
    filters.progress_max = max
  }
  if (order !== 'random') filters.order = order
  if (shuffle) filters.shuffle = true
  if (includeLearned) filters.include_learned = true
  const activeFilters = Object.keys(filters).length ? filters : undefined
  const filterSummary: string[] = []
  if (selectedTagIds.length) {
    const tagNames = tags.data
      ?.filter((tag) => selectedTagIds.includes(tag.id))
      .map((tag) => tag.name)
    filterSummary.push(`Теги: ${tagNames?.join(', ') || selectedTagIds.length}`)
  }
  if (minimum || maximum) {
    const bounds = [
      min !== null && min !== undefined ? `от ${min}%` : '',
      max !== null && max !== undefined ? `до ${max}%` : '',
    ]
    filterSummary.push(
      validBounds ? `Прогресс ${bounds.filter(Boolean).join(' ')}` : 'Проверьте границы прогресса',
    )
  }
  if (order !== 'random') {
    const orderLabel = WORD_ORDERS.find((item) => item.value === order)
    if (orderLabel) filterSummary.push(orderLabel.label)
  }
  if (shuffle) filterSummary.push('Перемешивание')
  if (includeLearned) filterSummary.push('С выученными')
  const preview = useQuery({
    queryKey: [
      'training',
      'preview',
      direction,
      requestedSize,
      mode,
      activeFilters,
      purpose,
      includeNew,
    ],
    queryFn: ({ signal }) =>
      api.previewTraining(
        direction,
        requestedSize,
        mode,
        activeFilters,
        purpose,
        includeNew,
        signal,
      ),
    enabled: validSetup,
    retry: false,
    gcTime: 0,
    staleTime: 0,
  })
  const currentPreview =
    validSetup && preview.fetchStatus === 'idle' && !preview.isError ? preview.data : undefined
  const starting = useRef(false)
  const startScope = useRef({ speech: 0, revision: 0 })
  const startErrorRef = useRef<HTMLParagraphElement>(null)
  const start = useMutation({
    mutationFn: ({ requestedSize, seed }: { requestedSize: TrainingSize; seed: string }) => {
      return api.startTraining(
        direction,
        requestedSize,
        mode,
        activeFilters,
        purpose,
        includeNew,
        seed,
      )
    },
    onSuccess: (session, variables) => {
      if (startScope.current.revision !== getSessionRevision()) return
      if (startScope.current.speech === speechGeneration()) {
        onStart(session, variables.requestedSize)
        return
      }
      // The tab was hidden or the session ended while the request was in flight.
      // Do not startle the user later, but do not leave an orphaned server session either.
      void api.finishTraining(session.id).catch(() => undefined)
    },
    onSettled: () => {
      starting.current = false
    },
  })
  useEffect(() => {
    startErrorRef.current?.scrollIntoView?.({ block: 'nearest' })
  }, [start.isError])

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!validSetup || !currentPreview || currentPreview.count === 0 || starting.current) return
    cancelSpeech()
    startScope.current = { speech: speechGeneration(), revision: getSessionRevision() }
    starting.current = true
    start.mutate({ requestedSize, seed: currentPreview.selection_seed })
  }

  return (
    <section className={css.stack}>
      <form className={css.form} onSubmit={submit} noValidate>
        <div className={css.pageHead}>
          <h1 className={css.title}>Тренировка</h1>
          <div className={css.previewControls}>
            <span className={ui.muted} aria-live="polite">
              {!validSetup ? (
                'Проверьте параметры'
              ) : preview.isError ? (
                'Не удалось подсчитать'
              ) : currentPreview ? (
                <>
                  Слов: <strong className={css.previewCount}>{currentPreview.count}</strong>
                </>
              ) : (
                'Подсчёт…'
              )}
            </span>
            {currentPreview?.count === 0 && currentPreview.unavailable_reason && (
              <span className={ui.muted}>
                {errorMessage(new ApiError(409, currentPreview.unavailable_reason))}
              </span>
            )}
            {currentPreview?.count === 0 && !currentPreview.unavailable_reason && (
              <span className={ui.muted}>Нет подходящих слов. Измените параметры занятия.</span>
            )}
            {validSetup && preview.isError && (
              <button type="button" className={ui.button} onClick={() => void preview.refetch()}>
                Повторить подсчёт
              </button>
            )}
            <button
              className={`${ui.primary} ${css.pageAction}`}
              type="submit"
              disabled={start.isPending || !currentPreview || currentPreview.count === 0}
            >
              Начать
            </button>
          </div>
        </div>
        {syncError && (
          <p role="alert" className={ui.error}>
            Не удалось сохранить настройки тренировки для других устройств. На этом устройстве они
            сохранены.
          </p>
        )}
        <div className={`${ui.card} ${css.form}`}>
          <div className={css.group}>
            <h2 className={css.sectionTitle} id="training-purpose-title">
              Тип занятия
            </h2>
            <fieldset
              className={css.choices}
              disabled={start.isPending}
              aria-labelledby="training-purpose-title"
              aria-describedby="training-purpose-hint"
            >
              <label className={css.choice}>
                <input
                  type="radio"
                  name="purpose"
                  checked={purpose === 'free'}
                  onChange={() => {
                    start.reset()
                    setPurpose('free')
                  }}
                />
                Свободная практика
              </label>
              <label className={css.choice}>
                <input
                  type="radio"
                  name="purpose"
                  checked={purpose === 'scheduled'}
                  onChange={() => {
                    start.reset()
                    setPurpose('scheduled')
                  }}
                />
                По расписанию
              </label>
              {purpose === 'scheduled' && (
                <label className={css.choice}>
                  <input
                    type="checkbox"
                    checked={includeNew}
                    onChange={(event) => {
                      start.reset()
                      setIncludeNew(event.target.checked)
                    }}
                  />
                  Включать новые слова
                </label>
              )}
              <p id="training-purpose-hint" className={ui.muted}>
                {purpose === 'scheduled'
                  ? includeNew
                    ? 'Сначала слова с наступившим сроком повторения, в пределах размера занятия. Затем до 10 новых, которые ещё ни разу не повторялись. Ответ назначает следующий срок.'
                    : 'Только слова с наступившим сроком повторения, в пределах размера занятия. Новые слова не добавляются. Ответ назначает следующий срок.'
                  : 'Свободная практика не меняет расписание повторений.'}
              </p>
            </fieldset>
          </div>
          <div className={css.group}>
            <h2 className={css.sectionTitle} id="training-mode-title">
              Режим
            </h2>
            <fieldset
              className={css.choices}
              disabled={start.isPending}
              aria-labelledby="training-mode-title"
            >
              {MODES.map((d) => (
                <label key={`${d.mode}-${d.direction}`} className={css.choice}>
                  <input
                    type="radio"
                    name="direction"
                    checked={mode === d.mode && direction === d.direction}
                    onChange={() => {
                      start.reset()
                      setMode(d.mode)
                      setDirection(d.direction)
                    }}
                  />
                  {d.label}
                </label>
              ))}
            </fieldset>
          </div>
          <div className={css.group}>
            <h2 className={css.sectionTitle} id="training-size-title">
              Слов в занятии
            </h2>
            <fieldset
              className={css.choices}
              disabled={start.isPending}
              aria-labelledby="training-size-title"
            >
              <label className={css.choice}>
                <input
                  type="radio"
                  name="size-mode"
                  checked={sizeMode === 'all'}
                  onChange={() => setSizeMode('all')}
                />
                Все подходящие слова
              </label>
              <label className={css.choice}>
                <input
                  type="radio"
                  name="size-mode"
                  checked={sizeMode === 'number'}
                  onChange={() => setSizeMode('number')}
                />
                Заданное число слов
              </label>
              <div className={css.sizeChoices}>
                {SIZES.map((n) => (
                  <button
                    key={n}
                    type="button"
                    disabled={sizeMode === 'all'}
                    className={
                      sizeMode === 'number' && validSize && n === size ? ui.primary : ui.button
                    }
                    aria-pressed={sizeMode === 'number' && validSize && n === size}
                    onClick={() => setSizeText(String(n))}
                  >
                    {n}
                  </button>
                ))}
              </div>
              <label className={`${ui.field} ${css.trainingSize}`}>
                <span className={ui.label}>Своё число слов</span>
                <input
                  className={ui.input}
                  type="text"
                  inputMode="numeric"
                  value={sizeText}
                  disabled={sizeMode === 'all'}
                  onChange={(event) => setSizeText(event.target.value)}
                  aria-invalid={sizeMode === 'number' && !validSize}
                  aria-describedby="training-size-hint"
                />
              </label>
              <p
                id="training-size-hint"
                className={sizeMode === 'all' || validSize ? ui.muted : ui.error}
              >
                Введите положительное целое число.
              </p>
            </fieldset>
          </div>
          <details className={`${css.group} ${experience.filters}`}>
            <summary className={experience.filterSummary} id="training-filters-title">
              <strong>Фильтры слов ({filterSummary.length})</strong>
              {filterSummary.length > 0 && (
                <span className={ui.muted}>{filterSummary.join(' · ')}</span>
              )}
            </summary>
            <fieldset
              className={css.choices}
              disabled={start.isPending}
              aria-labelledby="training-filters-title"
            >
              <label className={ui.field}>
                <span className={ui.label}>Сначала показывать</span>
                <select
                  className={ui.input}
                  value={order}
                  onChange={(event) => {
                    start.reset()
                    setOrder(event.target.value as TrainingOrder)
                  }}
                >
                  {WORD_ORDERS.map((item) => (
                    <option key={item.value} value={item.value}>
                      {item.label}
                    </option>
                  ))}
                </select>
              </label>
              <div className={css.filterToggles}>
                <button
                  type="button"
                  className={shuffle ? ui.primary : ui.button}
                  aria-pressed={shuffle}
                  onClick={() => {
                    start.reset()
                    setShuffle((value) => !value)
                  }}
                >
                  Перемешать
                </button>
                <button
                  type="button"
                  className={includeLearned ? ui.primary : ui.button}
                  aria-pressed={includeLearned}
                  onClick={() => {
                    start.reset()
                    setIncludeLearned((value) => !value)
                  }}
                >
                  Выученные
                </button>
              </div>
              <p className={ui.label}>Теги:</p>
              {tags.isLoading && (
                <p role="status" className={ui.muted}>
                  Загружаем теги…
                </p>
              )}
              {tags.isError && (
                <p role="alert" className={ui.error}>
                  {errorMessage(tags.error)} Не удалось загрузить теги; можно начать без них.
                </p>
              )}
              {!!tags.data?.length && (
                <div className={css.tagList}>
                  {tags.data.map((tag) => (
                    <label className={css.tag} key={tag.id}>
                      <input
                        type="checkbox"
                        checked={selectedTagIds.includes(tag.id)}
                        disabled={!selectedTagIds.includes(tag.id) && selectedTagIds.length >= 20}
                        onChange={(event) =>
                          setTagIds(
                            event.target.checked
                              ? [...selectedTagIds, tag.id]
                              : selectedTagIds.filter((id) => id !== tag.id),
                          )
                        }
                      />
                      {tag.name}
                    </label>
                  ))}
                </div>
              )}
              <div className={css.trainingBounds}>
                <label className={ui.field}>
                  <span className={ui.label}>Прогресс от, %</span>
                  <input
                    className={ui.input}
                    type="text"
                    inputMode="numeric"
                    value={minimum}
                    onChange={(event) => setMinimum(event.target.value)}
                    aria-invalid={!validBounds}
                    aria-describedby="training-progress-hint"
                  />
                </label>
                <label className={ui.field}>
                  <span className={ui.label}>Прогресс до, %</span>
                  <input
                    className={ui.input}
                    type="text"
                    inputMode="numeric"
                    value={maximum}
                    onChange={(event) => setMaximum(event.target.value)}
                    aria-invalid={!validBounds}
                    aria-describedby="training-progress-hint"
                  />
                </label>
              </div>
              {!validBounds && (
                <p id="training-progress-hint" className={ui.error}>
                  Введите неотрицательные целые числа: от меньшего к большему.
                </p>
              )}
              <div className={css.actions}>
                <button
                  type="button"
                  className={ui.button}
                  onClick={() => {
                    setTagIds([])
                    setMinimum('')
                    setMaximum('')
                    setOrder('random')
                    setShuffle(false)
                    setIncludeLearned(false)
                  }}
                >
                  Очистить фильтры
                </button>
              </div>
            </fieldset>
          </details>
          {start.isError && (
            <p ref={startErrorRef} className={`${ui.error} ${css.startError}`} role="alert">
              {mode !== 'choice' &&
              start.error instanceof ApiError &&
              start.error.message === 'not_enough_words'
                ? 'Добавьте хотя бы одно слово в словарь.'
                : errorMessage(start.error)}{' '}
              <a href="/">Перейти в словарь</a>
            </p>
          )}
        </div>
      </form>
    </section>
  )
}

type Action =
  | { kind: 'choice'; option: number }
  | { kind: 'text'; text: string }
  | { kind: 'verbForms'; pastSimple: string; pastParticiple: string }
  | { kind: 'grade'; grade: CardGrade }
  | { kind: 'reveal' }
  | { kind: 'skip' }

type ReviewedItem = {
  result: TerminalResult | undefined
  revealed: string[] | null
  skippedAfterFeedback?: boolean
}

function resumedReview(item: ResumedItem): ReviewedItem {
  const result = resumedResult(item)
  if (result?.outcome === 'skipped' && result.previous_answer) {
    return { result: result.previous_answer, revealed: null, skippedAfterFeedback: true }
  }
  return {
    result,
    revealed: item.result?.outcome === 'revealed' ? item.result.expected_answers : null,
  }
}

function trainingPromptLanguage(
  session: TrainingSession,
  item: TrainingSession['items'][number] | undefined,
) {
  return session.direction === 'ru_en' && !item?.asks_verb_forms ? 'ru' : 'en'
}

function writtenAnswer(result: TerminalResult | undefined, asksVerbForms: boolean | undefined) {
  const submitted = result && 'submitted_text' in result ? result.submitted_text : ''
  return asksVerbForms ? submitted.split('\n', 2) : [submitted]
}

export function Run({
  session,
  requestedSize,
  onFinish,
  finishing = false,
  autoAdvance = false,
  autoCheck = false,
  autoCheckSeconds = DEFAULT_AUTO_CHECK_SECONDS,
  paused = false,
}: {
  session: TrainingSession
  requestedSize: TrainingSize
  onFinish: () => void
  finishing?: boolean
  autoAdvance?: boolean
  autoCheck?: boolean
  autoCheckSeconds?: number
  paused?: boolean
}) {
  const queryClient = useQueryClient()
  const { preferences } = useSpeech()
  const [refreshedItems, setRefreshedItems] = useState<Record<string, ResumedItem>>({})
  const snapshots = session.items.map((item) => refreshedItems[item.id] ?? (item as ResumedItem))
  const first = snapshots.findIndex((item) => item?.state !== 'done')
  const initialIndex = first < 0 ? session.items.length : first
  const initial = snapshots[initialIndex]
  const initialResult = initial && resumedResult(initial)
  const [index, setIndex] = useState(initialIndex)
  const [historyIndex, setHistoryIndex] = useState<number | null>(null)
  const [history, setHistory] = useState<Record<number, ReviewedItem>>({})
  const [initialText = '', initialParticiple = ''] = writtenAnswer(
    initialResult,
    initial?.asks_verb_forms,
  )
  const [text, setText] = useState(initialText)
  const [participle, setParticiple] = useState(initialParticiple)
  const [liveReveal, setRevealed] = useState<string[] | null>(
    initial?.result?.outcome === 'revealed' ? initial.result.expected_answers : null,
  )
  const [attempt, setAttempt] = useState<TerminalResult | null>(initialResult ?? null)
  const [hintError, setHintError] = useState('')
  const [hintPending, setHintPending] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editNote, setEditNote] = useState('')
  const [transcriptions, setTranscriptions] = useState<Record<string, string | null>>({})
  const [autoCandidate, setAutoCandidate] = useState<string | null>(null)
  const advancedItem = useRef<string | null>(null)
  const skippedAttempt = useRef<TerminalResult | null>(null)
  const active = useRef(true)
  const speechRequest = useRef<{ generation: number; revision: number } | null>(null)
  const [nextPending, setNextPending] = useState(false)
  const locked = useRef(false)
  const answerInput = useRef<HTMLInputElement>(null)
  const choiceOptions = useRef<HTMLDivElement>(null)
  const retryFocus = useRef<HTMLElement | null>(null)
  const liveItem = snapshots[index]
  const revisionArgs: [number?] =
    liveItem?.snapshot_revision === undefined ? [] : [liveItem.snapshot_revision]
  const browsing = historyIndex !== null
  const liveAsksVerbForms = liveItem?.asks_verb_forms ?? false
  const done = index >= session.items.length
  const canRetry = attempt?.outcome === 'answered' && 'correct' in attempt && !attempt.correct
  const objectiveReveal = session.mode !== 'cards' && liveReveal !== null
  const itemKey = liveItem ? `${session.id}:${liveItem.id}` : null
  const { cancel: cancelAuto, pending: autoPending } = useAutoAdvance(
    itemKey && autoCandidate === itemKey ? itemKey : null,
    autoAdvance,
    browsing || paused || finishing || editingId !== null,
    next,
  )
  const action = useMutation({
    mutationFn: (value: Action) => {
      switch (value.kind) {
        case 'choice':
          return api.answer(liveItem.id, value.option, ...revisionArgs)
        case 'text':
          return api.answerText(liveItem.id, value.text, ...revisionArgs)
        case 'verbForms':
          return api.answerVerbForms(
            liveItem.id,
            value.pastSimple,
            value.pastParticiple,
            ...revisionArgs,
          )
        case 'grade':
          return api.answerCard(liveItem.id, value.grade)
        case 'reveal':
          return session.mode === 'cards'
            ? api.revealCard(liveItem.id)
            : api.revealAnswer(liveItem.id, ...revisionArgs)
        case 'skip':
          return api.skipItem(liveItem.id, ...revisionArgs)
      }
    },
    onSuccess: (data) => {
      if (!active.current || speechRequest.current?.revision !== getSessionRevision()) return
      if (data.outcome === 'revealed') {
        setRevealed(data.expected_answers)
        if (session.mode !== 'cards') setAttempt(null)
        locked.current = false
        return
      }
      if (data.outcome === 'answered' && 'submitted_text' in data) {
        const [answer = '', second = ''] = writtenAnswer(data, liveAsksVerbForms)
        setText(answer)
        setParticiple(second)
      }
      if (
        (session.mode === 'input' || session.mode === 'cloze') &&
        (data.outcome === 'assisted' ||
          (data.outcome === 'answered' && 'correct' in data && data.correct)) &&
        'expected_answers' in data
      ) {
        const language = session.direction === 'en_ru' ? 'ru' : 'en'
        const request = speechRequest.current
        if (
          active.current &&
          request?.revision === getSessionRevision() &&
          request.generation === speechGeneration() &&
          speechEnabled(language)
        )
          speak(data.expected_answers.join(', '), language)
      }
      if (data.outcome === 'skipped')
        skippedAttempt.current = data.previous_answer ?? (canRetry ? attempt : null)
      setAttempt(data)
      setAutoCandidate(
        autoAdvance && !canRetry && data.outcome === 'answered' && 'correct' in data && data.correct
          ? itemKey
          : null,
      )
      if (data.outcome === 'answered' && 'correct' in data && !data.correct) {
        locked.current = false
      }
    },
    onError: () => {
      locked.current = false
    },
  })

  useEffect(() => {
    active.current = true
    // Disabling the submitted control can drop focus to the body; focusing another
    // control while the request runs is an intentional move and must take priority.
    function movedFocus(event: FocusEvent) {
      if (event.target !== document.body && event.target !== retryFocus.current)
        retryFocus.current = null
    }
    document.addEventListener('focusin', movedFocus)
    return () => {
      active.current = false
      document.removeEventListener('focusin', movedFocus)
      cancelSpeech()
      void queryClient.invalidateQueries({ queryKey: ['words'] })
    }
  }, [queryClient])

  const busy = action.isPending || nextPending
  const disabled = browsing || busy || hintPending || objectiveReveal || (!!attempt && !canRetry)

  useEffect(() => {
    if (action.isPending) return
    const target = retryFocus.current
    retryFocus.current = null
    if (
      target?.isConnected &&
      (canRetry || action.isError) &&
      !disabled &&
      !paused &&
      !finishing &&
      !editingId &&
      speechRequest.current?.revision === getSessionRevision() &&
      document.activeElement === document.body
    ) {
      target.focus()
    }
  }, [action.isPending, action.isError, canRetry, disabled, editingId, finishing, paused])

  const typedSinceHint = useRef(false)
  const [composing, setComposing] = useState(false)
  const submittedText =
    attempt?.outcome === 'answered' && 'submitted_text' in attempt ? attempt.submitted_text : null
  const emptyAnswer =
    /^\s*\.?\s*$/u.test(text) || (liveAsksVerbForms && /^\s*\.?\s*$/u.test(participle))

  function perform(value: Action) {
    if (
      browsing ||
      paused ||
      finishing ||
      locked.current ||
      objectiveReveal ||
      (attempt && !canRetry)
    )
      return
    const focused = document.activeElement
    const input = answerInput.current
    retryFocus.current = null
    if (
      (value.kind === 'text' || value.kind === 'verbForms') &&
      input &&
      (focused === input ||
        (focused instanceof HTMLInputElement && focused.form === input.form) ||
        (focused instanceof HTMLButtonElement &&
          focused.type === 'submit' &&
          focused.form === input.form))
    ) {
      retryFocus.current = focused instanceof HTMLInputElement ? focused : input
    } else if (
      value.kind === 'choice' &&
      focused instanceof HTMLButtonElement &&
      focused.classList.contains(css.optionHit) &&
      choiceOptions.current?.contains(focused)
    ) {
      retryFocus.current = focused
    }
    typedSinceHint.current = false
    setHintError('')
    cancelSpeech()
    if (value.kind === 'choice' && session.mode === 'choice') {
      const spoken = liveItem.options[value.option]
      const answerLanguage = session.direction === 'en_ru' ? 'ru' : 'en'
      if (spoken && speechEnabled(answerLanguage)) speak(spoken, answerLanguage)
    }
    locked.current = true
    speechRequest.current = { generation: speechGeneration(), revision: getSessionRevision() }
    action.mutate(value)
  }

  const performRef = useRef(perform)
  useEffect(() => {
    performRef.current = perform
  })

  useEffect(() => {
    if (!autoCheck || (session.mode !== 'input' && session.mode !== 'cloze')) return
    if (disabled || paused || finishing || liveReveal || editingId) return
    const enteredText = liveAsksVerbForms ? `${text}\n${participle}` : text
    if (!typedSinceHint.current || composing || enteredText === submittedText || emptyAnswer) return
    const timer = window.setTimeout(() => {
      if (locked.current || !typedSinceHint.current) return
      typedSinceHint.current = false
      performRef.current(
        liveAsksVerbForms
          ? { kind: 'verbForms', pastSimple: text, pastParticiple: participle }
          : { kind: 'text', text },
      )
    }, autoCheckSeconds * 1000)
    return () => window.clearTimeout(timer)
  }, [
    liveAsksVerbForms,
    autoCheck,
    autoCheckSeconds,
    composing,
    disabled,
    editingId,
    emptyAnswer,
    finishing,
    paused,
    participle,
    liveReveal,
    session.mode,
    submittedText,
    text,
  ])

  async function next() {
    if (
      !itemKey ||
      browsing ||
      advancedItem.current === itemKey ||
      (!attempt && !liveReveal) ||
      busy ||
      (canRetry && locked.current) ||
      paused ||
      finishing ||
      editingId
    )
      return
    advancedItem.current = itemKey
    let review: ReviewedItem = skippedAttempt.current
      ? { result: skippedAttempt.current, revealed: liveReveal, skippedAfterFeedback: true }
      : { result: attempt ?? undefined, revealed: liveReveal }
    if (canRetry || (!attempt && liveReveal)) {
      locked.current = true
      setNextPending(true)
      const revision = getSessionRevision()
      try {
        const closed = await api.skipItem(liveItem.id, ...revisionArgs)
        if (!active.current || revision !== getSessionRevision()) return
        review =
          closed.outcome === 'skipped'
            ? {
                ...review,
                result: closed.previous_answer ?? review.result,
                skippedAfterFeedback: true,
              }
            : { result: closed, revealed: null }
      } catch (error) {
        if (active.current && revision === getSessionRevision()) {
          advancedItem.current = null
          locked.current = false
          setHintError(errorMessage(error))
        }
        return
      } finally {
        if (active.current) setNextPending(false)
      }
    }
    cancelAuto()
    setAutoCandidate(null)
    cancelSpeech()
    const following = snapshots.findIndex(
      (candidate, position) => position > index && candidate?.state !== 'done',
    )
    const nextIndex = following < 0 ? session.items.length : following
    const nextItem = snapshots[nextIndex]
    const promptLanguage = trainingPromptLanguage(session, nextItem)
    if (preferences.autoPrompt && speechEnabled(promptLanguage, preferences) && nextItem)
      speak(nextItem.prompt, promptLanguage)
    locked.current = false
    setHintError('')
    action.reset()
    typedSinceHint.current = false
    const snapshot = snapshots[nextIndex]
    const nextResult = snapshot && resumedResult(snapshot)
    const [answer = '', second = ''] = writtenAnswer(nextResult, nextItem?.asks_verb_forms)
    setText(answer)
    setParticiple(second)
    setRevealed(snapshot?.result?.outcome === 'revealed' ? snapshot.result.expected_answers : null)
    setAttempt(nextResult ?? null)
    skippedAttempt.current = null
    setEditNote('')
    setHistory((previous) => ({ ...previous, [index]: review }))
    setIndex(nextIndex)
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (composing || emptyAnswer) return
    perform(
      liveAsksVerbForms
        ? { kind: 'verbForms', pastSimple: text, pastParticiple: participle }
        : { kind: 'text', text },
    )
  }

  async function hint() {
    if (paused || finishing || locked.current || disabled) return
    // The next reveal is not user input: auto-check waits for a new keystroke.
    typedSinceHint.current = false
    setHintError('')
    setHintPending(true)
    locked.current = true
    const revision = getSessionRevision()
    const current = () => active.current && revision === getSessionRevision()
    try {
      const revealed = await api.letterHint(liveItem.id, text, ...revisionArgs)
      if (!current()) return
      setText(revealed.text)
      if (revealed.complete) {
        setHintPending(false)
        locked.current = false
        performRef.current({ kind: 'text', text: revealed.text })
        return
      }
    } catch (error) {
      if (!current()) return
      setHintError(errorMessage(error))
    }
    setHintPending(false)
    locked.current = false
  }

  useEffect(() => {
    if (browsing || paused || done || session.mode !== 'choice') return
    function onKey(event: KeyboardEvent) {
      if (finishing || editingId || event.repeat) return
      if (
        event.target instanceof HTMLElement &&
        (event.target.closest('input, textarea, select, [contenteditable]') ||
          (event.target.closest('button, a[href]') && (event.key === 'Enter' || event.key === ' ')))
      )
        return
      const n = Number(event.key)
      if ((!attempt || canRetry) && /^[1-6]$/.test(event.key) && n <= liveItem.options.length)
        perform({ kind: 'choice', option: n - 1 })
      else if (
        attempt &&
        !canRetry &&
        !autoPending &&
        (event.key === 'Enter' || event.key === ' ')
      ) {
        event.preventDefault()
        next()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  })

  const visibleIndex = historyIndex ?? index
  const navigationBlocked = busy || hintPending || paused || finishing || editingId !== null
  function browse(offset: number) {
    const destination = visibleIndex + offset
    if (
      navigationBlocked ||
      (locked.current && (!attempt || canRetry)) ||
      destination < 0 ||
      destination > index
    )
      return
    cancelAuto()
    setAutoCandidate(null)
    cancelSpeech()
    // Reviewing the previous answer must not submit an already typed draft on return.
    typedSinceHint.current = false
    setComposing(false)
    setHistoryIndex(destination === index ? null : destination)
  }
  const snapshot = snapshots[visibleIndex]
  const reviewed = browsing
    ? (history[visibleIndex] ?? (snapshot && resumedReview(snapshot)))
    : undefined
  function renderFrame(exercise: ReactNode) {
    return (
      <section className={css.stack}>
        {(session.mode === 'choice' || session.mode === 'input') && (
          <nav className={css.trainingActions} aria-label="Ответы занятия">
            <button
              type="button"
              className={`${ui.button} ${navigationBlocked || visibleIndex === 0 ? ui.muted : ''}`}
              aria-disabled={navigationBlocked || visibleIndex === 0}
              onClick={() => browse(-1)}
            >
              Назад
            </button>
            <button
              type="button"
              className={`${ui.button} ${navigationBlocked || !browsing ? ui.muted : ''}`}
              aria-disabled={navigationBlocked || !browsing}
              onClick={() => browse(1)}
            >
              Вперёд
            </button>
          </nav>
        )}
        {done && (
          // Keep the summary mounted so returning to it does not refetch.
          <div hidden={browsing}>
            <TrainingSummary sessionId={session.id} onFinish={onFinish} finishing={finishing} />
          </div>
        )}
        {exercise}
      </section>
    )
  }

  const item = snapshots[visibleIndex]
  if (!item) return renderFrame(null)
  const skippedWithPrevious =
    !browsing && attempt?.outcome === 'skipped' ? attempt.previous_answer : undefined
  const result = reviewed ? reviewed.result : (skippedWithPrevious ?? attempt ?? undefined)
  const revealed = reviewed ? reviewed.revealed : liveReveal
  const incorrectForms = result && 'incorrect_forms' in result ? result.incorrect_forms : undefined
  const asksVerbForms = item.asks_verb_forms ?? false
  const [reviewText = '', reviewParticiple = ''] = writtenAnswer(result, asksVerbForms)
  const promptLang = trainingPromptLanguage(session, item)
  const shownTranscription =
    item.id in transcriptions ? transcriptions[item.id] : item.transcription
  const answerLang = session.direction === 'en_ru' ? 'ru' : 'en'
  const cardAnswer =
    result?.outcome === 'unavailable'
      ? null
      : (revealed ??
        (result?.outcome === 'answered' && 'grade' in result ? result.expected_answers : null))
  let objectiveAnswer: string[] | null = null
  if (session.mode !== 'cards') {
    if (!result) objectiveAnswer = revealed
    else if (result.outcome === 'assisted') objectiveAnswer = result.expected_answers
    else if (result.outcome === 'skipped' && result.expected_answers?.length)
      objectiveAnswer = result.expected_answers
    else if (
      result.outcome === 'answered' &&
      'correct' in result &&
      (result.correct || browsing || !!skippedWithPrevious)
    ) {
      if ('expected_answers' in result) objectiveAnswer = result.expected_answers
      else if ('correct_option' in result) {
        const option = item.options[result.correct_option]
        if (option !== undefined) objectiveAnswer = [option]
      }
    }
  }
  let label = ''
  if (result) {
    if (result.outcome === 'unavailable') {
      if (result.reason === 'word_deleted') label = 'Задание недоступно: слово удалено'
      else if (asksVerbForms)
        label = 'Задание недоступно: изменились данные слова или его статус в обучении'
      else label = 'Задание недоступно: слово больше не в обучении'
    } else if (result.outcome === 'skipped') label = 'Пропущено'
    else if (result.outcome === 'assisted') label = 'С помощью'
    else if ('grade' in result)
      label = CARD_GRADES.find((option) => option.value === result.grade)?.label ?? ''
    else label = result.correct ? 'Верно' : 'Неверно'
  }
  const writtenExercise = session.mode === 'input' || session.mode === 'cloze'
  const choiceExercise = session.mode === 'choice'
  const visibleAnswer =
    session.mode !== 'cards' && session.mode !== 'choice' ? objectiveAnswer : null
  const answerOnlyWritten = writtenExercise && !!visibleAnswer?.length && (browsing || !canRetry)
  const showResultStatus =
    !!result &&
    (session.mode === 'cards' ||
      result.outcome === 'unavailable' ||
      (writtenExercise && !answerOnlyWritten))
  const showSkippedAfterFeedback =
    browsing && !!reviewed?.skippedAfterFeedback && !choiceExercise && !answerOnlyWritten
  const showIncorrectForms = !!incorrectForms?.length && !answerOnlyWritten
  const showAnswer = !!visibleAnswer?.length
  const feedbackVisible =
    showResultStatus || showSkippedAfterFeedback || canRetry || showIncorrectForms || showAnswer
  const reviewHasSubmitted = !!reviewText || (asksVerbForms && !!reviewParticiple)
  const reviewShowsAnswer = browsing && !reviewHasSubmitted && showAnswer
  const reviewAnswerText = asksVerbForms
    ? (visibleAnswer?.[0] ?? '')
    : (visibleAnswer?.join(', ') ?? '')
  const reviewAnswerParticiple = asksVerbForms ? (visibleAnswer?.[1] ?? '') : ''

  return renderFrame(
    <>
      <div className={css.sessionBar}>
        <span className={ui.muted} aria-live="polite">
          {browsing && 'Просмотр · '}
          {visibleIndex + 1} / {session.items.length}
        </span>
        {!browsing && (
          <button
            className={ui.button}
            onClick={() => {
              cancelAuto()
              cancelSpeech()
              onFinish()
            }}
            disabled={busy || hintPending || editingId !== null}
          >
            Завершить
          </button>
        )}
      </div>
      {requestedSize === 'all' && (
        <p className={ui.muted}>Все подходящие слова: {session.items.length}</p>
      )}
      {typeof requestedSize === 'number' && session.items.length < requestedSize && (
        <p className={ui.muted}>
          Доступно {session.items.length} из {requestedSize} запрошенных слов
        </p>
      )}
      {editingId ? (
        <TrainingWordEditor
          wordId={editingId}
          item={
            (session.mode === 'choice' || session.mode === 'input') &&
            (!attempt || canRetry) &&
            !liveReveal
              ? item
              : undefined
          }
          onClose={() => setEditingId(null)}
          onSaved={(before, saved, refreshed) => {
            if (refreshed) {
              setRefreshedItems((current) => ({ ...current, [item.id]: refreshed }))
              const changed = (refreshed.snapshot_revision ?? 0) !== (item.snapshot_revision ?? 0)
              const refreshedAttempt = resumedResult(refreshed)
              setAttempt(refreshedAttempt ?? null)
              if (changed) setRevealed(null)
              const [submitted = '', submittedParticiple = ''] = writtenAnswer(
                attempt ?? undefined,
                item.asks_verb_forms,
              )
              if (changed || (text === submitted && participle === submittedParticiple)) {
                const [answer = '', second = ''] = writtenAnswer(
                  refreshedAttempt,
                  refreshed.asks_verb_forms,
                )
                setText(answer)
                setParticiple(second)
              }
              setComposing(false)
              setEditNote('')
              setHintError('')
              setAutoCandidate(null)
              typedSinceHint.current = false
              locked.current = false
              action.reset()
              setEditingId(null)
              return
            }
            const outcome = wordEditOutcome(session, before, saved)
            if (outcome.transcription !== undefined)
              setTranscriptions((current) => ({
                ...current,
                [item.id]: outcome.transcription ?? null,
              }))
            setEditNote(outcome.note)
            setEditingId(null)
          }}
        />
      ) : (
        <>
          <div
            className={`${ui.card} ${css.question} ${session.mode === 'cards' && cardAnswer ? css.cardRevealed : ''}`}
          >
            <div className={css.questionBody}>
              <span className={css.promptLine} lang={promptLang}>
                <span
                  className={`${css.prompt} ${session.mode === 'cloze' ? css.examplePrompt : ''}`}
                >
                  {item.prompt}
                </span>
                {shownTranscription && (
                  <span className={css.transcription}>{shownTranscription}</span>
                )}
              </span>
              {!browsing && (
                <SpeakButton text={item.prompt} lang={promptLang === 'en' ? 'en-US' : 'ru-RU'} />
              )}
              {session.mode === 'cards' && cardAnswer && (
                <div className={css.cardAnswer} role="group" aria-label="Ответ карточки">
                  <span className={ui.label}>Ответ</span>
                  <div className={css.cardAnswerValue}>
                    <span className={css.prompt} lang={answerLang}>
                      {cardAnswer.join(', ')}
                    </span>
                    <SpeakButton
                      text={cardAnswer.join(', ')}
                      lang={answerLang === 'en' ? 'en-US' : 'ru-RU'}
                    />
                  </div>
                </div>
              )}
            </div>
            {!browsing && item.word_id && (
              <EditWordButton
                name={item.prompt}
                disabled={busy || hintPending}
                onEdit={() => {
                  cancelAuto()
                  cancelSpeech()
                  setEditingId(item.word_id ?? null)
                }}
              />
            )}
          </div>
          {!browsing && editNote && <p className={ui.muted}>{editNote}</p>}
          {feedbackVisible && (
            <div className={`${css.stack} ${experience.exerciseFeedback}`} role="status">
              {result && showResultStatus && (
                <div className={css.feedback}>
                  <span
                    className={
                      result.outcome === 'answered' && 'correct' in result
                        ? result.correct
                          ? css.good
                          : css.bad
                        : undefined
                    }
                  >
                    {label} ({result.delta > 0 ? '+' : ''}
                    {result.delta})
                  </span>
                </div>
              )}
              {showSkippedAfterFeedback && <p>Пропущено</p>}
              {!browsing && canRetry && <p>Попробуйте ещё раз. Повторного штрафа не будет.</p>}
              {showIncorrectForms && (
                <p>
                  Проверьте:{' '}
                  {incorrectForms
                    ?.map((form) => (form === 'past_simple' ? 'Past Simple' : 'Past Participle'))
                    .join(', ')}
                </p>
              )}
              {showAnswer && (
                <p className={css.answerText} role="group" aria-label="Ответ">
                  <span className={css.answerLabel}>Ответ: </span>
                  {asksVerbForms ? (
                    <>
                      Past Simple: <span lang="en">{visibleAnswer?.[0]}</span> · Past Participle:{' '}
                      <span lang="en">{visibleAnswer?.[1]}</span>
                    </>
                  ) : (
                    <span lang={answerLang}>{visibleAnswer?.join(', ')}</span>
                  )}
                </p>
              )}
            </div>
          )}
          {session.mode === 'choice' && (
            <div
              ref={choiceOptions}
              className={css.options}
              role="group"
              aria-label="Варианты ответа"
              key={item.id}
            >
              {item.options.map((option, i) => {
                let state = ''
                if (
                  result &&
                  (browsing || !canRetry) &&
                  result.outcome !== 'skipped' &&
                  'correct_option' in result &&
                  i === result.correct_option
                )
                  state = css.right
                else if (
                  result?.outcome === 'answered' &&
                  'chosen_option' in result &&
                  i === result.chosen_option
                )
                  state = css.wrong
                return (
                  <div key={i} className={`${css.optionRow} ${state}`}>
                    <button
                      type="button"
                      className={css.optionHit}
                      onClick={() => perform({ kind: 'choice', option: i })}
                      disabled={disabled}
                      lang={answerLang}
                      autoFocus={!browsing && i === 0}
                    >
                      {option}
                    </button>
                    <span className={css.optionKey} aria-hidden="true">
                      {i + 1}
                    </span>
                    <span className={css.optionCluster}>
                      <span className={css.optionText} aria-hidden="true">
                        {option}
                      </span>
                      {!browsing && (
                        <SpeakButton
                          className={css.optionSpeak}
                          text={option}
                          lang={answerLang === 'en' ? 'en-US' : 'ru-RU'}
                          aria-label={`Произнести вариант ${i + 1}`}
                        />
                      )}
                    </span>
                  </div>
                )
              })}
            </div>
          )}
          {(session.mode === 'input' || session.mode === 'cloze') && (
            <form key={item.id} className={css.form} onSubmit={submit}>
              <label className={ui.field}>
                <span className={ui.label}>
                  {asksVerbForms
                    ? 'Past Simple'
                    : session.mode === 'cloze'
                      ? 'Введите пропущенное выражение'
                      : browsing
                        ? reviewShowsAnswer
                          ? 'Ответ'
                          : 'Ваш ответ'
                        : session.direction === 'en_ru'
                          ? 'Введите перевод'
                          : 'Введите слово'}
                </span>
                <input
                  ref={answerInput}
                  className={ui.input}
                  type="text"
                  lang={answerLang}
                  value={browsing ? (reviewShowsAnswer ? reviewAnswerText : reviewText) : text}
                  onChange={(event) => {
                    typedSinceHint.current = true
                    setHintError('')
                    setText(event.target.value)
                  }}
                  onCompositionStart={() => setComposing(true)}
                  onCompositionEnd={() => setComposing(false)}
                  maxLength={asksVerbForms ? 99 : 200}
                  disabled={disabled}
                  autoComplete="off"
                  autoFocus={!browsing}
                />
              </label>
              {asksVerbForms && (
                <label className={ui.field}>
                  <span className={ui.label}>Past Participle</span>
                  <input
                    className={ui.input}
                    type="text"
                    lang="en"
                    value={
                      browsing
                        ? reviewShowsAnswer
                          ? reviewAnswerParticiple
                          : reviewParticiple
                        : participle
                    }
                    onChange={(event) => {
                      typedSinceHint.current = true
                      setHintError('')
                      setParticiple(event.target.value)
                    }}
                    onCompositionStart={() => setComposing(true)}
                    onCompositionEnd={() => setComposing(false)}
                    maxLength={99}
                    disabled={disabled}
                    autoComplete="off"
                  />
                </label>
              )}
              {!browsing && (
                <div className={css.trainingActions}>
                  <button className={ui.primary} type="submit" disabled={disabled || emptyAnswer}>
                    Проверить
                  </button>
                  {!asksVerbForms && (
                    <button
                      type="button"
                      className={ui.button}
                      onClick={() => void hint()}
                      disabled={disabled}
                      title="Открывает одну букву. Ответ, полностью раскрытый подсказками, не даёт баллов."
                    >
                      Подсказка
                    </button>
                  )}
                </div>
              )}
            </form>
          )}
          {session.mode === 'cards' && cardAnswer && (
            <div className={css.stack}>
              <fieldset className={css.choices}>
                <legend className={ui.label}>Как вы запомнили?</legend>
                <div className={css.actions}>
                  {CARD_GRADES.map((option) => (
                    <button
                      key={option.value}
                      type="button"
                      className={ui.button}
                      onClick={() => perform({ kind: 'grade', grade: option.value })}
                      disabled={disabled}
                    >
                      {option.label}
                    </button>
                  ))}
                </div>
              </fieldset>
            </div>
          )}
          {!browsing && (
            <div className={css.trainingActions}>
              {(session.mode !== 'cards' || !cardAnswer) && (
                <button
                  type="button"
                  className={ui.button}
                  onClick={() => perform({ kind: 'reveal' })}
                  disabled={disabled}
                >
                  Показать ответ
                </button>
              )}
              <button
                type="button"
                className={ui.button}
                onClick={() => perform({ kind: 'skip' })}
                disabled={disabled}
              >
                Пропустить
              </button>
              {(result || revealed) && !autoPending && (
                <button
                  type="button"
                  className={canRetry ? ui.button : ui.primary}
                  onClick={() => void next()}
                  disabled={busy || hintPending}
                  autoFocus={!canRetry}
                >
                  Далее
                </button>
              )}
            </div>
          )}
          {!browsing && action.isError && (
            <p className={ui.error} role="alert">
              {errorMessage(action.error)}{' '}
              {!(action.error instanceof ApiError && action.error.message === 'PROGRESS_CHANGED') &&
                'Попробуйте ещё раз.'}
            </p>
          )}
          {!browsing && hintError && (
            <p className={ui.error} role="alert">
              {hintError} Попробуйте ещё раз.
            </p>
          )}
        </>
      )}
    </>,
  )
}
