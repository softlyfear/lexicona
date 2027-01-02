import type { TrainingPreferences } from './training'

export type Difficulty = 'very_easy' | 'easy' | 'medium' | 'hard' | 'very_hard'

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

export interface Session {
  user: User
  csrf_token: string
}

export interface RegistrationInput {
  login: string
  display_name: string
  password: string
}

export interface ServerVoice {
  id: string
  name: string
  language: 'en-US' | 'en-GB' | 'ru-RU'
  gender: 'female' | 'male' | 'nonbinary'
}
