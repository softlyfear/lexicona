import { useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react'
import {
  api,
  ApiError,
  errorMessage,
  newIdempotencyKey,
  type Word,
  type WordReviewSnapshot,
} from '../api'
import { SpeakButton } from '../components/ui'
import ui from '../components/ui.module.css'
import { cancelSpeech } from '../speech'
import { isWordEditConflict, verbFormsSpeech } from '../wordEdit'
import { translationSpeechParts } from '../wordSpeech'
import css from './WordReview.module.css'

type Decision = 'learned' | 'exclude' | 'skip'
type Step = { wordId: string; decision: Decision; saved: WordReviewSnapshot }
type ReviewOperation = { action: Decision | 'undo'; token: string }

const SWIPE_MIN_DISTANCE = 60

function snapshot(word: Word): WordReviewSnapshot {
  return {
    edit_revision: word.edit_revision,
    is_learned: word.is_learned,
    is_excluded: word.is_excluded,
    is_reviewed: word.is_reviewed ?? false,
    review_token: word.review_token ?? null,
  }
}

export function WordReview({
  words,
  paused,
  onExit,
}: {
  words: readonly Word[]
  paused: boolean
  onExit: () => void
}) {
  const queryClient = useQueryClient()
  const [queue, setQueue] = useState(words)
  const [steps, setSteps] = useState<Step[]>([])
  const [pending, setPending] = useState<'save' | 'undo' | null>(null)
  const [retry, setRetry] = useState<ReviewOperation | null>(null)
  const [error, setError] = useState('')
  const lock = useRef(false)
  const changed = useRef(false)
  const mounted = useRef(true)
  const swipe = useRef<{ id: number; x: number; y: number } | null>(null)
  const current = queue[steps.length]
  const remaining = queue.length - steps.length

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      cancelSpeech()
      if (changed.current) void queryClient.invalidateQueries({ queryKey: ['words'] })
    }
  }, [queryClient])

  function markWordsStale() {
    changed.current = true
    // While reviewing, keep the list stale without refetching every decision.
    void queryClient.invalidateQueries({
      queryKey: ['words'],
      refetchType: mounted.current ? 'none' : 'active',
    })
  }

  function handleFailure(failure: unknown, wordId: string, operation: ReviewOperation) {
    markWordsStale()
    if (
      (failure instanceof ApiError &&
        failure.status === 404 &&
        failure.message === 'word_not_found') ||
      isWordEditConflict(failure)
    ) {
      setRetry(null)
      setQueue((previous) => previous.filter(({ id }) => id !== wordId))
      if (operation.action === 'undo') setSteps((previous) => previous.slice(0, -1))
      setError(isWordEditConflict(failure) ? 'Слово изменилось.' : errorMessage(failure))
      return
    }
    // A missing response does not tell us whether the server saved this decision.
    // Keep its token and don't let a different action replace it before retry.
    const rejected = failure instanceof ApiError && failure.status < 500 && failure.status !== 408
    setRetry(rejected ? null : operation)
    setError(`${errorMessage(failure)} Повторите действие.`)
  }

  function canAct(action: ReviewOperation['action']) {
    return !retry || retry.action === action
  }

  function operationFor(action: ReviewOperation['action']): ReviewOperation {
    return retry ?? { action, token: newIdempotencyKey().replaceAll('-', '') }
  }

  async function apply(decision: Decision) {
    if (lock.current || !current || !canAct(decision)) return
    const operation = operationFor(decision)
    lock.current = true
    swipe.current = null
    setPending('save')
    setError('')
    cancelSpeech()
    try {
      const review = {
        expected: snapshot(current),
        review_token: operation.token,
      }
      const saved =
        decision === 'learned'
          ? await api.setWordLearned(current.id, true, true, review)
          : decision === 'exclude'
            ? await api.setWordTraining(current.id, true, true, review)
            : await api.setWordReviewed(current.id, true, review)
      setRetry(null)
      markWordsStale()
      setSteps((previous) => [
        ...previous,
        { wordId: current.id, decision, saved: snapshot(saved) },
      ])
    } catch (failure) {
      handleFailure(failure, current.id, operation)
    } finally {
      lock.current = false
      setPending(null)
    }
  }

  async function undo() {
    if (lock.current || steps.length === 0 || !canAct('undo')) return
    const operation = operationFor('undo')
    const last = steps[steps.length - 1]
    lock.current = true
    swipe.current = null
    setPending('undo')
    setError('')
    cancelSpeech()
    try {
      const review = {
        expected: last.saved,
        review_token: operation.token,
      }
      const restored =
        last.decision === 'learned'
          ? await api.setWordLearned(last.wordId, false, false, review)
          : last.decision === 'exclude'
            ? await api.setWordTraining(last.wordId, false, false, review)
            : await api.setWordReviewed(last.wordId, false, review)
      setRetry(null)
      markWordsStale()
      setQueue((previous) => previous.map((word) => (word.id === last.wordId ? restored : word)))
      setSteps((previous) => previous.slice(0, -1))
    } catch (failure) {
      handleFailure(failure, last.wordId, operation)
    } finally {
      lock.current = false
      setPending(null)
    }
  }

  useEffect(() => {
    if (paused) {
      swipe.current = null
      return
    }
    function onKeyDown(event: KeyboardEvent) {
      if (event.defaultPrevented || event.repeat || event.altKey || event.ctrlKey || event.metaKey)
        return
      const target = event.target
      if (
        target instanceof HTMLElement &&
        (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName))
      )
        return
      if (event.key === '1') {
        event.preventDefault()
        void apply('learned')
      } else if (event.key === '2') {
        event.preventDefault()
        void apply('exclude')
      } else if (event.key === '3') {
        event.preventDefault()
        void apply('skip')
      } else if (event.key === 'Backspace') {
        event.preventDefault()
        void undo()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  })

  function onPointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    if (lock.current || pending !== null || !current) return
    if ((event.target as Element).closest('button, a')) return
    if (event.pointerType !== 'touch' && event.pointerType !== 'pen') return
    swipe.current = { id: event.pointerId, x: event.clientX, y: event.clientY }
  }

  function onPointerUp(event: ReactPointerEvent<HTMLDivElement>) {
    const start = swipe.current
    if (!start || start.id !== event.pointerId) return
    swipe.current = null
    const dx = event.clientX - start.x
    const dy = event.clientY - start.y
    if (Math.abs(dx) < SWIPE_MIN_DISTANCE || Math.abs(dx) < Math.abs(dy) * 1.5) return
    void apply(dx > 0 ? 'learned' : 'exclude')
  }

  function exit() {
    if (lock.current) return
    cancelSpeech()
    onExit()
  }

  const controlsDisabled = pending !== null
  const wordLocale =
    current?.transcription_dialect === 'UK'
      ? 'en-GB'
      : current?.transcription_dialect === 'US'
        ? 'en-US'
        : undefined

  return (
    <section className={css.review} aria-labelledby="word-review-heading">
      <header className={css.header}>
        <h1 id="word-review-heading" className={css.title}>
          Режим разбора
        </h1>
        <button type="button" className={ui.button} disabled={controlsDisabled} onClick={exit}>
          К словарю
        </button>
      </header>
      <div className={css.meta}>
        <span className={css.count} role="status" aria-live="polite">
          Осталось: <strong>{remaining}</strong>
        </span>
      </div>
      {error && (
        <p className={ui.error} role="alert">
          {error}
        </p>
      )}
      {pending && (
        <p className={ui.muted} role="status">
          {pending === 'save' ? 'Сохраняем…' : 'Отменяем…'}
        </p>
      )}
      {current ? (
        <>
          <article
            className={css.card}
            aria-label={`Слово «${current.headword}»`}
            aria-live="polite"
            onPointerDown={onPointerDown}
            onPointerUp={onPointerUp}
            onPointerCancel={() => {
              swipe.current = null
            }}
          >
            <div className={css.wordHead}>
              <h2 className={css.headword} lang="en">
                {current.headword}
              </h2>
              <SpeakButton
                text={
                  current.verb_forms
                    ? verbFormsSpeech(current.verb_base ?? current.headword, current.verb_forms)
                    : current.headword
                }
                lang="en-US"
                locale={wordLocale}
                aria-label={
                  current.verb_forms
                    ? `Озвучить формы «${current.headword}»`
                    : `Произнести EN «${current.headword}»`
                }
              />
            </div>
            {current.transcription && <p className={css.transcription}>{current.transcription}</p>}
            <div className={css.translations}>
              {current.translations.length > 0 && (
                <SpeakButton
                  text={translationSpeechParts(current.translations)}
                  lang="ru-RU"
                  aria-label={`Озвучить переводы «${current.headword}»`}
                />
              )}
              <p lang="ru">{current.translations.join(', ')}</p>
            </div>
            {current.example_en && (
              <p className={css.example} lang="en">
                {current.example_en}
              </p>
            )}
          </article>
          <div className={css.actions} role="group" aria-label="Действия со словом">
            <button
              type="button"
              className={ui.primary}
              disabled={controlsDisabled || !canAct('learned')}
              aria-keyshortcuts="1"
              title="Отметить выученным"
              onClick={() => void apply('learned')}
            >
              Знаю
            </button>
            <button
              type="button"
              className={ui.button}
              disabled={controlsDisabled || !canAct('skip')}
              aria-keyshortcuts="3"
              title="Перейти к следующему слову"
              onClick={() => void apply('skip')}
            >
              Оставить
            </button>
            <button
              type="button"
              className={ui.button}
              disabled={controlsDisabled || !canAct('exclude')}
              aria-keyshortcuts="2"
              title="Исключить из обучения"
              onClick={() => void apply('exclude')}
            >
              Скрыть
            </button>
          </div>
        </>
      ) : (
        <div className={css.done}>
          <p role="status">Слова разобраны.</p>
          <button type="button" className={ui.primary} disabled={controlsDisabled} onClick={exit}>
            Вернуться к словарю
          </button>
        </div>
      )}
      <div className={css.footer}>
        <button
          type="button"
          className={ui.button}
          disabled={controlsDisabled || steps.length === 0 || !canAct('undo')}
          aria-keyshortcuts="Backspace"
          title="Вернуть предыдущее слово и отменить его решение"
          onClick={() => void undo()}
        >
          Отменить прошлое действие
        </button>
      </div>
    </section>
  )
}
