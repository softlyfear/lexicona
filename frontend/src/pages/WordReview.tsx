import { useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react'
import { api, errorMessage, type Word } from '../api'
import { SpeakButton } from '../components/ui'
import ui from '../components/ui.module.css'
import { cancelSpeech } from '../speech'
import { translationSpeechParts } from '../wordSpeech'
import css from './WordReview.module.css'

type Decision = 'learned' | 'exclude' | 'skip'
type Step = { word: Word; decision: Decision }

const SWIPE_MIN_DISTANCE = 60

export function WordReview({ words, onExit }: { words: readonly Word[]; onExit: () => void }) {
  const queryClient = useQueryClient()
  const [steps, setSteps] = useState<Step[]>([])
  const [pending, setPending] = useState<'save' | 'undo' | null>(null)
  const [error, setError] = useState('')
  const lock = useRef(false)
  const changed = useRef(false)
  const mounted = useRef(true)
  const swipe = useRef<{ id: number; x: number; y: number } | null>(null)
  const current = words[steps.length]
  const remaining = words.length - steps.length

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

  async function apply(decision: Exclude<Decision, 'skip'>) {
    if (lock.current || !current) return
    lock.current = true
    setPending('save')
    setError('')
    cancelSpeech()
    try {
      if (decision === 'learned') await api.setWordLearned(current.id, true, true)
      else await api.setWordTraining(current.id, true, true)
      markWordsStale()
      setSteps((previous) => [...previous, { word: current, decision }])
    } catch (failure) {
      setError(`${errorMessage(failure)} Повторите действие.`)
    } finally {
      lock.current = false
      setPending(null)
    }
  }

  async function skip() {
    if (lock.current || !current) return
    lock.current = true
    setPending('save')
    setError('')
    cancelSpeech()
    try {
      await api.setWordReviewed(current.id, true)
      markWordsStale()
      setSteps((previous) => [...previous, { word: current, decision: 'skip' }])
    } catch (failure) {
      setError(`${errorMessage(failure)} Повторите действие.`)
    } finally {
      lock.current = false
      setPending(null)
    }
  }

  async function undo() {
    if (lock.current || steps.length === 0) return
    const last = steps[steps.length - 1]
    lock.current = true
    setPending('undo')
    setError('')
    cancelSpeech()
    try {
      if (last.decision === 'learned') await api.setWordLearned(last.word.id, false, false)
      else if (last.decision === 'exclude') await api.setWordTraining(last.word.id, false, false)
      else await api.setWordReviewed(last.word.id, false)
      markWordsStale()
      setSteps((previous) => previous.slice(0, -1))
    } catch (failure) {
      setError(`${errorMessage(failure)} Повторите действие.`)
    } finally {
      lock.current = false
      setPending(null)
    }
  }

  useEffect(() => {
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
        void skip()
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
                text={current.headword}
                lang="en-US"
                locale={wordLocale}
                aria-label={`Произнести EN «${current.headword}»`}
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
              disabled={controlsDisabled}
              aria-keyshortcuts="1"
              title="Отметить выученным"
              onClick={() => void apply('learned')}
            >
              Знаю
            </button>
            <button
              type="button"
              className={ui.button}
              disabled={controlsDisabled}
              aria-keyshortcuts="3"
              title="Перейти к следующему слову"
              onClick={() => void skip()}
            >
              Оставить
            </button>
            <button
              type="button"
              className={ui.button}
              disabled={controlsDisabled}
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
          disabled={controlsDisabled || steps.length === 0}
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
