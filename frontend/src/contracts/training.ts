export type Direction = 'en_ru' | 'ru_en' | 'en_en'
export type TrainingMode = 'choice' | 'input' | 'cards' | 'matching' | 'cloze'
export type NewTrainingMode = Exclude<TrainingMode, 'cards' | 'cloze'>
export type TrainingPurpose = 'scheduled' | 'free'
export type CardGrade = 'again' | 'hard' | 'good' | 'easy'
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
  expected_answers?: string[]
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
