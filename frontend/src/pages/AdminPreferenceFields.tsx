import type { SpeechPreferencesDto, Tag, TrainingPreferences } from '../api'
import ui from '../components/ui.module.css'
import { englishAccentLocale, SPEECH_RATES } from '../speech'
import type { TrainingDraft } from './adminPreferenceDraft'
import admin from './AdminUsersPage.module.css'

const MODES = {
  choice: 'Выбор ответа',
  input: 'Письменный ответ',
  matching: 'Сопоставление пар',
} satisfies Record<TrainingPreferences['mode'], string>

const ORDERS = {
  random: 'Случайный порядок',
  reviewed_desc: 'Недавно пройденные',
  reviewed_asc: 'Давно пройденные',
  created_desc: 'Недавно добавленные',
  created_asc: 'Давно добавленные',
  progress_asc: 'Сначала наименее изученные',
  progress_desc: 'Сначала наиболее изученные',
} satisfies Record<TrainingPreferences['order'], string>

export function PreferenceToggle({
  label,
  value,
  onChange,
  disabled,
}: {
  label: string
  value: boolean
  onChange: (value: boolean) => void
  disabled?: boolean
}) {
  return (
    <label className={admin.preferenceToggle}>
      <input
        type="checkbox"
        checked={value}
        disabled={disabled}
        onChange={(event) => onChange(event.target.checked)}
      />
      {label}
    </label>
  )
}

function Choice<T extends string>({
  label,
  value,
  options,
  onChange,
  disabled,
}: {
  label: string
  value: T
  options: Record<T, string>
  onChange: (value: T) => void
  disabled?: boolean
}) {
  return (
    <label className={ui.field}>
      <span className={ui.label}>{label}</span>
      <select
        className={ui.input}
        value={value}
        disabled={disabled}
        onChange={(event) => onChange(event.target.value as T)}
      >
        {(Object.keys(options) as T[]).map((id) => (
          <option value={id} key={id}>
            {options[id]}
          </option>
        ))}
      </select>
    </label>
  )
}

export function TrainingPreferenceFields({
  draft,
  tags,
  onChange,
}: {
  draft: TrainingDraft
  tags: Tag[]
  onChange: (draft: TrainingDraft) => void
}) {
  const change = (patch: Partial<TrainingDraft>) => onChange({ ...draft, ...patch })
  const missing = draft.tag_ids.filter((id) => !tags.some((tag) => tag.id === id))

  function numberField(
    field: 'size' | 'progress_min' | 'progress_max',
    label: string,
    disabled = false,
  ) {
    return (
      <label className={ui.field}>
        <span className={ui.label}>{label}</span>
        <input
          className={ui.input}
          type="number"
          min={field === 'size' ? 1 : 0}
          max={field === 'size' ? 1_000_000 : 1_000_000_000}
          value={draft[field]}
          disabled={disabled}
          onChange={(event) => change({ [field]: event.target.value })}
        />
      </label>
    )
  }

  function selectTag(id: string, checked: boolean) {
    change({
      tag_ids: checked
        ? [...draft.tag_ids, id]
        : draft.tag_ids.filter((selected) => selected !== id),
    })
  }

  return (
    <>
      <div className={admin.preferenceGrid}>
        <Choice
          label="Тип задания"
          options={MODES}
          value={draft.mode}
          onChange={(mode) =>
            change({ mode, direction: mode === 'matching' ? 'en_ru' : draft.direction })
          }
        />
        <Choice
          label="Направление"
          options={{ en_ru: 'EN → RU', ru_en: 'RU → EN' }}
          value={draft.direction}
          disabled={draft.mode === 'matching'}
          onChange={(direction) => change({ direction })}
        />
        <Choice
          label="Назначение"
          options={{ free: 'Свободная тренировка', scheduled: 'Повторение по расписанию' }}
          value={draft.purpose}
          onChange={(purpose) => change({ purpose })}
        />
        <Choice
          label="Порядок слов"
          options={ORDERS}
          value={draft.order}
          onChange={(order) => change({ order })}
        />
        {numberField('size', 'Размер занятия', draft.all)}
        <PreferenceToggle
          label="Все подходящие слова"
          value={draft.all}
          onChange={(all) => change({ all })}
        />
        {numberField('progress_min', 'Выученность от, %')}
        {numberField('progress_max', 'Выученность до, %')}
        <PreferenceToggle
          label="Добавлять новые слова при повторении"
          value={draft.include_new}
          onChange={(include_new) => change({ include_new })}
        />
        <PreferenceToggle
          label="Включать выученные слова"
          value={draft.include_learned}
          onChange={(include_learned) => change({ include_learned })}
        />
        <PreferenceToggle
          label="Перемешивать слова"
          value={draft.shuffle}
          onChange={(shuffle) => change({ shuffle })}
        />
      </div>
      {(tags.length > 0 || missing.length > 0) && (
        <fieldset className={admin.preferenceSection}>
          <legend>Теги ({draft.tag_ids.length}/20)</legend>
          <div className={admin.preferenceTags}>
            {missing.map((id, index) => (
              <PreferenceToggle
                key={id}
                label={`Недоступный тег ${index + 1}`}
                value
                onChange={(checked) => selectTag(id, checked)}
              />
            ))}
            {tags.map(({ id, name }) => (
              <PreferenceToggle
                key={id}
                label={name}
                value={draft.tag_ids.includes(id)}
                disabled={draft.tag_ids.length >= 20 && !draft.tag_ids.includes(id)}
                onChange={(checked) => selectTag(id, checked)}
              />
            ))}
          </div>
        </fieldset>
      )}
    </>
  )
}

