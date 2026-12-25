import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useId, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { parseTrainingPreferences, speechFromAccount, speechToDto } from '../accountPreferences'
import {
  ApiError,
  api,
  type AdminPreferencesSnapshot,
  type AdminPreferencesUpdate,
  type AdminUser,
  type Tag,
} from '../api'
import ui from '../components/ui.module.css'
import { useAutoDismiss } from '../notices'
import { AdminDraftGuard } from './AdminAccountSelection'
import { useAdminScope } from './adminAccess'
import {
  PreferenceToggle,
  SpeechPreferenceFields,
  TrainingPreferenceFields,
} from './AdminPreferenceFields'
import { DEFAULT_SPEECH_DTO, parseTrainingDraft, trainingDraft } from './adminPreferenceDraft'
import admin from './AdminUsersPage.module.css'

type Settings = { snapshot: AdminPreferencesSnapshot; tags: Tag[] }
type Notice = { text: string; kind: 'success' | 'error' | 'reload' }

function readSnapshot(result: AdminPreferencesSnapshot): AdminPreferencesSnapshot {
  const { revision, preferences } = result ?? {}
  const invalid = () => new Error('invalid_admin_preferences_response')
  if (
    !Number.isSafeInteger(revision) ||
    revision < 0 ||
    !preferences ||
    typeof preferences !== 'object' ||
    Array.isArray(preferences)
  )
    throw invalid()

  const { training, speech, training_auto_advance, training_auto_check } = preferences
  const parsedTraining = parseTrainingPreferences(training)
  const parsedSpeech = speechFromAccount(speech)
  if (
    (training != null && !parsedTraining) ||
    (speech != null && !parsedSpeech) ||
    (training_auto_advance !== undefined && typeof training_auto_advance !== 'boolean') ||
    (training_auto_check !== undefined && typeof training_auto_check !== 'boolean')
  )
    throw invalid()
  return {
    revision,
    preferences: {
      training: parsedTraining,
      speech: parsedSpeech ? speechToDto(parsedSpeech) : null,
      training_auto_advance: training_auto_advance === true,
      training_auto_check: training_auto_check === true,
    },
  }
}

function failedSave(error: unknown): Notice {
  if (error instanceof ApiError) {
    if (error.status === 412)
      return {
        kind: 'reload',
        text: 'Настройки изменились. Загрузите текущие значения и заново внесите нужные правки.',
      }
    if (error.status === 404)
      return {
        kind: 'reload',
        text:
          error.message === 'tag_not_found'
            ? 'Тег больше недоступен. Обновите настройки и список тегов.'
            : 'Аккаунт больше недоступен.',
      }
    if (error.status === 403)
      return {
        kind: 'reload',
        text: 'Не удалось подтвердить доступ. Обновите настройки.',
      }
    if (error.status === 422) return { kind: 'error', text: 'Сервер отклонил введённые настройки.' }
  }
  return {
    kind: 'reload',
    text: 'Не удалось подтвердить сохранение. Загрузите текущие значения, чтобы проверить результат.',
  }
}

