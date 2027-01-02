import type { TrainingItem, TrainingSize } from './training'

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
