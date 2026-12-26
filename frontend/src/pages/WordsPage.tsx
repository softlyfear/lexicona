import { useIsMutating, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useLocation, useSearchParams } from 'react-router'
import {
  api,
  errorMessage,
  getApiSessionGeneration,
  type BulkWordAction,
  type Word,
  type WordInput,
  type WordSort,
  type WordTrainingFilter,
} from '../api'
import { useConfirmAction } from '../components/confirmDialogStore'
import { WordForm } from '../components/WordForm'
import { confirmDraftLeave, setDraftDirty } from '../drafts'
import { useAutoDismiss } from '../notices'
import { ProgressBar, SpeakButton } from '../components/ui'
import ui from '../components/ui.module.css'
import { cancelSpeech } from '../speech'
import { isWordEditConflict, verbFormsSequence, verbFormsSpeech } from '../wordEdit'
import { readWordFilters, writeWordFilters } from '../wordFilters'
import { translationSpeechParts } from '../wordSpeech'
import css from './pages.module.css'
import { WordReview } from './WordReview'

type Editing = { kind: 'new' } | { kind: 'edit'; word: Word }

const BULK_LIMIT = 500
const BULK_ACTIONS: { action: BulkWordAction; text: string; label?: string }[] = [
  { action: 'learned', text: 'В выученные' },
  { action: 'exclude', text: 'Исключить', label: 'Исключить из обучения' },
  { action: 'delete', text: 'Удалить' },
]

const SORT_OPTIONS: { value: WordSort; label: string }[] = [
  { value: 'created_desc', label: 'Сначала новые' },
  { value: 'created_asc', label: 'Сначала старые' },
  { value: 'headword_asc', label: 'Слово: А–Я' },
  { value: 'headword_desc', label: 'Слово: Я–А' },
  { value: 'progress_asc', label: 'Прогресс: по возрастанию' },
  { value: 'progress_desc', label: 'Прогресс: по убыванию' },
]
const TRAINING_OPTIONS: { value: WordTrainingFilter; label: string }[] = [
  { value: 'active', label: 'В обучении' },
  { value: 'excluded', label: 'Исключённые' },
  { value: 'learned', label: 'Выученные' },
  { value: 'all', label: 'Все слова' },
]