export function AdminPreferencesEditor({
  account,
  blocked,
  close,
}: {
  account: AdminUser
  blocked: boolean
  close: () => void
}) {
  const scope = useAdminScope('admin-preferences')
  const key = [...scope.key, account.id]
  const queryClient = useQueryClient()
  const heading = useId()
  const headingRef = useRef<HTMLHeadingElement>(null)
  const locked = useRef(false)
  const [pending, setPending] = useState(false)
  const [notice, setNotice] = useState<Notice>()
  useAutoDismiss(notice?.kind === 'success' ? notice : null, () =>
    setNotice((current) => (current?.kind === 'success' ? undefined : current)),
  )
  const settings = useQuery({
    queryKey: key,
    queryFn: ({ signal }) =>
      scope.run(async () => {
        const [snapshot, tags] = await Promise.all([
          api.getAdminUserPreferences(account.id, signal),
          api.listAdminTags(account.id, signal),
        ])
        return { snapshot: readSnapshot(snapshot), tags }
      }, signal),
    gcTime: 0,
    networkMode: 'always',
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  })

  useLayoutEffect(() => {
    headingRef.current?.focus()
  }, [])

  async function reload() {
    if (locked.current || blocked || settings.isFetching || !scope.current()) return
    // The form stays unmounted until a fresh snapshot and its tag choices arrive.
    const result = await settings.refetch({ cancelRefetch: false })
    if (result.isSuccess && scope.current()) setNotice(undefined)
  }

  async function save(body: AdminPreferencesUpdate) {
    if (locked.current || blocked || !scope.current()) return
    locked.current = true
    setPending(true)
    setNotice(undefined)
    try {
      const snapshot = await scope.run(async () => {
        const saved = readSnapshot(await api.updateAdminUserPreferences(account.id, body))
        if (saved.revision <= body.revision) throw new Error('invalid_admin_preferences_revision')
        return saved
      })
      if (!scope.current()) return
      queryClient.setQueryData<Settings>(key, (previous) =>
        previous ? { ...previous, snapshot } : undefined,
      )
      setNotice({ text: 'Настройки сохранены.', kind: 'success' })
      headingRef.current?.focus()
    } catch (error) {
      if (scope.current()) {
        const failure = failedSave(error)
        setNotice(failure)
        if (failure.kind === 'reload') headingRef.current?.focus()
      }
    } finally {
      locked.current = false
      if (scope.current()) setPending(false)
    }
  }

  const loadError = settings.error
  const needsReload = notice?.kind === 'reload'

  return (
    <section className={`${admin.editor} ${admin.preferences}`} aria-labelledby={heading}>
      <h3 id={heading} ref={headingRef} tabIndex={-1}>
        Настройки · {account.login}
      </h3>
      {(settings.isFetching || pending) && (
        <p role="status" className={admin.notice}>
          {pending ? 'Сохраняем настройки…' : 'Загружаем настройки…'}
        </p>
      )}
      {notice && (
        <p
          role={notice.kind === 'success' ? 'status' : 'alert'}
          className={notice.kind === 'success' ? admin.notice : `${ui.error} ${admin.errorNotice}`}
        >
          {notice.text}
        </p>
      )}
      {loadError && (
        <p role="alert" className={`${ui.error} ${admin.errorNotice}`}>
          {loadError instanceof ApiError && loadError.status === 404
            ? 'Аккаунт больше недоступен.'
            : 'Не удалось загрузить настройки и теги.'}
        </p>
      )}
      {settings.data && !loadError && !needsReload ? (
        <PreferencesForm
          key={settings.data.snapshot.revision}
          settings={settings.data}
          busy={pending || blocked || settings.isFetching}
          heading={heading}
          save={save}
          close={close}
        />
      ) : (
        <div className={admin.editorActions}>
          {(needsReload || loadError) && (
            <button
              type="button"
              className={ui.button}
              disabled={settings.isFetching || blocked}
              onClick={reload}
            >
              {needsReload ? 'Загрузить текущие настройки' : 'Повторить'}
            </button>
          )}
          <button type="button" className={ui.button} onClick={close}>
            Закрыть
          </button>
        </div>
      )}
    </section>
  )
}

function Section({
  title,
  saved,
  active,
  toggle,
  children,
}: {
  title: string
  saved: boolean
  active: boolean
  toggle: () => void
  children: ReactNode
}) {
  return (
    <fieldset className={admin.preferenceSection}>
      <legend>{title}</legend>
      {active ? (
        children
      ) : (
        <p>{saved ? 'Будет сброшено при сохранении.' : 'Нет сохранённых настроек.'}</p>
      )}
      <button
        type="button"
        className={`${ui.button} ${admin.preferenceSectionAction}`}
        onClick={toggle}
      >
        {active ? `Сбросить: ${title}` : saved ? `Отменить сброс: ${title}` : `Настроить: ${title}`}
      </button>
    </fieldset>
  )
}

