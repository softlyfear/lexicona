import { DEFAULT_TRAINING, parseTrainingPreferences, speechToDto } from '../accountPreferences'
import type { TrainingPreferences } from '../api'
import { DEFAULT_SPEECH } from '../speech'

export const DEFAULT_SPEECH_DTO = speechToDto(DEFAULT_SPEECH)

export type TrainingDraft = Omit<TrainingPreferences, 'size' | 'progress_min' | 'progress_max'> & {
  all: boolean
  size: string
  progress_min: string
  progress_max: string
}

export function trainingDraft(value: TrainingPreferences | null | undefined): TrainingDraft {
  const saved = value ?? DEFAULT_TRAINING
  return {
    ...saved,
    all: saved.size === 'all',
    size: saved.size === 'all' ? String(DEFAULT_TRAINING.size) : String(saved.size),
    progress_min: saved.progress_min === null ? '' : String(saved.progress_min),
    progress_max: saved.progress_max === null ? '' : String(saved.progress_max),
  }
}

export function parseTrainingDraft(draft: TrainingDraft) {
  function integer(value: string) {
    return /^\d+$/.test(value) ? Number(value) : NaN
  }
  const { all, size, progress_min, progress_max, ...fields } = draft
  return parseTrainingPreferences({
    ...fields,
    size: all ? 'all' : integer(size),
    progress_min: progress_min === '' ? null : integer(progress_min),
    progress_max: progress_max === '' ? null : integer(progress_max),
  })
}