export function WordsPage({
  userId,
  paused = false,
  reviewModeEnabled = false,
}: {
  userId: string
  paused?: boolean
  reviewModeEnabled?: boolean
}) {
  const queryClient = useQueryClient()
  const location = useLocation()
  const confirmAction = useConfirmAction(location.key)
  const [searchParams, setSearchParams] = useSearchParams()
  const [stored, setStored] = useState(() => readWordFilters(userId))
  const [settled, setSettled] = useState(false)
  const [storedUserId, setStoredUserId] = useState(userId)
  if (storedUserId !== userId) {
    setStoredUserId(userId)
    setStored(readWordFilters(userId))
    setSettled(false)
  }
  const search = searchParams.get('q') ?? ''
  const specifiesSort = searchParams.has('sort')
  const specifiesTraining = searchParams.has('training')
  const specifiesTags = searchParams.has('tag_id')
  const urlSort = SORT_OPTIONS.find((option) => option.value === searchParams.get('sort'))?.value
  const sort =
    urlSort ?? (specifiesSort || settled ? 'created_desc' : (stored?.sort ?? 'created_desc'))
  const urlTraining = TRAINING_OPTIONS.find(
    (option) => option.value === searchParams.get('training'),
  )?.value
  const training =
    urlTraining ?? (specifiesTraining || settled ? 'active' : (stored?.training ?? 'active'))
  const query = useDeferredValue(search.trim())
  const urlTagKey = [...new Set(searchParams.getAll('tag_id'))].sort().join('\0')
  const tagIds = useMemo(() => {
    if (specifiesTags || settled) return urlTagKey ? urlTagKey.split('\0') : []
    return stored?.tagIds ?? []
  }, [settled, specifiesTags, stored, urlTagKey])
  const [editing, setEditing] = useState<Editing | null>(null)
  const [draftDirty, setDraftDirtyState] = useState(false)
  const editGeneration = useRef(0)
  const [editingLocationKey, setEditingLocationKey] = useState(location.key)
  // A link can navigate to the same URL. Drafts belong to the previous visit,
  // not to the dictionary location reached by that navigation.
  if (editingLocationKey !== location.key) {
    setEditingLocationKey(location.key)
    setEditing(null)
  }
  const pageRef = useRef<HTMLElement>(null)
  useLayoutEffect(() => {
    const page = pageRef.current
    const main = page?.closest('main')
    if (main) main.scrollTop = 0
    const viewport = window.visualViewport
    if (!editing || !page || !viewport) return

    // Some mobile keyboards shrink only the visual viewport, not the app shell.
    const fitVisibleViewport = () => {
      const bottom = viewport.offsetTop + viewport.height
      if (viewport.scale !== 1 || viewport.height === 0 || bottom >= window.innerHeight - 1) {
        page.style.removeProperty('--word-editor-visible-height')
        return
      }
      const visibleHeight = Math.max(0, bottom - page.getBoundingClientRect().top)
      page.style.setProperty('--word-editor-visible-height', `${visibleHeight}px`)
    }

    fitVisibleViewport()
    viewport.addEventListener('resize', fitVisibleViewport)
    viewport.addEventListener('scroll', fitVisibleViewport)
    window.addEventListener('resize', fitVisibleViewport)
    return () => {
      viewport.removeEventListener('resize', fitVisibleViewport)
      viewport.removeEventListener('scroll', fitVisibleViewport)
      window.removeEventListener('resize', fitVisibleViewport)
      page.style.removeProperty('--word-editor-visible-height')
    }
  }, [editing])
  const urlReflectsFilters =
    (specifiesSort || sort === 'created_desc') &&
    (specifiesTraining || training === 'active') &&
    (specifiesTags || tagIds.length === 0)
  if (!settled && urlReflectsFilters) setSettled(true)

  useEffect(() => {
    writeWordFilters(userId, { sort, training, tagIds })
    if (settled || urlReflectsFilters) return
    setSearchParams(
      (current) => {
        const result = new URLSearchParams(current)
        if (!current.has('sort') && sort !== 'created_desc') result.set('sort', sort)
        if (!current.has('training') && training !== 'active') result.set('training', training)
        if (!current.has('tag_id')) for (const id of tagIds) result.append('tag_id', id)
        return result
      },
      { replace: true },
    )
  }, [setSearchParams, settled, sort, tagIds, training, urlReflectsFilters, userId])

  const sessionGeneration = getApiSessionGeneration()
  const visitKey = JSON.stringify([
    userId,
    sessionGeneration,
    location.key,
    search,
    sort,
    training,
    tagIds,
  ])
  const [visit, setVisit] = useState({ key: visitKey })
  const [selected, setSelected] = useState<Set<string> | null>(null)
  const [reviewWords, setReviewWords] = useState<Word[] | null>(null)
  const [saveNotice, setSaveNotice] = useState<{
    word: Word
    created: boolean
    visit: { key: string }
  } | null>(null)
  useAutoDismiss(saveNotice, () =>
    setSaveNotice((current) => (current === saveNotice ? null : current)),
  )
  if (visit.key !== visitKey) {
    setVisit({ key: visitKey })
    setSelected(null)
    setReviewWords(null)
    setSaveNotice(null)
  }
  if (!reviewModeEnabled && reviewWords !== null) setReviewWords(null)
  const selecting = selected !== null
  const selectedCount = selected?.size ?? 0
  const selectionToggle = useRef<HTMLButtonElement>(null)
  const filterToggle = useRef<HTMLElement>(null)
  const submittingBulk = useRef(false)

  const ownerWordsKey = ['words', userId] as const
  const searchScope = query ? 'all' : training
  const searchTags = query ? [] : tagIds
  const wordsKey = [
    ...ownerWordsKey,
    sessionGeneration,
    query,
    sort,
    searchScope,
    searchTags,
  ] as const
  const tags = useQuery({ queryKey: ['tags', userId, sessionGeneration], queryFn: api.listTags })
  const words = useQuery({
    queryKey: wordsKey,
    queryFn: () => api.listWords(query, sort, searchScope, searchTags),
    placeholderData: (data, previous) =>
      previous?.queryKey[1] === userId && previous.queryKey[2] === sessionGeneration
        ? data
        : undefined,
  })
  const countReady =
    words.isSuccess &&
    words.fetchStatus === 'idle' &&
    !words.isPlaceholderData &&
    query === search.trim()

  const visibleIds = useMemo(() => new Set(words.data?.map(({ id }) => id)), [words.data])
  if (countReady && selected && [...selected].some((id) => !visibleIds.has(id))) {
    setSelected(new Set([...selected].filter((id) => visibleIds.has(id))))
  }

  const singleMutations = { mutationKey: ['single-word', userId] }
  const singlePending = useIsMutating(singleMutations) > 0
  const save = useMutation({
    ...singleMutations,
    // Send the revision paired with the draft, never one from a refreshed list.
    mutationFn: ({
      input,
      snapshot,
    }: {
      input: WordInput
      generation: number
      snapshot: Word | null
      visit: { key: string }
      sessionGeneration: number
    }) =>
      snapshot ? api.updateWord(snapshot.id, input, snapshot.edit_revision) : api.createWord(input),
    onError: (error) => {
      if (isWordEditConflict(error)) void queryClient.invalidateQueries({ queryKey: ownerWordsKey })
    },
    onSuccess: (word, submission) => {
      if (
        submission.generation === editGeneration.current &&
        submission.sessionGeneration === getApiSessionGeneration()
      ) {
        setSaveNotice({ word, created: submission.snapshot === null, visit: submission.visit })
        setEditing(null)
      }
      return Promise.all([
        queryClient.invalidateQueries({ queryKey: ['words'] }),
        queryClient.invalidateQueries({ queryKey: ['tags'] }),
      ])
    },
  })

  const remove = useMutation({
    ...singleMutations,
    mutationFn: api.deleteWord,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['words'] }),
  })

  const trainingState = useMutation({
    ...singleMutations,
    mutationFn: ({ id, isExcluded }: { id: string; isExcluded: boolean }) =>
      api.setWordTraining(id, isExcluded),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['words'] }),
  })

  const learnedState = useMutation({
    ...singleMutations,
    mutationFn: ({ id, isLearned }: { id: string; isLearned: boolean }) =>
      api.setWordLearned(id, isLearned),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['words'] }),
  })

  const bulkMutations = { mutationKey: ['bulk-words', userId] }
  const bulkPending = useIsMutating(bulkMutations) > 0
  const bulk = useMutation({
    ...bulkMutations,
    networkMode: 'always',
    retry: false,
    mutationFn: ({
      ids,
      action,
      generation,
    }: {
      ids: string[]
      action: BulkWordAction
      generation: number
      visit: { key: string }
    }) => {
      if (generation !== getApiSessionGeneration()) throw new Error('bulk_session_changed')
      return api.bulkWords(ids, action)
    },
    onSettled: async () => {
      const activeGeneration = getApiSessionGeneration()
      const filters = { queryKey: [...ownerWordsKey, activeGeneration] }
      // Discard any read started before the write finished, including a first load.
      await queryClient.cancelQueries(filters)
      await queryClient.invalidateQueries({
        ...filters,
        refetchType: activeGeneration === getApiSessionGeneration() ? 'active' : 'none',
      })
    },
  })
  const bulkNotice = bulk.isSuccess && bulk.variables?.visit === visit ? bulk.variables : null
  useAutoDismiss(bulkNotice, () => bulk.reset())
  const canEnterSelection = countReady && words.data.length > 0 && !bulkPending && !singlePending
  const activeWords = useMemo(
    () => words.data?.filter((word) => !word.is_excluded && !word.is_learned) ?? [],
    [words.data],
  )
  const reviewEligible = useMemo(
    () => activeWords.filter((word) => word.is_reviewed !== true),
    [activeWords],
  )
  const canEnterReview =
    reviewModeEnabled &&
    countReady &&
    reviewEligible.length > 0 &&
    !bulkPending &&
    !singlePending &&
    !selecting
  const rowActionsDisabled = !countReady || bulkPending || selecting
  const bulkActionsDisabled = !countReady || bulkPending || singlePending || selectedCount === 0

  function bulkInFlight() {
    return submittingBulk.current || queryClient.isMutating(bulkMutations) > 0
  }

  function currentRows() {
    const state = queryClient.getQueryState(wordsKey)
    return (
      countReady &&
      sessionGeneration === getApiSessionGeneration() &&
      state?.status === 'success' &&
      state.fetchStatus === 'idle' &&
      !state.isInvalidated &&
      state.data === words.data
    )
  }

  function toggleSelection() {
    if (
      !selecting &&
      (!canEnterSelection ||
        bulkInFlight() ||
        queryClient.isMutating(singleMutations) ||
        !currentRows())
    )
      return
    bulk.reset()
    setSelected(selecting ? null : new Set())
  }

  function startReview() {
    if (
      !canEnterReview ||
      bulkInFlight() ||
      queryClient.isMutating(singleMutations) ||
      !currentRows() ||
      reviewEligible.length === 0
    )
      return
    cancelSpeech()
    setSaveNotice(null)
    setReviewWords([...reviewEligible])
  }

  function selectWord(id: string, checked: boolean) {
    if (!currentRows() || !visibleIds.has(id) || bulkInFlight() || singlePending) return
    setSelected((previous) => {
      if (!previous || (checked && previous.size >= BULK_LIMIT)) return previous
      const next = new Set(previous)
      if (checked) next.add(id)
      else next.delete(id)
      return next
    })
  }

  function submitBulk(action: BulkWordAction) {
    if (
      !selected ||
      bulkActionsDisabled ||
      bulkInFlight() ||
      queryClient.isMutating(singleMutations) ||
      !currentRows()
    )
      return
    const ids = [...selected]
    if (!ids.every((id) => visibleIds.has(id))) return
    submittingBulk.current = true
    void (async () => {
      try {
        if (action === 'delete') {
          const confirmed = await confirmAction({
            title: 'Удалить навсегда?',
            message: `Слов: ${ids.length}.`,
            confirmLabel: 'Удалить',
            tone: 'danger',
          })
          if (!confirmed) return
        }
        if (!currentRows()) return
        bulk.mutate({ ids, action, generation: sessionGeneration, visit })
        setSelected(new Set())
        selectionToggle.current?.focus()
      } finally {
        submittingBulk.current = false
      }
    })()
  }

  function canUseSingleWord() {
    return !selecting && !bulkInFlight() && currentRows()
  }

  function startEditing(next: Editing) {
    if (bulkInFlight() || selecting || sessionGeneration !== getApiSessionGeneration()) return
    cancelSpeech()
    editGeneration.current += 1
    setDraftDirtyState(false)
    setSaveNotice(null)
    save.reset()
    setEditing(next)
  }

  useEffect(() => {
    setDraftDirty(editing !== null && draftDirty)
    return () => setDraftDirty(false)
  }, [editing, draftDirty])

  useEffect(() => {
    if (!editing || !draftDirty) return
    function onBeforeUnload(event: BeforeUnloadEvent) {
      event.preventDefault()
      event.returnValue = ''
    }
    window.addEventListener('beforeunload', onBeforeUnload)
    return () => window.removeEventListener('beforeunload', onBeforeUnload)
  }, [editing, draftDirty])

  function updateParameter(key: 'q' | 'sort' | 'training', value: string) {
    setSearchParams((current) => {
      const next = new URLSearchParams(current)
      if (
        !value ||
        (key === 'sort' && value === 'created_desc') ||
        (key === 'training' && value === 'active')
      )
        next.delete(key)
      else next.set(key, value)
      return next
    })
  }

  function confirmDelete(word: Word) {
    if (!canUseSingleWord()) return
    void confirmAction({
      title: `Удалить «${word.headword}»?`,
      message: 'Прогресс по слову тоже удалится.',
      confirmLabel: 'Удалить',
      tone: 'danger',
    }).then((confirmed) => {
      if (confirmed && canUseSingleWord()) remove.mutate(word.id)
    })
  }

  function updateTags(ids: string[]) {
    setSearchParams((current) => {
      const next = new URLSearchParams(current)
      next.delete('tag_id')
      for (const id of [...new Set(ids)].sort()) next.append('tag_id', id)
      return next
    })
  }

  const tagFormProps = {
    availableTags: tags.data ?? [],
    tagsLoading: tags.isLoading,
    tagsError: tags.isError ? errorMessage(tags.error) : null,
  }
  function invalidateWordQueries(wordId: string) {
    void Promise.all([
      queryClient.invalidateQueries({ queryKey: ['words'] }),
      queryClient.invalidateQueries({ queryKey: ['word', wordId] }),
    ])
  }
  const hasScope = training !== 'active'
  const hasSort = sort !== 'created_desc'
  const activeFilterCount = tagIds.length + Number(hasScope) + Number(hasSort)

  if (reviewWords) {
    return (
      <section ref={pageRef}>
        <WordReview words={reviewWords} paused={paused} onExit={() => setReviewWords(null)} />
      </section>
    )
  }

  if (editing) {
    return (
      <section ref={pageRef} className={`${css.stack} ${css.dictionaryEditor}`}>
        <h1 className={css.title}>
          {editing.kind === 'new' ? 'Добавить слово' : 'Редактировать слово'}
        </h1>
        <WordForm
          {...tagFormProps}
          compact
          key={editing.kind === 'edit' ? editing.word.id : 'new'}
          word={editing.kind === 'edit' ? editing.word : undefined}
          pending={save.isPending}
          saveBlocked={isWordEditConflict(save.error)}
          error={save.isError ? errorMessage(save.error) : null}
          onSubmit={(input) =>
            save.mutate({
              input,
              generation: editGeneration.current,
              snapshot: editing.kind === 'edit' ? editing.word : null,
              visit,
              sessionGeneration,
            })
          }
          onCancel={() => setEditing(null)}
          onDirtyChange={setDraftDirtyState}
          onEditDuplicate={async (word) => {
            if (await confirmDraftLeave(confirmAction)) startEditing({ kind: 'edit', word })
          }}
          onShowWord={async (word) => {
            if (!(await confirmDraftLeave(confirmAction))) return
            setSearchParams((current) => {
              const next = new URLSearchParams(current)
              next.set('q', word.headword)
              next.set('training', 'all')
              next.delete('tag_id')
              return next
            })
          }}
          onResetWordProgress={async (word, progress) => {
            const updated = await api.resetWordProgress(word.id, progress)
            invalidateWordQueries(word.id)
            return updated
          }}
          onSetWordLearned={async (word, isLearned) => {
            const updated = await api.setWordLearned(word.id, isLearned)
            invalidateWordQueries(word.id)
            return updated
          }}
          onSetWordExcluded={async (word, isExcluded) => {
            const updated = await api.setWordTraining(word.id, isExcluded)
            invalidateWordQueries(word.id)
            return updated
          }}
          onDeleteWord={async (word) => {
            await api.deleteWord(word.id)
            setEditing((current) => (current === editing ? null : current))
            invalidateWordQueries(word.id)
          }}
        />
      </section>
    )
  }

  return (
    <section ref={pageRef} className={`${css.stack} ${css.dictionaryPage}`}>
      <header className={css.dictionaryControls}>
        <div className={css.toolbar}>
          <h1 className={css.title}>Словарь</h1>
          <div className={css.dictionaryActions} role="group" aria-label="Действия со словарём">
            <button
              ref={selectionToggle}
              type="button"
              className={ui.button}
              aria-pressed={selecting}
              disabled={!selecting && !canEnterSelection}
              onClick={toggleSelection}
            >
              Выбор слов
            </button>
            {reviewModeEnabled && (
              <button
                type="button"
                className={ui.button}
                disabled={!canEnterReview}
                onClick={startReview}
              >
                Режим разбора
              </button>
            )}
          </div>
        </div>
        <div className={css.dictionarySearch}>
          <input
            className={ui.input}
            type="search"
            placeholder="Поиск по всему словарю"
            aria-label="Поиск"
            value={search}
            onChange={(e) => updateParameter('q', e.target.value)}
          />
          <button
            type="button"
            className={`${ui.primary} ${css.dictionaryAdd}`}
            aria-label="Добавить слово"
            title="Добавить слово"
            disabled={selecting || bulkPending}
            onClick={() => startEditing({ kind: 'new' })}
          >
            <span className={css.addSymbol} aria-hidden="true">
              +
            </span>
            <span className={css.addLabel}>Добавить слово</span>
          </button>
          <details className={css.filterDisclosure}>
            <summary ref={filterToggle} className={css.disclosureSummary}>
              <span className={css.filterSummaryContent}>
                <svg
                  className={css.filterIcon}
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.8"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <path d="M3 5h18l-7 8v5l-4 2v-7z" />
                </svg>
                <strong className={css.filterLabel}>Фильтры</strong>
                {activeFilterCount > 0 && (
                  <span className={`${ui.muted} ${css.filterCount}`}>
                    <span aria-hidden="true">· </span>
                    <span className="visually-hidden">Активные фильтры: </span>
                    {activeFilterCount}
                  </span>
                )}
              </span>
            </summary>
            <div className={css.dictionaryFilterBody}>
              <div className={css.filters}>
                <label className={`${ui.field} ${css.sort}`}>
                  <span className={ui.label}>Сортировка</span>
                  <select
                    className={ui.input}
                    value={sort}
                    onChange={(event) => updateParameter('sort', event.target.value)}
                  >
                    {SORT_OPTIONS.map((option) => (
                      <option key={option.value} value={option.value}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                </label>

                <label className={`${ui.field} ${css.sort}`}>
                  <span className={ui.label}>Обучение</span>
                  <select
                    className={ui.input}
                    value={training}
                    onChange={(event) => updateParameter('training', event.target.value)}
                  >
                    {TRAINING_OPTIONS.map((option) => (
                      <option key={option.value} value={option.value}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                </label>
              </div>

              <fieldset className={css.tagField}>
                <legend className={ui.label}>Теги: любой выбранный</legend>
                {tags.isLoading && (
                  <p role="status" className={ui.muted}>
                    Загружаем теги…
                  </p>
                )}
                {tags.isError && (
                  <p role="alert" className={ui.error}>
                    {errorMessage(tags.error)} Не удалось загрузить теги.
                  </p>
                )}
                <div className={css.tagList}>
                  {tags.data?.map((tag) => (
                    <label className={css.tag} key={tag.id}>
                      <input
                        type="checkbox"
                        checked={tagIds.includes(tag.id)}
                        disabled={!tagIds.includes(tag.id) && tagIds.length >= 20}
                        onChange={(event) =>
                          updateTags(
                            event.target.checked
                              ? [...tagIds, tag.id]
                              : tagIds.filter((id) => id !== tag.id),
                          )
                        }
                      />
                      {tag.name}
                    </label>
                  ))}
                </div>
                {tagIds.length > 0 && (
                  <button type="button" className={ui.button} onClick={() => updateTags([])}>
                    Снять фильтр тегов
                  </button>
                )}
              </fieldset>
            </div>
          </details>
        </div>
        {selecting && (
          <div className={css.bulkControls}>
            <span className={css.wordCount} role="status">
              Выбрано: <strong className={css.wordCountValue}>{selectedCount}</strong>
              {selectedCount === BULK_LIMIT && ' (предел)'}
            </span>
            <button
              type="button"
              className={ui.button}
              disabled={selectedCount === 0 || bulkPending}
              onClick={() => {
                setSelected(new Set())
                selectionToggle.current?.focus()
              }}
            >
              Очистить выбор
            </button>
            <div
              className={css.bulkActions}
              role="group"
              aria-label="Действия с выбранными словами"
            >
              {BULK_ACTIONS.map(({ action, text, label }) => (
                <button
                  key={action}
                  type="button"
                  className={action === 'delete' ? ui.danger : ui.button}
                  aria-label={label}
                  disabled={bulkActionsDisabled}
                  onClick={() => submitBulk(action)}
                >
                  {text}
                </button>
              ))}
            </div>
          </div>
        )}
        <div className={css.dictionaryMeta}>
          {activeFilterCount > 0 && (
            <div className={css.activeWordFilters} role="group" aria-label="Активные фильтры">
              {hasSort && <span>{SORT_OPTIONS.find(({ value }) => value === sort)?.label}</span>}
              {hasScope && (
                <span>{TRAINING_OPTIONS.find(({ value }) => value === training)?.label}</span>
              )}
              {tagIds.map((id) => {
                const label = tags.data?.find((tag) => tag.id === id)?.name ?? 'Тег'
                return (
                  <button
                    type="button"
                    className={ui.button}
                    key={id}
                    aria-label={`Снять фильтр «${label}»`}
                    onClick={() => {
                      updateTags(tagIds.filter((current) => current !== id))
                      filterToggle.current?.focus()
                    }}
                  >
                    {label} <span aria-hidden="true">×</span>
                  </button>
                )
              })}
            </div>
          )}
          <span className={css.wordCount} aria-label="Количество слов" aria-live="polite">
            Слов:{' '}
            <strong className={css.wordCountValue}>
              {countReady ? words.data.length : words.isError ? '—' : '…'}
            </strong>
          </span>
        </div>
      </header>
      {bulkPending && (
        <p className={ui.muted} role="status">
          Выполняем действие…
        </p>
      )}
      {bulk.variables?.visit === visit && bulk.isError && (
        <p className={ui.error} role="alert">
          Не удалось подтвердить действие. Проверьте список перед повтором.
        </p>
      )}
      {bulk.variables?.visit === visit && bulk.isSuccess && (
        <p role="status">Обработано слов: {bulk.variables.ids.length}.</p>
      )}
      {saveNotice?.visit === visit && (
        <div className={css.saveNotice}>
          <p role="status">{saveNotice.created ? 'Слово добавлено.' : 'Изменения сохранены.'}</p>
          <button
            type="button"
            className={ui.button}
            disabled={selecting || bulkPending}
            onClick={() => startEditing({ kind: 'edit', word: saveNotice.word })}
          >
            Открыть
          </button>
        </div>
      )}
      <div className={`${css.stack} ${css.dictionaryStatus}`}>
        {remove.isError && (
          <p className={ui.error} role="alert">
            {errorMessage(remove.error)}
          </p>
        )}
        {trainingState.isError && (
          <p className={ui.error} role="alert">
            {errorMessage(trainingState.error)} Повторите действие.
          </p>
        )}
        {learnedState.isError && (
          <p className={ui.error} role="alert">
            {errorMessage(learnedState.error)} Повторите действие.
          </p>
        )}
        {words.isError && (
          <p className={ui.error} role="alert">
            {errorMessage(words.error)}
          </p>
        )}
        {selecting && words.isError && (
          <button
            type="button"
            className={ui.button}
            disabled={bulkPending || words.fetchStatus !== 'idle'}
            onClick={() => {
              if (!bulkInFlight() && sessionGeneration === getApiSessionGeneration())
                void words.refetch()
            }}
          >
            Обновить список
          </button>
        )}
        {(words.isFetching || query !== search.trim()) && (
          <p className={ui.muted} role="status">
            {words.data ? 'Обновляем список…' : 'Загружаем слова…'}
          </p>
        )}
        {words.data?.length === 0 && (
          <p className={ui.muted}>
            {query || tagIds.length > 0
              ? 'Ничего не найдено.'
              : training === 'excluded'
                ? 'Нет исключённых слов.'
                : training === 'learned'
                  ? 'Нет выученных слов.'
                  : training === 'active'
                    ? 'Нет слов в обучении. Добавьте слово или верните исключённые.'
                    : 'Словарь пуст. Добавьте первые слова.'}
          </p>
        )}
      </div>

      <ul className={css.wordList}>
        {words.data?.map((word) => (
          <li key={word.id} className={css.wordRow}>
            {selecting && (
              <label className={css.wordSelect}>
                <input
                  type="checkbox"
                  aria-label={`Выбрать «${word.headword}»`}
                  checked={selected.has(word.id)}
                  disabled={
                    !countReady ||
                    bulkPending ||
                    singlePending ||
                    (selectedCount >= BULK_LIMIT && !selected.has(word.id))
                  }
                  onChange={(event) => selectWord(word.id, event.target.checked)}
                />
              </label>
            )}
            <div className={css.wordHead}>
              <div className={css.wordIdentity}>
                <strong lang="en">{word.headword}</strong>
                {word.transcription && (
                  <span className={`${ui.muted} ${css.wordTranscription}`}>
                    {word.transcription}
                  </span>
                )}
              </div>
              <SpeakButton
                className={css.wordSpeak}
                text={
                  word.verb_forms
                    ? verbFormsSpeech(word.verb_base ?? word.headword, word.verb_forms)
                    : word.headword
                }
                aria-label={
                  word.verb_forms
                    ? `Озвучить формы «${word.headword}»`
                    : `Произнести EN «${word.headword}»`
                }
                lang="en-US"
                locale={
                  word.transcription_dialect === 'UK'
                    ? 'en-GB'
                    : word.transcription_dialect === 'US'
                      ? 'en-US'
                      : undefined
                }
              />
            </div>
            <div className={css.wordSide}>
              <span className={css.percent}>
                <span className="visually-hidden">Прогресс: </span>
                {Math.min(100, word.progress)}%
              </span>
              <div className={css.meter}>
                <ProgressBar value={word.progress} />
              </div>
            </div>
            <div className={css.wordMain}>
              <div className={css.wordTranslations}>
                {word.translations.length > 0 && (
                  <SpeakButton
                    className={css.wordSpeak}
                    text={translationSpeechParts(word.translations)}
                    lang="ru-RU"
                    aria-label={`Озвучить переводы «${word.headword}»`}
                    title="Озвучить переводы"
                  />
                )}
                <span lang="ru">{word.translations.join(', ')}</span>
              </div>
              {word.verb_forms && (
                <p className={ui.muted}>
                  Формы:{' '}
                  <span lang="en">
                    {verbFormsSequence(word.verb_base ?? word.headword, word.verb_forms)}
                  </span>
                </p>
              )}
              {word.tags.length > 0 && (
                <div className={css.wordTags} aria-label="Теги слова">
                  {word.tags.map((tag) => (
                    <span className={css.wordTag} key={tag.id}>
                      {tag.name}
                    </span>
                  ))}
                </div>
              )}
              {word.example_en && (
                <div className={`${ui.muted} ${css.example}`} lang="en">
                  {word.example_en}
                </div>
              )}
              {word.is_excluded && <p className={ui.muted}>Исключено из обучения</p>}
              {word.is_learned && <p className={ui.muted}>Выучено</p>}
            </div>
            <details className={css.wordActions} hidden={selecting}>
              <summary
                className={css.actionSummary}
                aria-label={`Действия со словом «${word.headword}»`}
                title={`Действия со словом «${word.headword}»`}
              >
                ⋯
              </summary>
              <div className={css.rowActions}>
                <button
                  type="button"
                  className={`${ui.ghost} ${css.actionButton}`}
                  disabled={rowActionsDisabled}
                  onClick={() => {
                    if (canUseSingleWord()) startEditing({ kind: 'edit', word })
                  }}
                  aria-label={`Изменить «${word.headword}»`}
                  title="Изменить"
                >
                  <span aria-hidden="true">✎</span>
                  <span>Изменить</span>
                </button>
                <button
                  type="button"
                  className={
                    word.is_learned
                      ? `${ui.ghost} ${css.actionButton} ${css.learnedOn}`
                      : `${ui.ghost} ${css.actionButton}`
                  }
                  disabled={
                    rowActionsDisabled ||
                    (learnedState.isPending && learnedState.variables?.id === word.id)
                  }
                  aria-pressed={word.is_learned}
                  aria-label={
                    word.is_learned
                      ? `Снять отметку «выучено» с «${word.headword}»`
                      : `Отметить «${word.headword}» как выученное`
                  }
                  title={word.is_learned ? 'Снять отметку «выучено»' : 'Отметить как выученное'}
                  onClick={() => {
                    if (canUseSingleWord())
                      learnedState.mutate({ id: word.id, isLearned: !word.is_learned })
                  }}
                >
                  <span aria-hidden="true">
                    {learnedState.isPending && learnedState.variables?.id === word.id ? '…' : '✓'}
                  </span>
                  <span>{word.is_learned ? 'Снять отметку' : 'Отметить выученным'}</span>
                </button>
                <button
                  type="button"
                  className={`${ui.ghost} ${css.actionButton}`}
                  disabled={rowActionsDisabled || trainingState.isPending}
                  onClick={() => {
                    if (canUseSingleWord())
                      trainingState.mutate({ id: word.id, isExcluded: !word.is_excluded })
                  }}
                  aria-label={`${word.is_excluded ? 'Вернуть в обучение' : 'Исключить из обучения'} «${word.headword}»`}
                  title={word.is_excluded ? 'Вернуть в обучение' : 'Исключить из обучения'}
                >
                  <span aria-hidden="true">
                    {trainingState.isPending && trainingState.variables?.id === word.id
                      ? '…'
                      : word.is_excluded
                        ? '↩'
                        : '⊘'}
                  </span>
                  <span>{word.is_excluded ? 'Вернуть' : 'Исключить'}</span>
                </button>
                <button
                  className={`${ui.ghost} ${css.actionButton} ${css.deleteAction}`}
                  disabled={rowActionsDisabled || remove.isPending}
                  onClick={() => confirmDelete(word)}
                  aria-label={`Удалить «${word.headword}»`}
                  title="Удалить"
                >
                  <span aria-hidden="true">✕</span>
                  <span>Удалить</span>
                </button>
              </div>
              <div
                className={css.pronunciationLinks}
                role="group"
                aria-label="Произношение на сайтах"
              >
                <a
                  href={`https://dictionary.cambridge.org/search/english/?${new URLSearchParams({ q: word.headword })}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  aria-label={`Cambridge Dictionary: ${word.headword} (новая вкладка)`}
                >
                  Cambridge <span aria-hidden="true">↗</span>
                </a>
                {!/^\.{1,2}$/.test(word.headword) && (
                  <a
                    href={`https://youglish.com/pronounce/${encodeURIComponent(word.headword)}/english`}
                    target="_blank"
                    rel="noopener noreferrer"
                    aria-label={`YouGlish: ${word.headword} (новая вкладка)`}
                  >
                    YouGlish <span aria-hidden="true">↗</span>
                  </a>
                )}
              </div>
            </details>
          </li>
        ))}
      </ul>
    </section>
  )
}
