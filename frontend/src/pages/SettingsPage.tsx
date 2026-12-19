import { useMutation } from '@tanstack/react-query'
import { useRef, useState, type ReactNode } from 'react'
import { ApiError, api, errorMessage, type Difficulty, type Session, type User } from '../api'
import { InstallSettings } from '../components/InstallSettings'
import ui from '../components/ui.module.css'
import {
  browserVoiceKey,
  englishAccentLocale,
  isSpeechEngine,
  languageEngine,
  normalizeSpeechLocale,
  refreshServerVoices,
  selectServerVoice,
  selectVoice,
  serverVoiceKey,
  SPEECH_RATES,
  speak,
  speechEngineKey,
  updateSpeechPreferences,
  useSpeech,
  type SpeechRate,
} from '../speech'
import { forgetSession, getSessionRevision, isCurrentSession, queryClient } from '../session'
import css from './pages.module.css'
import speechCss from './SettingsSpeech.module.css'
import {
  DEFAULT_AUTO_CHECK_SECONDS,
  MAX_AUTO_CHECK_SECONDS,
  MIN_AUTO_CHECK_SECONDS,
  putTrainingAutomation,
} from '../accountPreferences'

const LEVELS: { value: Difficulty; label: string; choice: number; typed: number }[] = [
  { value: 'very_easy', label: 'Очень легко', choice: 10, typed: 20 },
  { value: 'easy', label: 'Легко', choice: 7, typed: 14 },
  { value: 'medium', label: 'Средне', choice: 4, typed: 8 },
  { value: 'hard', label: 'Сложно', choice: 3, typed: 6 },
  { value: 'very_hard', label: 'Очень сложно', choice: 2, typed: 4 },
]

function levelRates(choice: number, typed: number) {
  const pairs = Math.max(1, Math.floor(choice / 2))
  return [
    ['выбор', choice, choice],
    ['пары', pairs, choice],
    ['ввод', typed, choice],
  ] as const
}

type Result<T> = { data: T } | { error: unknown }

interface OfflineSetting {
  supported: boolean
  optedIn: boolean
  ready: boolean
  message: string
  settingError: string
  changeOptIn: (enabled: boolean) => void
}

export function SettingsPage({ user, offline }: { user: User; offline?: OfflineSetting }) {
  return (
    <section className={css.stack}>
      <h1 className={css.title}>Настройки</h1>
      <section className={`${ui.card} ${css.stack}`} aria-labelledby="learning-settings-heading">
        <h2 id="learning-settings-heading">Обучение</h2>
        <DifficultyControl user={user} />
        <TrainingFlagControl
          user={user}
          field="training_auto_advance"
          label="Автоматически переходить после верного ответа"
          pendingLabel="Сохраняем автоматический переход…"
        />
        <TrainingFlagControl
          user={user}
          field="training_auto_check"
          label="Автоматически проверять ввод после паузы"
          pendingLabel="Сохраняем автопроверку…"
        />
        <TrainingFlagControl
          user={user}
          field="training_auto_mark_learned"
          label="Автоматически отмечать слова выученными при 100%"
          pendingLabel="Сохраняем автоматическую отметку…"
        />
        <TrainingFlagControl
          user={user}
          field="word_review_mode"
          label="Режим разбора"
          pendingLabel="Сохраняем режим разбора…"
        />
      </section>
      <SpeechSettings />
      <section className={`${ui.card} ${css.stack}`} aria-labelledby="device-settings-heading">
        <h2 id="device-settings-heading">На устройстве</h2>
        {offline && <OfflineControl offline={offline} />}
        <InstallSettings />
      </section>
    </section>
  )
}

