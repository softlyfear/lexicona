export type Difficulty = 'very_easy' | 'easy' | 'medium' | 'hard' | 'very_hard'
export type Direction = 'en_ru' | 'ru_en' | 'en_en'
export type TrainingMode = 'choice' | 'input' | 'cards' | 'matching' | 'cloze'
export type NewTrainingMode = Exclude<TrainingMode, 'cards' | 'cloze'>
export type TrainingPurpose = 'scheduled' | 'free'
export type CardGrade = 'again' | 'hard' | 'good' | 'easy'
export type WordSort =
  | 'created_desc'
  | 'created_asc'
  | 'headword_asc'
  | 'headword_desc'
  | 'progress_asc'
  | 'progress_desc'
export type WordTrainingFilter = 'active' | 'excluded' | 'learned' | 'all'
export type BulkWordAction = 'delete' | 'exclude' | 'learned'
export type TrainingSize = number | 'all'
export type TrainingOrder =
  | 'random'
  | 'reviewed_desc'
  | 'reviewed_asc'
  | 'created_desc'
  | 'created_asc'
  | 'progress_asc'
  | 'progress_desc'
export interface TrainingFilters {
  tag_ids?: string[]
  progress_min?: number | null
  progress_max?: number | null
  order?: TrainingOrder
  shuffle?: boolean
  include_learned?: boolean
}

export interface TrainingPreview {
  count: number
  selection_seed: string
  unavailable_reason: 'no_matching_words' | 'no_scheduled_words' | 'not_enough_words' | null
}

export interface TrainingPreferences {
  mode: NewTrainingMode
  direction: 'en_ru' | 'ru_en'
  purpose: TrainingPurpose
  include_new: boolean
  size: number | 'all'
  tag_ids: string[]
  progress_min: number | null
  progress_max: number | null
  order: TrainingOrder
  shuffle: boolean
  include_learned: boolean
}

export interface SpeechPreferencesDto {
  en_locale: string
  en_voice_uri: string | null
  en_us_voice_uri?: string | null
  en_gb_voice_uri?: string | null
  ru_voice_uri: string | null
  rate: 0.5 | 0.75 | 1 | 1.25 | 1.5
  auto_prompt: boolean
  speak_en: boolean
  speak_ru: boolean
  engine_en: 'auto' | 'server' | 'browser'
  engine_en_us?: SpeechPreferencesDto['engine_en']
  engine_en_gb?: SpeechPreferencesDto['engine_en']
  engine_ru: 'auto' | 'server' | 'browser'
  server_en_us: string | null
  server_en_gb: string | null
  server_ru: string | null
}

export interface AccountPreferences {
  training_auto_advance?: boolean
  training_auto_check?: boolean
  training_auto_check_seconds?: number
  training_auto_mark_learned?: boolean
  word_review_mode?: boolean
  training?: TrainingPreferences | null
  speech?: SpeechPreferencesDto | null
}

export interface SettingsUpdate {
  training_auto_advance?: boolean
  training_auto_check?: boolean
  training_auto_check_seconds?: number
  training_auto_mark_learned?: boolean
  word_review_mode?: boolean
  difficulty?: Difficulty
  training?: TrainingPreferences | null
  speech?: SpeechPreferencesDto | null
}

export interface User {
  id: string
  login: string
  is_admin: boolean
  ai_translation_enabled: boolean
  difficulty: Difficulty
  preferences?: AccountPreferences | null
}

export interface AdminUser {
  id: string
  login: string
  display_name: string | null
  difficulty: Difficulty
  is_admin: boolean
  is_blocked: boolean
  ai_translation_enabled: boolean
  ai_translation_override: boolean | null
}

interface AdminAiTranslationDefault {
  ai_translation_enabled: boolean
}

export type AdminProfileUpdate = Partial<Pick<AdminUser, 'display_name' | 'difficulty'>>

export interface AdminPreferencesSnapshot {
  revision: number
  preferences: AccountPreferences
}

export type AdminPreferencesUpdate = Pick<AdminPreferencesSnapshot, 'revision'> & AccountPreferences

export interface Session {
  user: User
  csrf_token: string
}

export interface RegistrationInput {
  login: string
  display_name: string
  password: string
}

export interface SourceRef {
  source_id: 'freedict-wikdict-eng-rus-2025.11.23'
  entry_id: number
  field: 'translation' | 'transcription'
  value: string
}

export interface DictionarySource {
  id: SourceRef['source_id']
  title: string
  edition: string
  license: string
  license_url: string
  source_url: string
  credits: string
}

export interface DictionaryMatch {
  entry_id: number
  headword: string
  part_of_speech: string | null
  translations: string[]
  transcriptions: string[]
  match: 'exact' | 'normalized'
}

export interface MachineTranslation {
  provider: 'deepl' | 'openrouter'
  text: string
  alternatives?: string[]
  transcription?: string | null
}

export interface GeneratedTranslations {
  provider: 'openrouter'
  translations: string[]
}

export interface DictionaryLookup {
  source: DictionarySource
  matches: DictionaryMatch[]
  spelling_suggestions?: string[]
  machine_translation?: MachineTranslation | null
  machine_transcription?: string | null
  verb_forms?: VerbForms | null
}
export interface DictionaryNotices {
  source: DictionarySource
  sha256: string
  copying: string
  tei_header: string
  transformations: string[]
}

export type TranscriptionDialect = 'US' | 'UK'

export interface VerbForms {
  past_simple: string[]
  past_participle: string[]
}

export interface VerbFormsLookup {
  verb_forms: VerbForms | null
  verb_base: string | null
}

