import { ApiError, type VerbForms, type Word } from './api'
import { normalizedAnswer } from './words'

export function meaningKey(headword: string, translations: string[]) {
  return JSON.stringify([normalizedAnswer(headword), translations.map(normalizedAnswer).sort()])
}

export function verbFormsKey(forms?: VerbForms | null) {
  const normalize = (variants: string[]) => [...new Set(variants.map(normalizedAnswer))].sort()
  return JSON.stringify(
    forms ? [normalize(forms.past_simple), normalize(forms.past_participle)] : [],
  )
}

export function verbFormsSequence(headword: string, forms: VerbForms) {
  return `${headword} → ${forms.past_simple.join(' / ')} → ${forms.past_participle.join(' / ')}`
}

export function verbFormsSpeech(base: string, forms: VerbForms) {
  const parts: string[] = []
  for (const form of [base, ...forms.past_simple, ...forms.past_participle]) {
    const previous = parts.at(-1)
    const joined = previous ? `${previous}, ${form}` : form
    // Let the voice pause within a phrase rather than restarting synthesis for each form.
    // Split only at form boundaries if the phrase would exceed the synthesis API limit.
    if (previous && [...joined].length <= 2000) parts[parts.length - 1] = joined
    else parts.push(form)
  }
  return parts
}

export function isWordEditConflict(error: unknown) {
  return error instanceof ApiError && error.status === 412 && error.message === 'word_changed'
}

export function wordEditOutcome(
  session: { mode: string; direction: string },
  before: Word,
  saved: Word,
): { contentChanged: boolean; note: string; transcription: string | null | undefined } {
  const sameHeadword = normalizedAnswer(before.headword) === normalizedAnswer(saved.headword)
  const sameMeaning =
    meaningKey(before.headword, before.translations) ===
    meaningKey(saved.headword, saved.translations)
  const sameVerbForms = verbFormsKey(before.verb_forms) === verbFormsKey(saved.verb_forms)
  const contentChanged = !sameMeaning || !sameVerbForms
  // IPA belongs to the English prompt. A new headword still shows the old question.
  const showTranscription =
    sameHeadword && session.mode !== 'cloze' && session.direction !== 'ru_en'
  return {
    contentChanged,
    note: contentChanged
      ? 'Правка сохранена в словаре. Это задание остаётся с прежним вопросом.'
      : 'Правка сохранена в словаре.',
    transcription: showTranscription ? saved.transcription?.trim() || null : undefined,
  }
}