function PreferencesForm({
  settings,
  busy,
  heading,
  save,
  close,
}: {
  settings: Settings
  busy: boolean
  heading: string
  save: (body: AdminPreferencesUpdate) => void
  close: () => void
}) {
  const { snapshot, tags } = settings
  const initialTraining = snapshot.preferences.training ?? null
  const initialSpeech = snapshot.preferences.speech ?? null
  const [training, setTraining] = useState(() => initialTraining && trainingDraft(initialTraining))
  const [speech, setSpeech] = useState(initialSpeech)
  const [autoAdvance, setAutoAdvance] = useState(
    snapshot.preferences.training_auto_advance === true,
  )
  const [autoCheck, setAutoCheck] = useState(snapshot.preferences.training_auto_check === true)
  const [error, setError] = useState('')
  const parsedTraining = training && parseTrainingDraft(training)
  const invalidTraining = training !== null && parsedTraining === null
  const trainingChanged = JSON.stringify(parsedTraining) !== JSON.stringify(initialTraining)
  const body: AdminPreferencesUpdate = {
    revision: snapshot.revision,
    ...(trainingChanged && { training: parsedTraining }),
    ...(JSON.stringify(speech) !== JSON.stringify(initialSpeech) && { speech }),
    ...(autoAdvance !== snapshot.preferences.training_auto_advance && {
      training_auto_advance: autoAdvance,
    }),
    ...(autoCheck !== snapshot.preferences.training_auto_check && {
      training_auto_check: autoCheck,
    }),
  }
  const changed = invalidTraining || Object.keys(body).length > 1

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy || !changed) return
    if (invalidTraining) {
      setError('Проверьте размер занятия и границы выученности.')
      return
    }
    if (body.training?.tag_ids.some((id) => !tags.some((tag) => tag.id === id))) {
      setError('Снимите отметки с недоступных тегов.')
      return
    }
    setError('')
    save(body)
  }

  return (
    <form aria-labelledby={heading} method="post" onSubmit={submit} noValidate>
      <AdminDraftGuard dirty={changed} />
      <fieldset disabled={busy}>
        <Section
          title="Тренировка"
          saved={initialTraining !== null}
          active={training !== null}
          toggle={() => {
            setError('')
            setTraining(training ? null : trainingDraft(initialTraining))
          }}
        >
          {training && (
            <TrainingPreferenceFields
              draft={training}
              tags={tags}
              onChange={(next) => {
                setError('')
                setTraining(next)
              }}
            />
          )}
        </Section>
        <Section
          title="Озвучка"
          saved={initialSpeech !== null}
          active={speech !== null}
          toggle={() => setSpeech(speech ? null : (initialSpeech ?? DEFAULT_SPEECH_DTO))}
        >
          {speech && <SpeechPreferenceFields draft={speech} onChange={setSpeech} />}
        </Section>
        <fieldset className={admin.preferenceSection}>
          <legend>Автоматизация</legend>
          <PreferenceToggle
            label="Автопереход к следующему заданию"
            value={autoAdvance}
            onChange={setAutoAdvance}
          />
          <PreferenceToggle
            label="Автопроверка письменного ответа"
            value={autoCheck}
            onChange={setAutoCheck}
          />
        </fieldset>
        {error && (
          <p role="alert" className={`${ui.error} ${admin.errorNotice}`}>
            {error}
          </p>
        )}
        <div className={admin.editorActions}>
          <button type="submit" className={ui.primary} aria-disabled={!changed || busy}>
            Сохранить настройки
          </button>
          <button type="button" className={ui.button} onClick={close}>
            Закрыть
          </button>
        </div>
      </fieldset>
    </form>
  )
}