export interface WordInput {
  headword: string
  translations: string[]
  verb_forms?: VerbForms | null
  transcription: string | null
  transcription_dialect?: TranscriptionDialect | null
  example_en: string | null
  example_ru: string | null
  note: string | null
  tags?: string[]
  source_refs?: SourceRef[]
}

export interface Tag {
  id: string
  name: string
}

export interface Word extends Omit<WordInput, 'tags'> {
  id: string
  verb_base?: string | null
  edit_revision: number
  progress: number
  is_excluded: boolean
  is_learned: boolean
  is_reviewed?: boolean
  review_token?: string | null
  created_at: string
  updated_at: string
  tags: Tag[]
}

export type WordReviewSnapshot = Required<
  Pick<Word, 'edit_revision' | 'is_learned' | 'is_excluded' | 'is_reviewed' | 'review_token'>
>

interface WordReviewOperation {
  expected: WordReviewSnapshot
  review_token: string
}

export interface AdminWord extends Omit<Word, 'edit_revision'> {
  edit_token: string
}

export type AdminWordState = Pick<AdminWord, 'is_learned' | 'is_excluded'>

export interface AdminWordSchedule {
  stage: number
  has_review: boolean
  due_at: string | null
  last_review_at: string | null
  success_streak: number
  review_count: number
  lapse_count: number
}

export interface AdminWordProgress {
  progress: number
  schedule: AdminWordSchedule | null
  reset_token: string
}

export interface AdminWordPage {
  items: AdminWord[]
  next_offset: number | null
}

export interface TrainingItem {
  id: string
  prompt: string
  options: string[]
  transcription?: string | null
  word_id?: string | null
  asks_verb_forms?: boolean
  snapshot_revision?: number
}

export interface TrainingSession {
  id: string
  mode: TrainingMode
  direction: Direction
  purpose: TrainingPurpose
  items: TrainingItem[]
}

export interface OfflinePack {
  version?: never
  id: string
  owner_id: string
  expires_at: string
  requested_size: TrainingSize
  study: { headword: string; translations: string[] }[]
  items: { id: string; prompt: string }[]
}

export interface OfflineExercise {
  id: string
  mode: 'input' | 'choice'
  direction: 'en_ru' | 'ru_en'
  items: Pick<TrainingItem, 'id' | 'prompt' | 'options'>[]
}

export type OfflinePackVersion = 2 | 3

export interface VersionedOfflinePack extends Omit<OfflinePack, 'version' | 'items'> {
  version: OfflinePackVersion
  exercises: OfflineExercise[]
}

export interface TrainingSummary {
  id: string
  total: number
  completion: {
    answered: number
    assisted: number
    skipped: number
    unavailable: number
    pending: number
  }
  first_attempt: {
    correct: number
    incorrect: number
    assisted: number
    unknown: number
    not_attempted: number
    not_applicable: number
    accuracy_percent: number | null
  }
}

export interface AdminTrainingSession {
  id: string
  mode: string
  direction: string
  purpose: string
  status: string
  created_at: string
  finished_at: string | null
  is_offline: boolean
  offline_retired?: boolean
}

export interface AdminTrainingPage {
  items: AdminTrainingSession[]
  next_offset: number | null
}

export interface AdminTrainingDetail {
  session: AdminTrainingSession
  summary: TrainingSummary
}

export interface RetryableResult {
  outcome: 'retryable'
  correct: false
  chosen_option?: number
  submitted_text?: string
  incorrect_forms?: VerbFormKey[]
  delta: number
  progress: number
}

export interface ResumedItem extends TrainingItem {
  state: 'open' | 'retryable' | 'revealed' | 'done'
  result: RetryableResult | RevealResult | TerminalResult | null
}

export interface ResumedSession extends Omit<TrainingSession, 'items'> {
  status: 'active' | 'finished'
  created_at: string
  finished_at: string | null
  requested_size: TrainingSize | null
  resume_error?: 'invalid_matching_snapshot'
  items: ResumedItem[]
}

export type StatisticsPeriod = '30d' | 'year' | 'all'
export interface Statistics {
  period: StatisticsPeriod
  history_started_at: string | null
  total_words: number
  learned_words: number
  unlearned_words: number
  total_answers: number
  correct_answers: number
  accuracy_percent: number | null
  average_answers_per_day: number
  active_days: number
  days: { date: string; answers: number; correct: number }[]
}

export interface AnswerResult {
  outcome: 'answered'
  correct: boolean
  correct_option: number
  chosen_option: number
  delta: number
  progress: number
}

export interface TextAnswerResult {
  outcome: 'answered'
  correct: boolean
  submitted_text: string
  expected_answers: string[]
  incorrect_forms?: VerbFormKey[]
  delta: number
  progress: number
}

type VerbFormKey = 'past_simple' | 'past_participle'

export interface CardRevealResult {
  outcome: 'revealed'
  expected_answers: string[]
}

export interface CardAnswerResult {
  outcome: 'answered'
  expected_answers: string[]
  grade: CardGrade
  delta: number
  progress: number
}

export interface AssistedResult {
  outcome: 'assisted'
  expected_answers: string[]
  correct_option?: number
  delta: 0
  progress: number
}

export interface SkippedResult {
  outcome: 'skipped'
  delta: 0
  progress: number
  previous_answer?: AnswerResult | TextAnswerResult
}

export interface UnavailableResult {
  outcome: 'unavailable'
  reason: 'training_state_changed' | 'word_deleted'
  delta: 0
  progress: number | null
}

export type TerminalResult =
  | AnswerResult
  | TextAnswerResult
  | CardAnswerResult
  | AssistedResult
  | SkippedResult
  | UnavailableResult
export type RevealResult = CardRevealResult | TerminalResult

export class ApiError extends Error {
  readonly status: number
  readonly sessionGeneration: number | undefined

