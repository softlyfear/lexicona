export type WordSort =
  | 'created_desc'
  | 'created_asc'
  | 'headword_asc'
  | 'headword_desc'
  | 'progress_asc'
  | 'progress_desc'
export type WordTrainingFilter = 'active' | 'excluded' | 'learned' | 'all'
export type BulkWordAction = 'delete' | 'exclude' | 'learned'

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

export interface WordReviewOperation {
  expected: WordReviewSnapshot
  review_token: string
}