function DifficultyControl({ user }: { user: User }) {
  const [difficultyError, setDifficultyError] = useState('')
  const locked = useRef(false)

  const update = useMutation({
    mutationFn: async ({
      difficulty,
    }: {
      difficulty: Difficulty
      revision: number
    }): Promise<Result<User>> => {
      try {
        return { data: await api.updateSettings({ difficulty }) }
      } catch (error) {
        return { error }
      }
    },
    onSuccess: (result, { revision }) => {
      if (!isCurrentSession(revision, user.id)) return
      if ('error' in result) {
        if (result.error instanceof ApiError && result.error.status === 401) forgetSession()
        else setDifficultyError(errorMessage(result.error))
        return
      }
      if (result.data.id !== user.id) return
      queryClient.setQueryData(['session'], (prev: Session | null) =>
        prev?.user.id === user.id
          ? { ...prev, user: { ...prev.user, difficulty: result.data.difficulty } }
          : prev,
      )
    },
    onSettled: () => {
      locked.current = false
    },
  })

  const busy = update.isPending
  const savedLevel = LEVELS.find((level) => level.value === user.difficulty) ?? LEVELS[2]
  function updateDifficulty(difficulty: Difficulty) {
    if (locked.current) return
    locked.current = true
    setDifficultyError('')
    update.mutate({ difficulty, revision: getSessionRevision() })
  }

  return (
    <div className={css.difficultyPanel}>
      <div className={css.difficultyControl}>
        <label className={ui.field}>
          <span className={ui.label}>Сложность</span>
          <select
            className={ui.input}
            value={user.difficulty}
            disabled={busy}
            onChange={(event) => updateDifficulty(event.target.value as Difficulty)}
          >
            {LEVELS.map((level) => (
              <option key={level.value} value={level.value}>
                {level.label}
              </option>
            ))}
          </select>
        </label>
        {busy && <p role="status">Сохраняем сложность…</p>}
        <p className={ui.muted}>
          Сложность применяется к новым занятиям. Текущее занятие сохраняет прежние настройки.
        </p>
        {difficultyError && (
          <p className={ui.error} role="alert">
            {difficultyError}
          </p>
        )}
      </div>
      <table className={css.ratesTable}>
        <caption>Прогресс для уровня «{savedLevel.label}»</caption>
        <thead>
          <tr>
            <th scope="col">Упражнение</th>
            <th scope="col">Верно</th>
            <th scope="col">Ошибка</th>
          </tr>
        </thead>
        <tbody>
          {levelRates(savedLevel.choice, savedLevel.typed).map(([kind, gain, loss]) => (
            <tr key={kind}>
              <th scope="row">{kind}</th>
              <td>+{gain}%</td>
              <td>−{loss}%</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

function OfflineControl({ offline }: { offline: OfflineSetting }) {
  return (
    <div className={css.stack}>
      <label className={css.settingsChoice}>
        <input
          type="checkbox"
          checked={offline.optedIn}
          disabled={!offline.supported}
          aria-describedby="offline-description"
          onChange={(event) => offline.changeOptIn(event.target.checked)}
        />
        Офлайн-режим
      </label>
      <div id="offline-description" className={`${ui.muted} ${css.offlineCopy}`}>
        <p>Оставайтесь в сети до сообщения «Готово к офлайну».</p>
        <p>Без сети доступны упражнения, карточки, слова для повторения и локальные голоса.</p>
        <p>Ответы проверяются после подключения.</p>
      </div>
      {!offline.supported && <p className={ui.muted}>Офлайн-режим недоступен в этом браузере.</p>}
      {offline.settingError && (
        <p className={ui.error} role="alert">
          {offline.settingError}
        </p>
      )}
      <div className={css.offlineCopy} role="status">
        {offline.ready && (
          <p className={css.offlineReady}>
            <span aria-hidden="true">✓</span> <span>Готово к офлайну</span>
          </p>
        )}
        {offline.message && <p className={ui.muted}>{offline.message}</p>}
      </div>
      {offline.supported && offline.optedIn && <OfflineVoiceStatus />}
    </div>
  )
}

function OfflineVoiceStatus() {
  const { preferences, voices, voiceState } = useSpeech()
  if (voiceState === 'loading') return <p className={ui.muted}>Ищем локальные голоса…</p>
  const local = voices.filter((voice) => voice.localService)
  const english = selectVoice(local, 'en', preferences)
  const russian = selectVoice(local, 'ru', preferences)
  return (
    <div className={`${ui.muted} ${css.offlineCopy}`}>
      <p id="offline-voices">Локальные голоса</p>
      <dl className={css.offlineVoices} aria-labelledby="offline-voices">
        <div>
          <dt>EN</dt>
          <dd>{english?.name ?? 'не найден'}</dd>
        </div>
        <div>
          <dt>RU</dt>
          <dd>{russian?.name ?? 'не найден'}</dd>
        </div>
      </dl>
    </div>
  )
}

function TrainingFlagControl({
  user,
  field,
  label,
  pendingLabel,
}: {
  user: User
  field:
    | 'training_auto_advance'
    | 'training_auto_check'
    | 'training_auto_mark_learned'
    | 'word_review_mode'
  label: string
  pendingLabel: string
}) {
  const locked = useRef(false)
  const [error, setError] = useState('')
  const enabled = user.preferences?.[field] === true
  const delay = user.preferences?.training_auto_check_seconds ?? DEFAULT_AUTO_CHECK_SECONDS
  const update = useMutation({
    mutationFn: ({ value, revision }: { value: boolean | number; revision: number }) =>
      typeof value === 'boolean'
        ? putTrainingAutomation(user.id, field, value, revision)
        : putTrainingAutomation(user.id, 'training_auto_check_seconds', value, revision),
    onSuccess: (result, { revision }) => {
      if (!isCurrentSession(revision, user.id)) return
      if (result.status === 'error') {
        if (result.error instanceof ApiError && result.error.status === 401) forgetSession()
        else setError(errorMessage(result.error))
      }
    },
    onSettled: () => {
      locked.current = false
    },
  })
  function save(value: boolean | number) {
    if (locked.current) return
    locked.current = true
    setError('')
    update.mutate({ value, revision: getSessionRevision() })
  }

  return (
    <div className={css.stack}>
      <label className={css.settingsChoice}>
        <input
          type="checkbox"
          checked={enabled}
          disabled={update.isPending}
          onChange={(event) => save(event.target.checked)}
        />
        {label}
      </label>
      {field === 'training_auto_check' && enabled && (
        <AutoCheckDelay key={delay} saved={delay} busy={update.isPending} onSave={save} />
      )}
      {update.isPending && <p role="status">{pendingLabel}</p>}
      {error && (
        <p className={ui.error} role="alert">
          {error} Повторите действие.
        </p>
      )}
    </div>
  )
}

function AutoCheckDelay({
  saved,
  busy,
  onSave,
}: {
  saved: number
  busy: boolean
  onSave: (seconds: number) => void
}) {
  const [draft, setDraft] = useState(String(saved))
  const seconds = Number(draft)
  const changed = seconds !== saved
  return (
    <form
      className={`${css.trainingActions} ${css.autoCheckDelay}`}
      onSubmit={(event) => {
        event.preventDefault()
        if (
          !busy &&
          changed &&
          Number.isInteger(seconds) &&
          seconds >= MIN_AUTO_CHECK_SECONDS &&
          seconds <= MAX_AUTO_CHECK_SECONDS
        )
          onSave(seconds)
      }}
    >
      <label className={ui.field}>
        <span className={ui.label}>Пауза перед автопроверкой, сек.</span>
        <input
          className={ui.input}
          type="number"
          min={MIN_AUTO_CHECK_SECONDS}
          max={MAX_AUTO_CHECK_SECONDS}
          step={1}
          required
          value={draft}
          disabled={busy}
          onChange={(event) => setDraft(event.target.value)}
        />
      </label>
      <button className={ui.button} disabled={busy || !changed}>
        Сохранить паузу
      </button>
    </form>
  )
}

function SpeechSettings() {
  const {
    preferences,
    voices,
    voiceState,
    storageError,
    syncError,
    serverVoices,
    serverState,
    status,
  } = useSpeech()
  const serverReady = serverState === 'ready'
  const englishLocale =
    englishAccentLocale(preferences.enLocale) ?? normalizeSpeechLocale(preferences.enLocale)
  const voiceLocales = [
    { lang: 'en', locale: 'en-US', label: 'US' },
    { lang: 'en', locale: 'en-GB', label: 'UK' },
    ...(!englishAccentLocale(englishLocale)
      ? [{ lang: 'en' as const, locale: englishLocale, label: 'EN' }]
      : []),
    { lang: 'ru', locale: 'ru-RU', label: 'RU' },
  ] as const
  const showServerError =
    serverState === 'unavailable' &&
    voiceLocales.some(({ lang, locale }) => languageEngine(lang, preferences, locale) !== 'browser')
  const locales = [
    ...new Set([
      'en-US',
      'en-GB',
      ...voices
        .filter((v) => normalizeSpeechLocale(v.lang).toLowerCase().split('-')[0] === 'en')
        .map((v) => englishAccentLocale(v.lang) ?? normalizeSpeechLocale(v.lang)),
    ]),
  ]
  const describe = (v: SpeechSynthesisVoice) =>
    `${v.name} (${v.lang}, ${v.localService ? 'локальный' : 'сетевой'})`
  const englishVariant = (
    <label className={css.setting}>
      <span className={css.settingLabel}>Вариант английского</span>
      <select
        className={ui.input}
        value={englishLocale}
        onChange={(e) => updateSpeechPreferences({ enLocale: e.target.value, enVoiceURI: null })}
      >
        {!locales.includes(englishLocale) && <option value={englishLocale}>{englishLocale}</option>}
        {locales.map((locale) => (
          <option key={locale} value={locale}>
            {locale === 'en-US'
              ? 'Американский (en-US)'
              : locale === 'en-GB'
                ? 'Британский (en-GB)'
                : locale}
          </option>
        ))}
      </select>
    </label>
  )
  function voiceSettings(lang: 'en' | 'ru', locale: string, label: string) {
    const accent = englishAccentLocale(locale)
    const choice = languageEngine(lang, preferences, locale)
    const isLocale = (voiceLocale: string) =>
      normalizeSpeechLocale(voiceLocale).toLowerCase() ===
      normalizeSpeechLocale(locale).toLowerCase()
    const serverOptions = serverVoices.filter((voice) => isLocale(voice.language))
    const serverAvailable = serverReady && serverOptions.length > 0
    const missingServerLocale = serverReady && !serverAvailable
    const constraintId = missingServerLocale
      ? `speech-server-missing-${label}`
      : serverState === 'loading' || showServerError
        ? 'speech-server-status'
        : undefined
    let voice: ReactNode
    let voiceWarning: string | undefined
    if (choice !== 'browser' && serverAvailable) {
      const key = serverVoiceKey(lang, locale)
      const uri = preferences[key]
      const selected = selectServerVoice(serverVoices, lang, preferences, locale)
      const storedMissing = Boolean(uri && !serverOptions.some((voice) => voice.id === uri))
      const upgraded = storedMissing && selected ? selected.id : null
      const genderLabel = { female: 'женский', male: 'мужской', nonbinary: 'небинарный' } as const
      const describeServer = (voice: (typeof serverVoices)[number]) =>
        `${voice.name} (${voice.language}, ${genderLabel[voice.gender]})`
      voice = (
        <>
          <label className={css.setting}>
            <span className={css.settingLabel}>Голос {label}</span>
            <select
              className={ui.input}
              value={upgraded ?? uri ?? ''}
              onChange={(event) => updateSpeechPreferences({ [key]: event.target.value || null })}
            >
              <option value="">Автоматически</option>
              {uri && storedMissing && !upgraded && (
                <option value={uri}>Сохранённый голос недоступен</option>
              )}
              {serverOptions.map((voice) => (
                <option key={voice.id} value={voice.id}>
                  {describeServer(voice)}
                </option>
              ))}
            </select>
          </label>
          {selected && <p className={ui.muted}>Используется: {describeServer(selected)}</p>}
        </>
      )
    } else if (choice !== 'server') {
      const key = browserVoiceKey(lang, locale)
      const uri = preferences[key]
      const exactFallback = lang === 'en' && choice === 'auto' && missingServerLocale && !accent
      const options = voices.filter((voice) =>
        accent || exactFallback
          ? isLocale(voice.lang)
          : normalizeSpeechLocale(voice.lang).toLowerCase().split('-')[0] === lang,
      )
      const selected = selectVoice(exactFallback ? options : voices, lang, preferences, locale)
      voiceWarning = selected
        ? uri && selected.voiceURI !== uri
          ? 'Запрошенный голос недоступен.'
          : undefined
        : voiceState === 'loading'
          ? 'Ожидание голосов…'
          : `Подходящий ${label} голос не найден.`
      voice = (
        <>
          <label className={css.setting}>
            <span className={css.settingLabel}>Голос {label}</span>
            <select
              className={ui.input}
              value={uri ?? ''}
              onChange={(event) => updateSpeechPreferences({ [key]: event.target.value || null })}
            >
              <option value="">Автоматически</option>
              {uri && !options.some((voice) => voice.voiceURI === uri) && (
                <option value={uri}>Сохранённый голос недоступен</option>
              )}
              {options.map((voice) => (
                <option key={voice.voiceURI} value={voice.voiceURI}>
                  {describe(voice)}
                </option>
              ))}
            </select>
          </label>
          {selected && <p className={ui.muted}>Используется: {describe(selected)}</p>}
        </>
      )
    }

    return (
      <div className={speechCss.locale} key={locale}>
        <div className={speechCss.localeActions}>
          <label className={`${css.setting} ${speechCss.source}`}>
            <span className={css.settingLabel}>Источник {label}</span>
            <select
              className={ui.input}
              value={choice}
              aria-describedby={constraintId}
              onChange={(event) => {
                const next = event.target.value
                if (!isSpeechEngine(next) || (next === 'server' && !serverAvailable)) return
                updateSpeechPreferences({ [speechEngineKey(lang, locale)]: next })
              }}
            >
              <option value="auto">Автоматически</option>
              <option value="server" disabled={!serverAvailable}>
                Сервер
              </option>
              <option value="browser">Браузер</option>
            </select>
          </label>
          <button
            type="button"
            className={ui.button}
            onClick={() =>
              speak(
                lang === 'en'
                  ? 'Hello. This is an English voice test.'
                  : 'Проверка русского голоса.',
                lang,
                { force: true, locale: accent },
              )
            }
          >
            Проверить {label}
          </button>
        </div>
        {missingServerLocale && (
          <p className={ui.muted} id={constraintId}>
            Для {label} нет серверного голоса.
            {choice === 'auto' && ' Озвучивание через браузер.'}
          </p>
        )}
        {voiceWarning && <p className={ui.muted}>{voiceWarning}</p>}
        {voice && (
          <details>
            <summary className={speechCss.summary}>Настроить голос {label}</summary>
            <div className={speechCss.voiceDetails}>{voice}</div>
          </details>
        )}
      </div>
    )
  }

  return (
    <section className={`${ui.card} ${css.stack}`} aria-labelledby="speech-heading">
      <h2 id="speech-heading">Озвучивание</h2>
      {serverState === 'loading' && (
        <p id="speech-server-status" role="status">
          Загружаем серверные голоса…
        </p>
      )}
      {showServerError && (
        <div>
          <p id="speech-server-status">
            Серверные голоса недоступны. Для автоматического источника используется голос браузера.
          </p>
          <button type="button" className={ui.button} onClick={refreshServerVoices}>
            Повторить загрузку голосов
          </button>
        </div>
      )}
      {storageError && (
        <p role="alert" className={ui.error}>
          Не удалось прочитать или сохранить настройки браузера; они действуют только до закрытия
          страницы.
        </p>
      )}
      {syncError && (
        <p role="alert" className={ui.error}>
          Не удалось сохранить озвучивание для других устройств. На этом устройстве настройки
          сохранены.
        </p>
      )}
      <div className={css.group}>{englishVariant}</div>
      <div className={speechCss.locales}>
        {voiceLocales.map(({ lang, locale, label }) => voiceSettings(lang, locale, label))}
      </div>
      {status && <p role="status">{status}</p>}
      {voiceState === 'unavailable' && voices.length === 0 && <p>Браузерные голоса не найдены.</p>}
      <div className={css.group}>
        <label className={css.setting}>
          <span className={css.settingLabel}>Скорость</span>
          <select
            className={ui.input}
            value={preferences.rate}
            onChange={(event) => {
              const rate = Number(event.target.value)
              if ((SPEECH_RATES as readonly number[]).includes(rate))
                updateSpeechPreferences({ rate: rate as SpeechRate })
            }}
          >
            <option value="0.5">Очень медленная</option>
            <option value="0.75">Медленная</option>
            <option value="1">Обычная</option>
            <option value="1.25">Быстрее</option>
            <option value="1.5">Быстрая</option>
          </select>
        </label>
        <fieldset className={css.choices}>
          <legend className={css.settingLabel}>Какие языки озвучивать</legend>
          <label className={css.settingsChoice}>
            <input
              type="checkbox"
              checked={preferences.speakEn}
              onChange={(event) => updateSpeechPreferences({ speakEn: event.target.checked })}
            />
            Английский
          </label>
          <label className={css.settingsChoice}>
            <input
              type="checkbox"
              checked={preferences.speakRu}
              onChange={(event) => updateSpeechPreferences({ speakRu: event.target.checked })}
            />
            Русский
          </label>
        </fieldset>
        <p className={ui.muted}>Снятый язык не озвучивается в словаре и на тренировке.</p>
        <label className={css.settingsChoice}>
          <input
            type="checkbox"
            checked={preferences.autoPrompt}
            onChange={(e) => updateSpeechPreferences({ autoPrompt: e.target.checked })}
          />{' '}
          Автоматически озвучивать задание
        </label>
      </div>
    </section>
  )
}