const ENGINES = {
  auto: 'Автоматически',
  browser: 'Браузер',
  server: 'Сервер',
} satisfies Record<SpeechPreferencesDto['engine_en'], string>

export function SpeechPreferenceFields({
  draft,
  onChange,
}: {
  draft: SpeechPreferencesDto
  onChange: (draft: SpeechPreferencesDto) => void
}) {
  const change = (patch: Partial<SpeechPreferencesDto>) => onChange({ ...draft, ...patch })
  const locales = { 'en-US': 'US', 'en-GB': 'UK' } as Record<string, string>
  if (!(draft.en_locale in locales)) locales[draft.en_locale] = draft.en_locale

  return (
    <div className={admin.preferenceGrid}>
      <Choice
        label="Английский акцент"
        value={draft.en_locale}
        options={locales}
        onChange={(en_locale) => change({ en_locale })}
      />
      <label className={ui.field}>
        <span className={ui.label}>Скорость речи</span>
        <select
          className={ui.input}
          value={draft.rate}
          onChange={(event) => change({ rate: Number(event.target.value) as typeof draft.rate })}
        >
          {SPEECH_RATES.map((rate) => (
            <option value={rate} key={rate}>
              {rate}×
            </option>
          ))}
        </select>
      </label>
      <Choice
        label="Источник US"
        value={draft.engine_en_us ?? draft.engine_en}
        options={ENGINES}
        onChange={(engine_en_us) => change({ engine_en_us })}
      />
      <Choice
        label="Источник UK"
        value={draft.engine_en_gb ?? draft.engine_en}
        options={ENGINES}
        onChange={(engine_en_gb) => change({ engine_en_gb })}
      />
      {!englishAccentLocale(draft.en_locale) && (
        <Choice
          label="Источник EN"
          value={draft.engine_en}
          options={ENGINES}
          onChange={(engine_en) =>
            change({
              engine_en,
              engine_en_us: draft.engine_en_us ?? draft.engine_en,
              engine_en_gb: draft.engine_en_gb ?? draft.engine_en,
            })
          }
        />
      )}
      <Choice
        label="Источник RU"
        value={draft.engine_ru}
        options={ENGINES}
        onChange={(engine_ru) => change({ engine_ru })}
      />
      <PreferenceToggle
        label="Автоматически озвучивать задания"
        value={draft.auto_prompt}
        onChange={(auto_prompt) => change({ auto_prompt })}
      />
      <PreferenceToggle
        label="Озвучивать английский"
        value={draft.speak_en}
        onChange={(speak_en) => change({ speak_en })}
      />
      <PreferenceToggle
        label="Озвучивать русский"
        value={draft.speak_ru}
        onChange={(speak_ru) => change({ speak_ru })}
      />
    </div>
  )
}