  constructor(status: number, detail: string, sessionGeneration?: number) {
    super(detail)
    this.status = status
    this.sessionGeneration = sessionGeneration
  }
}

export interface ServerVoice {
  id: string
  name: string
  language: 'en-US' | 'en-GB' | 'ru-RU'
  gender: 'female' | 'male' | 'nonbinary'
}

// Kept in memory only: never persisted to browser storage.
let csrfToken = ''
let sessionGeneration = 0

export function setCsrfToken(token: string) {
  if (csrfToken !== token) sessionGeneration += 1
  csrfToken = token
}

export function isCurrentApiError(error: ApiError) {
  return error.sessionGeneration === undefined || error.sessionGeneration === sessionGeneration
}

export function getApiSessionGeneration() {
  return sessionGeneration
}

function withTimeout(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal | undefined {
  if (typeof AbortSignal === 'undefined' || typeof AbortSignal.timeout !== 'function') return signal
  const timeout = AbortSignal.timeout(timeoutMs)
  if (!signal) return timeout
  if (typeof AbortSignal.any === 'function') return AbortSignal.any([signal, timeout])
  // Older browsers have a timeout signal but cannot combine it. Dropping the
  // timeout lets a caller-supplied signal hang for as long as the server does.
  const controller = new AbortController()
  const abortFrom = (source: AbortSignal) => {
    if (!controller.signal.aborted) controller.abort(source.reason)
  }
  if (signal.aborted) abortFrom(signal)
  else signal.addEventListener('abort', () => abortFrom(signal), { once: true })
  if (timeout.aborted) abortFrom(timeout)
  else timeout.addEventListener('abort', () => abortFrom(timeout), { once: true })
  return controller.signal
}

async function request<T>(
  method: string,
  path: string,
  body?: unknown,
  csrfOverride?: string,
  signal?: AbortSignal,
  responseType:
    | 'json'
    | 'blob'
    | 'created'
    | 'bulk-words'
    | 'password-reset'
    | 'offline-retire'
    | 'word-progress'
    | 'word-state'
    | 'word-tag'
    | 'training-finish'
    | { tagStatus: 200 | 201 | 204 } = 'json',
  timeoutMs = 20_000,
  requestHeaders?: Record<string, string>,
): Promise<T> {
  const requestGeneration = sessionGeneration
  const headers: Record<string, string> = { ...requestHeaders }
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  if (method !== 'GET') headers['X-CSRF-Token'] = csrfOverride ?? csrfToken
  const response = await fetch(`/api${path}`, {
    method,
    headers,
    credentials: 'same-origin',
    ...(responseType === 'training-finish' ||
    responseType === 'word-state' ||
    responseType === 'word-tag' ||
    (responseType === 'word-progress' && method === 'PATCH')
      ? { redirect: 'error' }
      : {}),
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: withTimeout(signal, timeoutMs),
  })
  if (!response.ok) {
    let detail = response.statusText
    try {
      const data: unknown = await response.json()
      if (data && typeof data === 'object' && 'detail' in data && typeof data.detail === 'string')
        detail = data.detail
    } catch {}
    throw new ApiError(response.status, detail, requestGeneration)
  }
  if (typeof responseType === 'object' && response.status !== responseType.tagStatus) {
    throw new ApiError(response.status, 'tag_write_unconfirmed', requestGeneration)
  }
  if (
    (responseType === 'word-progress' ||
      responseType === 'word-state' ||
      responseType === 'word-tag' ||
      responseType === 'training-finish') &&
    response.status !== 200
  ) {
    throw new ApiError(
      response.status,
      `${responseType.replaceAll('-', '_')}_unconfirmed`,
      requestGeneration,
    )
  }
  if (responseType === 'created') {
    if (response.status !== 201) {
      throw new ApiError(response.status, 'registration_unconfirmed', requestGeneration)
    }
    return undefined as T
  }
  if (
    (responseType === 'bulk-words' ||
      responseType === 'password-reset' ||
      responseType === 'offline-retire') &&
    response.status !== 204
  ) {
    throw new ApiError(
      response.status,
      `${responseType.replaceAll('-', '_')}_unconfirmed`,
      requestGeneration,
    )
  }
  return (
    response.status === 204
      ? undefined
      : responseType === 'blob'
        ? await response.blob()
        : await response.json()
  ) as T
}

function validDifficulty(value: unknown): value is Difficulty {
  return (
    typeof value === 'string' &&
    ['very_easy', 'easy', 'medium', 'hard', 'very_hard'].includes(value)
  )
}

function validSession(value: unknown): value is Session {
  if (!value || typeof value !== 'object' || !('csrf_token' in value) || !('user' in value))
    return false
  const user = value.user
  return (
    typeof value.csrf_token === 'string' &&
    value.csrf_token.length > 0 &&
    !!user &&
    typeof user === 'object' &&
    'id' in user &&
    typeof user.id === 'string' &&
    'login' in user &&
    typeof user.login === 'string' &&
    'is_admin' in user &&
    typeof user.is_admin === 'boolean' &&
    'ai_translation_enabled' in user &&
    typeof user.ai_translation_enabled === 'boolean' &&
    'difficulty' in user &&
    validDifficulty(user.difficulty)
  )
}

async function sessionRequest(method: string, path: string, body?: unknown): Promise<Session> {
  const result = await request<unknown>(method, path, body)
  if (!validSession(result)) throw new Error('invalid_session_response')
  return result
}

const adminAccount = (userId: string) => `/admin/users/${encodeURIComponent(userId)}`
const adminTags = (userId: string) => `${adminAccount(userId)}/tags`
const adminTag = (userId: string, tagId: string) =>
  `${adminTags(userId)}/${encodeURIComponent(tagId)}`
const adminWord = (userId: string, wordId: string) =>
  `${adminAccount(userId)}/words/${encodeURIComponent(wordId)}`
const adminTraining = (userId: string) => `${adminAccount(userId)}/training/sessions`
const adminTrainingSession = (userId: string, sessionId: string) =>
  `${adminTraining(userId)}/${encodeURIComponent(sessionId)}`

function validTrainingSession(value: unknown): value is AdminTrainingSession {
  if (!value || typeof value !== 'object') return false
  const row = value as Partial<AdminTrainingSession>
  const isUtcDate = (date: unknown) =>
    typeof date === 'string' &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|\+00:00)$/.test(date) &&
    Number.isFinite(Date.parse(date))
  return (
    [row.id, row.mode, row.direction, row.purpose, row.status].every(
      (field) => typeof field === 'string' && field.length > 0,
    ) &&
    isUtcDate(row.created_at) &&
    (row.finished_at === null || isUtcDate(row.finished_at)) &&
    typeof row.is_offline === 'boolean' &&
    (row.offline_retired === undefined || typeof row.offline_retired === 'boolean')
  )
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

async function listAdminTrainingSessions(userId: string, offset: number, signal: AbortSignal) {
  const result = await request<Partial<AdminTrainingPage> | null>(
    'GET',
    `${adminTraining(userId)}?offset=${offset}&limit=50`,
    undefined,
    undefined,
    signal,
  )
  if (
    !Array.isArray(result?.items) ||
    !result.items.every(validTrainingSession) ||
    !(result.next_offset === null || (isCount(result.next_offset) && result.next_offset > offset))
  )
    throw new Error('invalid_admin_training_page')
  return result as AdminTrainingPage
}

async function getAdminTrainingSession(userId: string, sessionId: string, signal: AbortSignal) {
  const result = await request<Partial<AdminTrainingDetail> | null>(
    'GET',
    adminTrainingSession(userId, sessionId),
    undefined,
    undefined,
    signal,
  )
  const summary = result?.summary
  const completion = summary?.completion
  const first = summary?.first_attempt
  if (
    !validTrainingSession(result?.session) ||
    result.session.id !== sessionId ||
    summary?.id !== sessionId ||
    !isCount(summary.total) ||
    !completion ||
    !first ||
    ![
      completion.answered,
      completion.assisted,
      completion.skipped,
      completion.unavailable,
      completion.pending,
      first.correct,
      first.incorrect,
      first.assisted,
      first.unknown,
      first.not_attempted,
      first.not_applicable,
    ].every(isCount) ||
    !(
      first.accuracy_percent === null ||
      (typeof first.accuracy_percent === 'number' &&
        first.accuracy_percent >= 0 &&
        first.accuracy_percent <= 100)
    )
  )
    throw new Error('invalid_admin_training_detail')
  return { session: result.session, summary }
}

async function finishAdminTrainingSession(userId: string, sessionId: string) {
  const result = await request<unknown>(
    'POST',
    `${adminTrainingSession(userId, sessionId)}/finish`,
    { confirm: true },
    undefined,
    undefined,
    'training-finish',
  )
  if (
    !validTrainingSession(result) ||
    result.id !== sessionId ||
    result.status !== 'finished' ||
    result.finished_at === null ||
    result.is_offline
  )
    throw new Error('training_finish_unconfirmed')
  return result
}

function validWordSchedule(value: unknown): value is AdminWordSchedule | null {
  if (value === null) return true
  if (!value || typeof value !== 'object') return false
  const schedule = value as Partial<AdminWordSchedule>
  const validDate = (date: unknown) =>
    date === null || (typeof date === 'string' && Number.isFinite(Date.parse(date)))
  return (
    typeof schedule.has_review === 'boolean' &&
    validDate(schedule.due_at) &&
    validDate(schedule.last_review_at) &&
    [schedule.stage, schedule.success_streak, schedule.review_count, schedule.lapse_count].every(
      (count) => typeof count === 'number' && Number.isSafeInteger(count) && count >= 0,
    )
  )
}

async function adminWordProgressRequest(
  userId: string,
  wordId: string,
  options:
    | { signal: AbortSignal }
    | { resetToken: string }
    | { snapshot: AdminWordProgress; score: number },
): Promise<AdminWordProgress> {
  const path = `${adminWord(userId, wordId)}/progress`
  const result =
    'snapshot' in options
      ? await request<Partial<AdminWordProgress> | null>(
          'PATCH',
          path,
          { progress: options.score, reset_token: options.snapshot.reset_token },
          undefined,
          undefined,
          'word-progress',
        )
      : 'resetToken' in options
        ? await request<Partial<AdminWordProgress> | null>(
            'POST',
            `${path}/reset`,
            { reset_token: options.resetToken, confirm: true },
            undefined,
            undefined,
            'word-progress',
          )
        : await request<Partial<AdminWordProgress> | null>(
            'GET',
            path,
            undefined,
            undefined,
            options.signal,
            'word-progress',
          )
  if (
    typeof result?.progress !== 'number' ||
    !Number.isSafeInteger(result.progress) ||
    result.progress < 0 ||
    typeof result.reset_token !== 'string' ||
    !result.reset_token ||
    !validWordSchedule(result.schedule)
  )
    throw new Error('invalid_word_progress_response')
  const { progress, schedule, reset_token } = result
  if ('snapshot' in options) {
    const previous = options.snapshot.schedule
    if (
      progress !== options.score ||
      (progress !== options.snapshot.progress && reset_token === options.snapshot.reset_token) ||
      (schedule === null || previous === null
        ? schedule !== previous
        : (Object.keys(previous) as (keyof AdminWordSchedule)[]).some(
            (key) => previous[key] !== schedule[key],
          ))
    )
      throw new Error('word_progress_unconfirmed')
  }
  if (
    'resetToken' in options &&
    (progress !== 0 ||
      reset_token === options.resetToken ||
      schedule === null ||
      schedule.stage !== 0 ||
      schedule.has_review ||
      schedule.due_at !== null ||
      schedule.last_review_at !== null ||
      schedule.success_streak !== 0 ||
      schedule.review_count !== 0 ||
      schedule.lapse_count !== 0)
  )
    throw new Error('word_progress_unconfirmed')
  return { progress, schedule, reset_token }
}

async function updateAdminWordTag(userId: string, word: AdminWord, tag: Tag, linked: boolean) {
  const result = await request<Partial<AdminWord> | null>(
    'PATCH',
    `${adminWord(userId, word.id)}/tags/${encodeURIComponent(tag.id)}`,
    { expected_name: tag.name, linked },
    undefined,
    undefined,
    'word-tag',
    undefined,
    { 'If-Match': word.edit_token },
  )
  const expected = [...word.tags.filter(({ id }) => id !== tag.id), ...(linked ? [tag] : [])]
  if (
    result?.id !== word.id ||
    !result.edit_token ||
    typeof result.edit_token !== 'string' ||
    result.edit_token === word.edit_token ||
    !Array.isArray(result.tags) ||
    result.tags.length !== expected.length ||
    !expected.every(({ id, name }) =>
      result.tags?.some((candidate) => candidate?.id === id && candidate.name === name),
    )
  )
    throw new Error('word_tag_unconfirmed')
}

async function updateAdminWordState(userId: string, snapshot: AdminWord, state: AdminWordState) {
  const { id, edit_token, is_learned, is_excluded } = snapshot
  const result = await request<Partial<AdminWord> | null>(
    'PATCH',
    `${adminWord(userId, id)}/state`,
    {
      expected: { is_learned, is_excluded },
      state: { is_learned: state.is_learned, is_excluded: state.is_excluded },
    },
    undefined,
    undefined,
    'word-state',
    undefined,
    { 'If-Match': edit_token },
  )
  if (
    result?.id !== id ||
    result.edit_token !== edit_token ||
    typeof result.is_learned !== 'boolean' ||
    typeof result.is_excluded !== 'boolean' ||
    result.is_learned !== state.is_learned ||
    result.is_excluded !== state.is_excluded
  )
    throw new Error('word_state_unconfirmed')
  return { is_learned: result.is_learned, is_excluded: result.is_excluded }
}

async function updateAdminAccount(id: string, path: string, body: unknown): Promise<AdminUser> {
  const account = await request<Partial<AdminUser> | null>(
    'PATCH',
    `${adminAccount(id)}${path}`,
    body,
  )
  if (
    account?.id !== id ||
    typeof account.login !== 'string' ||
    (account.display_name !== null && typeof account.display_name !== 'string') ||
    typeof account.is_admin !== 'boolean' ||
    typeof account.is_blocked !== 'boolean' ||
    typeof account.ai_translation_enabled !== 'boolean' ||
    (account.ai_translation_override !== null &&
      typeof account.ai_translation_override !== 'boolean') ||
    !validDifficulty(account.difficulty)
  )
    throw new Error('invalid_admin_account_response')
  const {
    login,
    display_name,
    is_admin,
    is_blocked,
    ai_translation_enabled,
    ai_translation_override,
    difficulty,
  } = account
  return {
    id,
    login,
    display_name,
    is_admin,
    is_blocked,
    ai_translation_enabled,
    ai_translation_override,
    difficulty,
  }
}

async function adminAiTranslationDefault(
  method: 'GET' | 'PATCH',
  enabled?: boolean,
  signal?: AbortSignal,
) {
  const result = await request<Partial<AdminAiTranslationDefault> | null>(
    method,
    '/admin/users/defaults/ai-translation',
    enabled === undefined ? undefined : { ai_translation_enabled: enabled },
    undefined,
    signal,
  )
  if (
    typeof result?.ai_translation_enabled !== 'boolean' ||
    (method === 'PATCH' && result.ai_translation_enabled !== enabled)
  )
    throw new Error('invalid_admin_ai_translation_default_response')
  return { ai_translation_enabled: result.ai_translation_enabled }
}

export function newIdempotencyKey() {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  // randomUUID is restricted to secure contexts, unlike getRandomValues.
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

function trainingRevision(revision?: number): Record<string, string> | undefined {
  return revision === undefined ? undefined : { 'X-Training-Revision': String(revision) }
}

function trainingAction<T>(itemId: string, action: string, body?: unknown, revision?: number) {
  return request<T>(
    'POST',
    `/training/items/${itemId}/${action}`,
    body,
    undefined,
    undefined,
    'json',
    undefined,
    trainingRevision(revision),
  )
}

export const api = {
  listSpeechVoices: (signal?: AbortSignal) =>
    request<{ voices: ServerVoice[]; available: boolean }>(
      'GET',
      '/speech/voices',
      undefined,
      undefined,
      signal,
    ),
  synthesizeSpeech: (
    text: string,
    voiceId: string,
    rate: 0.5 | 0.75 | 1 | 1.25 | 1.5,
    signal: AbortSignal,
  ) =>
    request<Blob>(
      'POST',
      '/speech/synthesize',
      { text, voice_id: voiceId, rate },
      undefined,
      signal,
      'blob',
      40_000,
    ),
  me: () => sessionRequest('GET', '/auth/me'),
  login: (login: string, password: string) =>
    sessionRequest('POST', '/auth/login', { login, password }),
  register: async (body: RegistrationInput) => {
    const challenge = await request<{ csrf_token?: unknown } | null>('GET', '/auth/csrf')
    if (typeof challenge?.csrf_token !== 'string' || !challenge.csrf_token) {
      throw new ApiError(403, 'csrf_failed')
    }
    await request<void>('POST', '/auth/register', body, challenge.csrf_token, undefined, 'created')
  },
  logout: () => request<void>('POST', '/auth/logout'),
  logoutWithCsrf: (csrf: string) => request<void>('POST', '/auth/logout', undefined, csrf),
  changePassword: (currentPassword: string, newPassword: string) =>
    sessionRequest('POST', '/auth/change-password', {
      current_password: currentPassword,
      new_password: newPassword,
    }),
  updateSettings: (body: SettingsUpdate) => request<User>('PUT', '/auth/settings', body),

  listAdminUsers: (signal: AbortSignal) =>
    request<AdminUser[]>('GET', '/admin/users', undefined, undefined, signal),
  listAdminTrainingSessions,
  getAdminTrainingSession,
  finishAdminTrainingSession,
  setAdminUserBlocked: (id: string, isBlocked: boolean) =>
    updateAdminAccount(id, '', { is_blocked: isBlocked }),
  updateAdminUserProfile: (id: string, body: AdminProfileUpdate) =>
    updateAdminAccount(id, '/profile', body),
  getAdminAiTranslationDefault: (signal: AbortSignal) =>
    adminAiTranslationDefault('GET', undefined, signal),
  setAdminAiTranslationDefault: (enabled: boolean) => adminAiTranslationDefault('PATCH', enabled),
  setAdminUserAiTranslation: async (id: string, value: boolean | null) => {
    const updated = await updateAdminAccount(id, '/ai-translation', {
      ai_translation_override: value,
    })
    if (updated.ai_translation_override !== value) throw new Error('invalid_admin_account_response')
    return updated
  },
  getAdminUserPreferences: (id: string, signal: AbortSignal) =>
    request<AdminPreferencesSnapshot>(
      'GET',
      `${adminAccount(id)}/preferences`,
      undefined,
      undefined,
      signal,
    ),
  updateAdminUserPreferences: (id: string, body: AdminPreferencesUpdate) =>
    request<AdminPreferencesSnapshot>('PATCH', `${adminAccount(id)}/preferences`, body),
  getAdminUserPassword: async (id: string, signal: AbortSignal): Promise<string | null> => {
    const result = await request<Partial<{ password: unknown }> | null>(
      'GET',
      `${adminAccount(id)}/password`,
      undefined,
      undefined,
      signal,
    )
    if (
      !result ||
      typeof result !== 'object' ||
      Array.isArray(result) ||
      !Object.hasOwn(result, 'password') ||
      (typeof result.password !== 'string' && result.password !== null)
    )
      throw new Error('invalid_admin_password_response')
    return result.password
  },
  resetAdminUserPassword: (id: string, newPassword: string) =>
    request<void>(
      'POST',
      `${adminAccount(id)}/password`,
      { new_password: newPassword },
      undefined,
      undefined,
      'password-reset',
    ),
  searchAdminWords: (
    userId: string,
    search: { q: string; offset: number; tag?: { id: string; linked: boolean } },
    signal: AbortSignal,
  ) =>
    request<AdminWordPage>(
      'POST',
      `${adminAccount(userId)}/words/search`,
      search,
      undefined,
      signal,
    ),
  listAdminTags: (userId: string, signal: AbortSignal) =>
    request<Tag[]>('GET', adminTags(userId), undefined, undefined, signal),
  createAdminTag: (userId: string, name: string) =>
    request<Tag>('POST', adminTags(userId), { name }, undefined, undefined, { tagStatus: 201 }),
  renameAdminTag: (userId: string, snapshot: Tag, name: string) =>
    request<Tag>(
      'PUT',
      adminTag(userId, snapshot.id),
      { name, expected_name: snapshot.name },
      undefined,
      undefined,
      { tagStatus: 200 },
    ),
  deleteAdminTag: (userId: string, snapshot: Tag) =>
    request<void>(
      'POST',
      `${adminTag(userId, snapshot.id)}/delete`,
      { expected_name: snapshot.name },
      undefined,
      undefined,
      { tagStatus: 204 },
    ),
  getAdminWord: (userId: string, wordId: string, signal: AbortSignal) =>
    request<AdminWord>('GET', adminWord(userId, wordId), undefined, undefined, signal),
  updateAdminWordState,
  updateAdminWordTag,
  getAdminWordProgress: (userId: string, wordId: string, signal: AbortSignal) =>
    adminWordProgressRequest(userId, wordId, { signal }),
  resetAdminWordProgress: (userId: string, wordId: string, resetToken: string) =>
    adminWordProgressRequest(userId, wordId, { resetToken }),
  updateAdminWordProgress: (
    userId: string,
    wordId: string,
    snapshot: AdminWordProgress,
    score: number,
  ) => adminWordProgressRequest(userId, wordId, { snapshot, score }),
  createAdminWord: (userId: string, word: WordInput) =>
    request<AdminWord>('POST', `${adminAccount(userId)}/words`, word),
  updateAdminWord: (userId: string, snapshot: AdminWord, word: WordInput) =>
    request<AdminWord>(
      'PUT',
      adminWord(userId, snapshot.id),
      { word },
      undefined,
      undefined,
      'json',
      undefined,
      { 'If-Match': snapshot.edit_token },
    ),
  deleteAdminWord: (userId: string, snapshot: AdminWord) =>
    request<void>(
      'DELETE',
      adminWord(userId, snapshot.id),
      undefined,
      undefined,
      undefined,
      'json',
      undefined,
      { 'If-Match': snapshot.edit_token },
    ),

  listWords: (
    q: string,
    sort: WordSort = 'created_desc',
    training: WordTrainingFilter = 'active',
    tagIds: string[] = [],
  ) => {
    const params = new URLSearchParams({ q, sort, training })
    for (const id of tagIds) params.append('tag_id', id)
    return request<Word[]>('GET', `/words?${params}`)
  },
  lookupDictionary: (headword: string, dialect?: TranscriptionDialect) =>
    request<DictionaryLookup>(
      'POST',
      '/dictionary/lookup',
      { headword, dialect },
      undefined,
      undefined,
      'json',
      70_000,
    ),
  lookupVerbForms: (headword: string, signal: AbortSignal) =>
    request<VerbFormsLookup>('POST', '/dictionary/verb-forms', { headword }, undefined, signal),
  generateExample: (headword: string, previousExamples: string[]) =>
    request<{ example_en: string; example_ru: string }>(
      'POST',
      '/dictionary/example',
      { headword, previous_examples: previousExamples },
      undefined,
      undefined,
      'json',
      70_000,
    ),
  generateTranscription: (headword: string, dialect?: TranscriptionDialect) =>
    request<{ transcription: string }>(
      'POST',
      '/dictionary/transcription',
      { headword, dialect },
      undefined,
      undefined,
      'json',
      70_000,
    ),
  generateTranslations: async (headword: string): Promise<GeneratedTranslations> => {
    const result = await request<GeneratedTranslations>(
      'POST',
      '/dictionary/translations',
      { headword },
      undefined,
      undefined,
      'json',
      70_000,
    )
    if (
      result?.provider !== 'openrouter' ||
      !Array.isArray(result.translations) ||
      result.translations.length < 1 ||
      result.translations.length > 5 ||
      result.translations.some(
        (value) =>
          typeof value !== 'string' ||
          !value.trim() ||
          [...value.trim()].length > 200 ||
          /[\r\n]/u.test(value),
      )
    )
      throw new ApiError(503, 'translations_unavailable')
    return result
  },
  dictionaryNotices: () => request<DictionaryNotices>('GET', '/dictionary/notices'),
  listTags: () => request<Tag[]>('GET', '/tags'),
  createWord: (word: WordInput) => request<Word>('POST', '/words', word),
  getWord: (id: string) => request<Word>('GET', `/words/${id}`),
  updateWord: (id: string, word: WordInput, editRevision?: number) =>
    request<Word>(
      'PUT',
      `/words/${id}`,
      word,
      undefined,
      undefined,
      'json',
      undefined,
      editRevision === undefined ? undefined : { 'If-Match': `"${id}:${editRevision}"` },
    ),
  resetWordProgress: (id: string, progress: number) =>
    request<Word>('POST', `/words/${id}/reset-progress`, { progress }),
  deleteWord: (id: string) => request<void>('DELETE', `/words/${id}`),
  bulkWords: (ids: string[], action: BulkWordAction) =>
    request<void>(
      'POST',
      '/words/bulk',
      { ids, action },
      undefined,
      undefined,
      'bulk-words',
      undefined,
      {
        'Idempotency-Key': newIdempotencyKey(),
      },
    ),
  setWordTraining: (
    id: string,
    isExcluded: boolean,
    isReviewed?: boolean,
    review?: WordReviewOperation,
  ) =>
    request<Word>('PATCH', `/words/${id}/training`, {
      is_excluded: isExcluded,
      ...(isReviewed === undefined ? {} : { is_reviewed: isReviewed }),
      ...review,
    }),
  setWordLearned: (
    id: string,
    isLearned: boolean,
    isReviewed?: boolean,
    review?: WordReviewOperation,
  ) =>
    request<Word>('PATCH', `/words/${id}/learned`, {
      is_learned: isLearned,
      ...(isReviewed === undefined ? {} : { is_reviewed: isReviewed }),
      ...review,
    }),
  setWordReviewed: (id: string, isReviewed: boolean, review?: WordReviewOperation) =>
    request<Word>('PATCH', `/words/${id}/reviewed`, { is_reviewed: isReviewed, ...review }),

  startTraining: (
    direction: Direction,
    size: TrainingSize,
    mode: NewTrainingMode = 'choice',
    filters?: TrainingFilters,
    purpose: TrainingPurpose = 'free',
    includeNew = true,
    selectionSeed?: string,
  ) =>
    request<TrainingSession>('POST', '/training/sessions', {
      mode,
      direction,
      size,
      purpose,
      include_new: includeNew,
      selection_seed: selectionSeed,
      include_verb_forms: mode === 'input' && direction === 'ru_en' ? true : undefined,
      ...filters,
    }),
  previewTraining: (
    direction: Direction,
    size: TrainingSize,
    mode: NewTrainingMode,
    filters: TrainingFilters | undefined,
    purpose: TrainingPurpose,
    includeNew: boolean,
    signal?: AbortSignal,
  ) =>
    request<TrainingPreview>(
      'POST',
      '/training/sessions/preview',
      { mode, direction, size, purpose, include_new: includeNew, ...filters },
      undefined,
      signal,
    ),
  latestTraining: (signal?: AbortSignal) =>
    request<ResumedSession | null>(
      'GET',
      '/training/sessions/latest',
      undefined,
      undefined,
      signal,
    ),
  offlinePack: (key: string, signal?: AbortSignal) =>
    request<OfflinePack | null>('POST', '/training/offline-pack', { key }, undefined, signal),
  offlineExercisePack: (key: string, version: OfflinePackVersion, signal?: AbortSignal) =>
    request<VersionedOfflinePack | null>(
      'POST',
      '/training/offline-pack',
      { key, version },
      undefined,
      signal,
    ),
  retireOfflinePack: (key: string, version: 1 | OfflinePackVersion) =>
    request<void>(
      'POST',
      '/training/offline-pack/retire',
      { key, version },
      undefined,
      undefined,
      'offline-retire',
    ),
  getTraining: (id: string) => request<ResumedSession>('GET', `/training/sessions/${id}`),
  trainingSummary: (id: string) =>
    request<TrainingSummary>('GET', `/training/sessions/${id}/summary`),
  finishTraining: (id: string) =>
    request<{ id: string; status: 'finished'; finished_at: string }>(
      'POST',
      `/training/sessions/${id}/finish`,
    ),
  statistics: (period: StatisticsPeriod) =>
    request<Statistics>('GET', `/statistics?period=${period}`),
  updateTrainingWord: (
    itemId: string,
    before: Pick<Word, 'id' | 'edit_revision'>,
    word: WordInput,
    revision?: number,
  ) =>
    request<{ word: Word; item: ResumedItem }>(
      'PATCH',
      `/training/items/${itemId}/word`,
      word,
      undefined,
      undefined,
      'json',
      undefined,
      { 'If-Match': `"${before.id}:${before.edit_revision}"`, ...trainingRevision(revision) },
    ),
  answer: (itemId: string, option: number, revision?: number) =>
    trainingAction<TerminalResult>(itemId, 'answer', { option }, revision),
  answerText: (itemId: string, text: string, revision?: number) =>
    trainingAction<TerminalResult>(itemId, 'answer', { text }, revision),
  answerVerbForms: (
    itemId: string,
    pastSimple: string,
    pastParticiple: string,
    revision?: number,
  ) =>
    trainingAction<TerminalResult>(
      itemId,
      'answer',
      { past_simple: pastSimple, past_participle: pastParticiple },
      revision,
    ),
  letterHint: (itemId: string, text: string, revision?: number) =>
    trainingAction<{ text: string; complete: boolean }>(itemId, 'hint', { text }, revision),
  revealCard: (itemId: string) => request<RevealResult>('POST', `/training/items/${itemId}/reveal`),
  revealAnswer: (itemId: string, revision?: number) =>
    trainingAction<RevealResult>(itemId, 'reveal', undefined, revision),
  skipItem: (itemId: string, revision?: number) =>
    trainingAction<TerminalResult>(itemId, 'skip', undefined, revision),
  answerCard: (itemId: string, grade: CardGrade) =>
    request<TerminalResult>('POST', `/training/items/${itemId}/answer`, { grade }),
}

const MESSAGES: Record<string, string> = {
  invalid_credentials: 'Неверный логин или пароль.',
  invalid_current_password: 'Неверный текущий пароль.',
  too_many_attempts: 'Слишком много попыток. Попробуйте через 15 минут.',
  dictionary_timeout:
    'Поиск перевода занял слишком много времени. Попробуйте ещё раз или введите данные вручную.',
  examples_timeout:
    'Составление примера заняло слишком много времени. Попробуйте ещё раз или введите его вручную.',
  transcription_unavailable:
    'Не удалось получить транскрипцию. Попробуйте ещё раз или введите её вручную.',
  transcription_timeout:
    'Получение транскрипции заняло слишком много времени. Попробуйте ещё раз или введите её вручную.',
  translations_unavailable:
    'Не удалось получить переводы ИИ. Добавьте их вручную или повторите запрос позже.',
  translations_timeout:
    'Получение переводов ИИ заняло слишком много времени. Попробуйте ещё раз или добавьте переводы вручную.',
  ai_translation_disabled: 'ИИ-подсказки недоступны для этого аккаунта.',
  ai_service_unavailable: 'ИИ-подсказки сейчас недоступны. Заполните поле вручную.',
  openrouter_key_missing:
    'ИИ-подсказки недоступны: задайте LEXICONA_OPENROUTER_API_KEY на сервере и пересоздайте контейнер приложения.',
  ai_access_changed: 'Доступ к ИИ изменился во время запроса. Повторите действие.',
  not_enough_words: 'Нужно хотя бы 6 подходящих активных слов с различными словами и переводами.',
  no_eligible_cloze_examples:
    'Добавьте английский пример, где слово или выражение встречается ровно один раз целиком.',
  word_exists: 'Такое слово или выражение уже есть в словаре.',
  word_changed:
    'Слово изменилось в другом редакторе. Скопируйте нужные правки и откройте слово заново.',
  training_item_changed: 'Задание изменилось. Откройте занятие заново.',
  item_closed: 'Задание уже закрыто. Слово можно отредактировать в словаре.',
  word_not_found: 'Слово уже удалено.',
  tag_not_found: 'Один из выбранных тегов недоступен. Снимите его и повторите поиск.',
  tag_exists: 'Тег с таким именем уже есть.',
  tag_in_use:
    'Тег используется. Снимите его со слов в панели «Слова тега» и уберите из сохранённых настроек аккаунта.',
  no_matching_words:
    'Нет подходящих слов. Измените или очистите фильтры либо добавьте слова в словарь.',
  no_scheduled_words:
    'Сейчас нет слов для занятия по расписанию. Включите новые слова или выберите свободную практику.',
  PROGRESS_CHANGED:
    'Ответ не засчитан: слово изменилось в другом занятии. Пропустите это задание и продолжите.',
  database_busy: 'База данных занята. Попробуйте ещё раз.',
}

export function errorMessage(error: unknown): string {
  if (error instanceof ApiError)
    return (
      MESSAGES[error.message] ??
      (error.status === 429
        ? 'Слишком много запросов. Попробуйте позже.'
        : `Ошибка сервера (${error.status}).`)
    )
  if (
    error instanceof DOMException &&
    (error.name === 'TimeoutError' || error.name === 'AbortError')
  )
    return 'Превышено время ожидания. Попробуйте ещё раз.'
  return 'Нет связи с сервером.'
}
