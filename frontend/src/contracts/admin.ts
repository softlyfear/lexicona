import type { AccountPreferences, Difficulty } from './account'
import type { Word } from './dictionary'
import type { TrainingSummary } from './training'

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

export interface AdminAiTranslationDefault {
  ai_translation_enabled: boolean
}

export type AdminProfileUpdate = Partial<Pick<AdminUser, 'display_name' | 'difficulty'>>

export interface AdminPreferencesSnapshot {
  revision: number
  preferences: AccountPreferences
}

export type AdminPreferencesUpdate = Pick<AdminPreferencesSnapshot, 'revision'> & AccountPreferences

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
