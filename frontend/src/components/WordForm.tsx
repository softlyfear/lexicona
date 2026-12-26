import {
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from 'react'
import { AiTranslationAccess } from '../aiTranslationAccess'
import {
  api,
  ApiError,
  errorMessage,
  getApiSessionGeneration,
  type DictionaryLookup,
  type SourceRef,
  type Tag,
  type TranscriptionDialect,
  type VerbForms,
  type VerbFormsLookup,
  type Word,
  type WordInput,
} from '../api'
import { forgetSession, getSessionRevision } from '../session'
import { useAutoDismiss } from '../notices'
import { useSpeech } from '../speech'
import { meaningKey, verbFormsKey, verbFormsSpeech } from '../wordEdit'
import { normalizeTagName, normalizedAnswer, parseTranslations, tagKey } from '../words'
import css from '../pages/pages.module.css'
import { useConfirmAction } from './confirmDialogStore'
import { SpeakButton } from './ui'
import ui from './ui.module.css'
import formCss from './WordForm.module.css'

const sourceId = 'freedict-wikdict-eng-rus-2025.11.23' as const
const duplicateResetProgress = 50

const partsOfSpeech: Record<string, string> = {
  n: 'существительное',
  noun: 'существительное',
  pn: 'имя собственное',
  v: 'глагол',
  verb: 'глагол',
  adj: 'прилагательное',
  adjective: 'прилагательное',
  adv: 'наречие',
  adverb: 'наречие',
  pron: 'местоимение',
  pronoun: 'местоимение',
  prep: 'предлог',
  preposition: 'предлог',
  postposition: 'послелог',
  symbol: 'символ',
  conj: 'союз',
  conjunction: 'союз',
  int: 'междометие',
  interj: 'междометие',
  interjection: 'междометие',
  num: 'числительное',
  numeral: 'числительное',
  art: 'артикль',
  determiner: 'определитель',
  particle: 'частица',
  participle: 'причастие',
  phraseologicalunit: 'фразеологизм',
  proverb: 'пословица',
  abbreviation: 'аббревиатура',
  prefix: 'приставка',
  suffix: 'суффикс',
}
const partOfSpeech = (value: string) => partsOfSpeech[value.toLowerCase()] ?? value
const optional = (value: string) => value.trim() || null
const verbFormFields = { past_simple: 'Past Simple', past_participle: 'Past Participle' } as const
type VerbFormsDraft = Record<keyof VerbForms, string>

function toVerbFormsDraft(forms: VerbForms): VerbFormsDraft {
  return {
    past_simple: forms.past_simple.join('\n'),
    past_participle: forms.past_participle.join('\n'),
  }
}

const americanScore = (value: string) => Number(/[ɹrɚɝ]/.test(value)) + Number(value.includes('oʊ'))
const transcriptionLocales = { US: 'en-US', UK: 'en-GB' } as const
const transcriptionActions = {
  US: 'Получить американскую транскрипцию',
  UK: 'Получить британскую транскрипцию',
}
const transcriptionDialectNames = {
  AU: 'австралийская транскрипция',
  'US/UK': 'американская и британская транскрипция',
  US: 'американская транскрипция',
  UK: 'британская транскрипция',
  '≈ US': 'вероятно, американская транскрипция',
  '≈ UK': 'вероятно, британская транскрипция',
  '?': 'диалект транскрипции неизвестен',
}
const displayDialect = (dialect: string) => dialect.replace(/^≈ /u, '')

const documentedTranscriptionDialects = new Map([
  // Wiktionary: https://en.wiktionary.org/w/index.php?title=coverage&oldid=93538610#Pronunciation
  [
    'coverage',
    new Map<string, 'AU' | 'US/UK'>([
      ['/ˈkav.(ə.)ɹɪdʒ/', 'AU'],
      ['/ˈkɐv.(ə.)ɹɪdʒ/', 'AU'],
      ['/ˈkʌv.(ə.)ɹɪdʒ/', 'US/UK'],
    ]),
  ],
])

function preferredTranscription(
  matches: DictionaryLookup['matches'],
  headword: string,
  preferredDialect: TranscriptionDialect,
) {
  const { entries, dialect } = pronunciationOptions(headword, matches)
  const options = [...entries]
  const matching =
    options.find(([value]) => dialect(value) === `≈ ${preferredDialect}`) ??
    options.find(([value]) => dialect(value) === 'US/UK')
  if (matching) return { value: matching[0], entryId: matching[1] }

  const match = matches.find((item) => item.transcriptions.length > 0)
  if (!match) return null
  const value = match.transcriptions.reduce((preferred, candidate) =>
    americanScore(candidate) > americanScore(preferred) ? candidate : preferred,
  )
  return { entryId: match.entry_id, value }
}

function inferTranscriptionDialects(values: Iterable<string>) {
  const phonemic = new Set(
    Array.from(values).filter((value) => /^\/[\p{L}\p{M} .]+\/$/u.test(value)),
  )
  const rhotic = new Set<string>()
  const nonRhotic = new Set<string>()
  for (const value of phonemic) {
    // A prevocalic /r/ can occur in either dialect, including across words.
    const counterpart = value.replace(
      /([ɑɔɜ])ː?[rɹ](?=\/$| *[.ˈˌ]?[pbtdkɡgfvθðszʃʒhmnŋlɫwɹrjʧʤɾʔ])/gu,
      '$1ː',
    )
    if (counterpart !== value && phonemic.has(counterpart)) {
      rhotic.add(value)
      nonRhotic.add(counterpart)
    }
  }

  const dialects = new Map<string, '≈ US' | '≈ UK'>()
  for (const value of phonemic) {
    const us = /oʊ|[ɚɝ]/u.test(value) || rhotic.has(value)
    const uk = /əʊ|ɒ/u.test(value) || nonRhotic.has(value)
    if (us !== uk) dialects.set(value, us ? '≈ US' : '≈ UK')
  }
  return dialects
}

function pronunciationOptions(headword: string, matches: DictionaryLookup['matches']) {
  const entries = new Map<string, number>()
  for (const match of matches) {
    for (const value of match.transcriptions) {
      if (!entries.has(value)) entries.set(value, match.entry_id)
    }
  }
  const documented = documentedTranscriptionDialects.get(headword.trim().toLowerCase())
  const inferred = inferTranscriptionDialects(entries.keys())
  return { entries, dialect: (value: string) => documented?.get(value) ?? inferred.get(value) }
}

interface Props {
  word?: Omit<Word, 'edit_revision'>
  manualOnly?: boolean
  compact?: boolean
  pending: boolean
  saveBlocked?: boolean
  error: string | null
  onSubmit: (input: WordInput) => void
  onCancel: () => void
  onDirtyChange?: (dirty: boolean) => void
  onEditDuplicate?: (word: Word) => void
  onShowWord?: (word: { headword: string }) => void
  onResetWordProgress?: (word: Omit<Word, 'edit_revision'>, progress: number) => Promise<Word>
  onSetWordLearned?: (word: Omit<Word, 'edit_revision'>, isLearned: boolean) => Promise<Word>
  onSetWordExcluded?: (word: Omit<Word, 'edit_revision'>, isExcluded: boolean) => Promise<Word>
  onDeleteWord?: (word: Omit<Word, 'edit_revision'>) => Promise<void>
  availableTags: Tag[]
  tagsLoading: boolean
  tagsError: string | null
}

function OptionalWordSection({
  compact,
  label,
  children,
}: {
  compact: boolean
  label: string
  children: ReactNode
}) {
  if (!compact) return children
  return (
    <details className={formCss.optionalSection}>
      <summary>{label}</summary>
      <div className={formCss.optionalContent}>{children}</div>
    </details>
  )
}

export function WordForm(props: Props) {
  return props.manualOnly ? (
    <WordFields {...props} defaultDialect="US" />
  ) : (
    <PersonalForm {...props} />
  )
}

function PersonalForm(props: Props) {
  const { preferences } = useSpeech()
  return (
    <WordFields
      {...props}
      defaultDialect={preferences.enLocale.toLowerCase() === 'en-gb' ? 'UK' : 'US'}
    />
  )
}

function WordFields({
  word,
  manualOnly,
  compact = false,
  defaultDialect,
  pending,
  saveBlocked,
  error,
  onSubmit,
  onCancel,
  onDirtyChange,
  onEditDuplicate,
  onShowWord,
  onResetWordProgress,
  onSetWordLearned,
  onSetWordExcluded,
  onDeleteWord,
  availableTags,
  tagsLoading,
  tagsError,
}: Props & { defaultDialect: TranscriptionDialect }) {
  const aiAccess = useContext(AiTranslationAccess)
  const confirmAction = useConfirmAction()
  const [headword, setHeadword] = useState(word?.headword ?? '')
  // Undefined leaves the server default untouched; null explicitly opts out.
  const [verbFormsOverride, setVerbFormsOverride] = useState<VerbFormsDraft | null>()
  const [verbFormsLookup, setVerbFormsLookup] = useState<
    (VerbFormsLookup & { key: string }) | null
  >(null)
  const headwordKey = normalizedAnswer(headword)
  const sameHeadword = word !== undefined && normalizedAnswer(word.headword) === headwordKey
  const matchingForms = verbFormsLookup?.key === headwordKey ? verbFormsLookup : null
  const defaultForms = sameHeadword ? word.verb_forms : matchingForms?.verb_forms
  const verbBase = (sameHeadword ? word.verb_base : matchingForms?.verb_base) ?? headword.trim()
  const verbFormsDraft =
    verbFormsOverride === undefined
      ? defaultForms && toVerbFormsDraft(defaultForms)
      : verbFormsOverride
  const headwordInput = useRef<HTMLInputElement>(null)
  const verbFormsHintId = useId()
  const [translations, setTranslations] = useState(word?.translations.join('\n') ?? '')
  const translationsDraft = useRef(translations)
  const translationsRequestId = useRef(0)
  const translationsLocked = useRef(false)
  const [translationsState, setTranslationsState] = useState<
    'idle' | 'loading' | 'ready' | 'error'
  >('idle')
  const [translationsMessage, setTranslationsMessage] = useState('')
  const [aiSuggestions, setAiSuggestions] = useState<string[]>([])
  const [aiDeniedMessage, setAiDeniedMessage] = useState('')
  const [aiEnabled, setAiEnabled] = useState(aiAccess.enabled)
  const showAi = !manualOnly && aiAccess.enabled && !aiDeniedMessage
  const aiButton = useRef<HTMLButtonElement>(null)
  const translationsInput = useRef<HTMLTextAreaElement>(null)
  const translationsHelpId = useId()
  const dictionaryHeadingId = useId()
  const [{ value: transcription, savedDialect }, setTranscriptionDraft] = useState<{
    value: string
    savedDialect: TranscriptionDialect | null
  }>({
    value: word?.transcription ?? '',
    savedDialect: word?.transcription?.trim() ? (word.transcription_dialect ?? null) : null,
  })
  const [exampleEn, setExampleEn] = useState(word?.example_en ?? '')
  const [exampleRu, setExampleRu] = useState(word?.example_ru ?? '')
  const exampleEnRef = useRef(exampleEn)
  const exampleRuRef = useRef(exampleRu)
  useEffect(() => {
    exampleEnRef.current = exampleEn
  }, [exampleEn])
  useEffect(() => {
    exampleRuRef.current = exampleRu
  }, [exampleRu])
  const initialMeaning = useRef(word ? meaningKey(word.headword, word.translations) : null)
  const [note, setNote] = useState(word?.note ?? '')
  const [localError, setLocalError] = useState<string | null>(null)
  const [tags, setTags] = useState<string[]>(word?.tags.map((tag) => tag.name) ?? [])
  const [tagInput, setTagInput] = useState('')
  const [tagError, setTagError] = useState<string | null>(null)
  const [refs, setRefs] = useState<SourceRef[]>(word?.source_refs ?? [])
  const [lookup, setLookup] = useState<DictionaryLookup | null>(null)
  const [lookupState, setLookupState] = useState<'idle' | 'loading' | 'error'>('idle')
  const [lookupError, setLookupError] = useState<string | null>(null)
  const [checkingDuplicate, setCheckingDuplicate] = useState(false)
  const [duplicate, setDuplicate] = useState<{ word: Word; alert: boolean } | null>(null)
  const [managedWord, setManagedWord] = useState<Omit<Word, 'edit_revision'> | null>(() =>
    word ? { ...word } : null,
  )
  const [managementAction, setManagementAction] = useState<{
    state: 'idle' | 'pending' | 'done' | 'error'
    message?: string
  }>({ state: 'idle' })
  useAutoDismiss(managementAction.state === 'done' ? managementAction : null, () =>
    setManagementAction((current) => (current.state === 'done' ? { state: 'idle' } : current)),
  )
  const duplicateWarningId = useId()
  const duplicateRequestId = useRef(0)
  const managementActionRequestId = useRef(0)
  const submitLock = useRef(false)
  const submitGeneration = useRef(0)
  const [choiceError, setChoiceError] = useState<string | null>(null)
  const [exampleState, setExampleState] = useState<'idle' | 'loading' | 'error'>('idle')
  const [exampleGenerated, setExampleGenerated] = useState(false)
  const [exampleError, setExampleError] = useState<string | null>(null)
  const lookupRequestId = useRef(0)
  const lookupLocked = useRef(false)
  const exampleRequestId = useRef(0)
  const transcriptionRequestId = useRef(0)
  const transcriptionLocked = useRef(false)
  const [transcriptionState, setTranscriptionState] = useState<
    'idle' | 'loading' | 'ready' | 'error'
  >('idle')
  const [transcriptionError, setTranscriptionError] = useState('')
  const transcriptionId = useId()
  const transcriptionMessageId = useId()
  const revision = useRef(getSessionRevision())
  useEffect(() => {
    if (manualOnly || sameHeadword || !/^[a-z]+(?:-[a-z]+)*$/.test(headwordKey)) return
    const controller = new AbortController()
    const timer = window.setTimeout(async () => {
      try {
        const result = await api.lookupVerbForms(headwordKey, controller.signal)
        if (!controller.signal.aborted && revision.current === getSessionRevision())
          setVerbFormsLookup({ ...result, key: headwordKey })
      } catch {
        // This preview is advisory. Saving without an override still resolves forms on the server.
      }
    }, 250)
    return () => {
      window.clearTimeout(timer)
      controller.abort()
    }
  }, [headwordKey, manualOnly, sameHeadword])
  const aiRequestRevision = useRef(0)
  if (aiEnabled !== aiAccess.enabled) {
    setAiEnabled(aiAccess.enabled)
    if (aiAccess.enabled) setAiDeniedMessage('')
    setTranslationsState('idle')
    setTranslationsMessage('')
    setAiSuggestions([])
    setExampleState('idle')
    setExampleError(null)
    setTranscriptionState('idle')
    setTranscriptionError('')
    if (!aiAccess.enabled && lookup?.machine_translation?.provider === 'openrouter')
      setLookup({ ...lookup, machine_translation: null, machine_transcription: null })
  }
  useLayoutEffect(
    () => () => {
      aiRequestRevision.current++
      translationsRequestId.current++
      translationsLocked.current = false
      transcriptionLocked.current = false
      exampleRequestId.current++
    },
    [showAi],
  )
  useEffect(
    () => () => {
      lookupRequestId.current++
      lookupLocked.current = false
      exampleRequestId.current++
      submitGeneration.current++
      duplicateRequestId.current++
      managementActionRequestId.current++
      transcriptionRequestId.current++
      transcriptionLocked.current = false
      translationsRequestId.current++
      translationsLocked.current = false
    },
    [],
  )

  function changeTranslations(value: string) {
    translationsDraft.current = value
    setTranslations(value)
  }

  function invalidateTranslations() {
    translationsRequestId.current++
    translationsLocked.current = false
    setTranslationsState('idle')
    setTranslationsMessage('')
    setAiSuggestions([])
  }

  function invalidateTranscription() {
    transcriptionRequestId.current++
    transcriptionLocked.current = false
    setTranscriptionState('idle')
    setTranscriptionError('')
  }

  function handleAiDenial(error: unknown) {
    if (
      !(error instanceof ApiError) ||
      error.status !== 403 ||
      error.message !== 'ai_translation_disabled'
    )
      return false
    if (aiButton.current && document.activeElement === aiButton.current)
      translationsInput.current?.focus()
    // Invalidate sibling requests before React commits the permission change.
    aiRequestRevision.current++
    translationsRequestId.current++
    exampleRequestId.current++
    setAiDeniedMessage(errorMessage(error))
    setTranslationsState('idle')
    setExampleState('idle')
    setTranscriptionState('idle')
    aiAccess.onDenied?.()
    return true
  }

  function applyTranscription(value: string, source: TranscriptionDialect | number) {
    setTranscriptionDraft({ value, savedDialect: typeof source === 'string' ? source : null })
    setRefs((current) => {
      const remaining = current.filter((ref) => ref.field !== 'transcription')
      if (typeof source === 'string') return remaining
      return [
        ...remaining,
        { source_id: sourceId, entry_id: source, field: 'transcription' as const, value },
      ].slice(0, 20)
    })
  }

  function clearDuplicate() {
    duplicateRequestId.current++
    setDuplicate(null)
  }

  function changeHeadword(value: string) {
    invalidateTranslations()
    invalidateTranscription()
    if (normalizedAnswer(value) !== headwordKey) {
      setVerbFormsOverride(undefined)
      setVerbFormsLookup(null)
    }
    setTranscriptionDraft((current) =>
      current.savedDialect ? { ...current, savedDialect: null } : current,
    )
    lookupRequestId.current++
    lookupLocked.current = false
    exampleRequestId.current++
    clearDuplicate()
    setHeadword(value)
    setLookup(null)
    setLookupState('idle')
    setLookupError(null)
    setExampleState('idle')
    setExampleGenerated(false)
    setExampleError(null)
    setChoiceError(null)
  }

  async function checkEarlyDuplicate(value: string) {
    const id = ++duplicateRequestId.current
    const currentRevision = getSessionRevision()
    const key = normalizedAnswer(value)
    setDuplicate(null)
    if (!key || (word && normalizedAnswer(word.headword) === key)) return
    try {
      const existing = await api.listWords(value.trim(), 'created_desc', 'all')
      if (id !== duplicateRequestId.current || currentRevision !== getSessionRevision()) return
      const match = existing.find(
        (item) => item.id !== word?.id && normalizedAnswer(item.headword) === key,
      )
      setDuplicate(match ? { word: match, alert: false } : null)
    } catch {
      // This advisory check must not block lookup or manual entry; submit checks again.
    }
  }

  async function performManagementAction(
    request: () => Promise<Word | null>,
    successMessage: string,
  ) {
    if (!managedWord || pending || managementAction.state === 'pending') return
    const id = ++managementActionRequestId.current
    const currentRevision = getSessionRevision()
    const generation = getApiSessionGeneration()
    const isCurrent = () =>
      id === managementActionRequestId.current &&
      currentRevision === getSessionRevision() &&
      generation === getApiSessionGeneration()
    setManagementAction({ state: 'pending' })
    try {
      const updated = await request()
      if (!isCurrent()) return
      if (updated) setManagedWord(updated)
      setManagementAction({ state: 'done', message: successMessage })
    } catch (error) {
      if (!isCurrent()) return
      if (error instanceof ApiError && error.status === 401) {
        forgetSession()
        return
      }
      setManagementAction({ state: 'error', message: errorMessage(error) })
    }
  }

  function resetWordProgress(progress: number) {
    if (!managedWord || !onResetWordProgress) return
    const target = managedWord
    void confirmAction({
      title: `Сбросить прогресс слова «${target.headword}»?`,
      message: `Прогресс станет ${progress}%. Расписание и счётчики повторений будут сброшены. История ответов сохранится.`,
      confirmLabel: 'Сбросить',
      tone: 'danger',
    }).then((confirmed) => {
      if (!confirmed) return
      void performManagementAction(
        () => onResetWordProgress(target, progress),
        `Прогресс сброшен до ${progress}%.`,
      )
    })
  }

  function setWordLearned(isLearned: boolean) {
    if (!managedWord || !onSetWordLearned) return
    const target = managedWord
    void performManagementAction(
      () => onSetWordLearned(target, isLearned),
      isLearned ? 'Слово отмечено выученным.' : 'Отметка «выучено» снята.',
    )
  }

  function setWordExcluded(isExcluded: boolean) {
    if (!managedWord || !onSetWordExcluded) return
    const target = managedWord
    void performManagementAction(
      () => onSetWordExcluded(target, isExcluded),
      isExcluded ? 'Слово исключено из обучения.' : 'Слово возвращено в обучение.',
    )
  }

  function deleteWord() {
    if (!managedWord || !onDeleteWord) return
    const target = managedWord
    void confirmAction({
      title: `Удалить «${target.headword}»?`,
      message: 'Прогресс по слову тоже удалится.',
      confirmLabel: 'Удалить',
      tone: 'danger',
    }).then((confirmed) => {
      if (!confirmed) return
      void performManagementAction(async () => {
        await onDeleteWord(target)
        return null
      }, 'Слово удалено.')
    })
  }

  async function findSuggestions(value = headword) {
    if (
      translationsLocked.current ||
      transcriptionLocked.current ||
      lookupLocked.current ||
      pending
    )
      return
    lookupLocked.current = true
    invalidateTranscription()
    const lookupTranscriptionRequestId = transcriptionRequestId.current
    const lookupAiRevision = aiRequestRevision.current
    void checkEarlyDuplicate(value)
    const id = ++lookupRequestId.current
    const currentRevision = getSessionRevision()
    revision.current = currentRevision
    setLookup(null)
    setChoiceError(null)
    setLookupState('loading')
    setLookupError(null)
    try {
      const result =
        defaultDialect === 'US'
          ? await api.lookupDictionary(value.trim())
          : await api.lookupDictionary(value.trim(), 'UK')
      if (id !== lookupRequestId.current || currentRevision !== getSessionRevision()) return
      const matches = result.matches.map((match) => ({
        ...match,
        translations: [
          ...new Set(match.translations.map((value) => value.replaceAll('\u0301', ''))),
        ],
      }))
      const aiAllowed = showAi && lookupAiRevision === aiRequestRevision.current
      let machineTranslation =
        !aiAllowed && result.machine_translation?.provider === 'openrouter'
          ? null
          : result.machine_translation
      if (machineTranslation) {
        const values = [
          ...new Set(
            [machineTranslation.text, ...(machineTranslation.alternatives ?? [])].map((value) =>
              value.replaceAll('\u0301', ''),
            ),
          ),
        ]
        machineTranslation = {
          ...machineTranslation,
          text: values[0],
          alternatives: values.slice(1),
          transcription: aiAllowed ? machineTranslation.transcription : null,
        }
      }
      const machineTranscription = aiAllowed ? result.machine_transcription : null
      setLookup({
        ...result,
        matches,
        machine_translation: machineTranslation,
        machine_transcription: machineTranscription,
      })
      if (lookupTranscriptionRequestId === transcriptionRequestId.current) {
        const preferred = preferredTranscription(matches, value, defaultDialect)
        const generated =
          machineTranslation?.transcription?.trim() || machineTranscription?.trim() || ''
        if (preferred) {
          applyTranscription(preferred.value, preferred.entryId)
          if (preferred.value !== transcription || savedDialect) onDirtyChange?.(true)
        } else if (generated) {
          applyTranscription(generated, defaultDialect)
          if (generated !== transcription || savedDialect !== defaultDialect) onDirtyChange?.(true)
        }
      }
      setLookupState('idle')
    } catch (error) {
      if (id !== lookupRequestId.current || currentRevision !== getSessionRevision()) return
      if (error instanceof ApiError && error.status === 401) {
        forgetSession()
        return
      }
      if (error instanceof ApiError && error.message === 'dictionary_timeout')
        setLookupError(errorMessage(error))
      setLookupState('error')
    } finally {
      if (id === lookupRequestId.current) lookupLocked.current = false
    }
  }

  async function generateTranscription() {
    if (
      !showAi ||
      transcriptionLocked.current ||
      translationsLocked.current ||
      !headword.trim() ||
      transcription.trim() ||
      lookupLocked.current ||
      pending ||
      checkingDuplicate
    )
      return
    transcriptionLocked.current = true
    const id = ++transcriptionRequestId.current
    const requestAiRevision = aiRequestRevision.current
    const currentRevision = getSessionRevision()
    const isCurrent = () =>
      id === transcriptionRequestId.current &&
      currentRevision === getSessionRevision() &&
      requestAiRevision === aiRequestRevision.current
    setTranscriptionState('loading')
    setTranscriptionError('')
    try {
      const result =
        defaultDialect === 'US'
          ? await api.generateTranscription(headword.trim())
          : await api.generateTranscription(headword.trim(), 'UK')
      if (!isCurrent()) return
      applyTranscription(result.transcription, defaultDialect)
      onDirtyChange?.(true)
      setTranscriptionState('ready')
    } catch (error) {
      if (!isCurrent()) return
      if (error instanceof ApiError && error.status === 401) {
        forgetSession()
        return
      }
      if (handleAiDenial(error)) return
      setTranscriptionError(errorMessage(error))
      setTranscriptionState('error')
    } finally {
      if (id === transcriptionRequestId.current) transcriptionLocked.current = false
    }
  }

  async function selectSpelling(value: string) {
    changeHeadword(value)
    onDirtyChange?.(true)
    await findSuggestions(value)
  }

  async function generateTranslations() {
    if (
      !showAi ||
      translationsLocked.current ||
      lookupLocked.current ||
      transcriptionLocked.current ||
      pending ||
      checkingDuplicate ||
      !headword.trim() ||
      parseTranslations(translationsDraft.current).length >= 10
    )
      return
    translationsLocked.current = true
    const id = ++translationsRequestId.current
    const currentRevision = getSessionRevision()
    const generation = getApiSessionGeneration()
    const isCurrent = () =>
      id === translationsRequestId.current &&
      currentRevision === getSessionRevision() &&
      generation === getApiSessionGeneration()
    revision.current = currentRevision
    setTranslationsState('loading')
    setTranslationsMessage('')
    setAiSuggestions([])
    try {
      const result = await api.generateTranslations(headword.trim())
      if (!isCurrent()) return
      const latest = translationsDraft.current
      const current = parseTranslations(latest)
      const seen = new Set(current.map(normalizedAnswer))
      const additions = result.translations
        .map((value) => value.trim())
        .filter((value) => {
          const key = normalizedAnswer(value)
          if (!key || seen.has(key)) return false
          seen.add(key)
          return true
        })
      if (
        current.length + additions.length > 10 ||
        current.some((value) => [...value].length > 200)
      ) {
        setAiSuggestions(additions)
        setTranslationsMessage(
          'Текст не изменён: максимум 10 переводов по 200 символов. Освободите место или выберите нужные варианты ниже.',
        )
      } else if (additions.length === 0) {
        setTranslationsMessage('Все предложенные переводы уже есть в черновике. Текст не изменён.')
      } else {
        changeTranslations(
          `${latest}${latest && !latest.endsWith('\n') ? '\n' : ''}${additions.join('\n')}`,
        )
        onDirtyChange?.(true)
      }
      setTranslationsState('ready')
    } catch (error) {
      if (!isCurrent()) return
      if (error instanceof ApiError && error.status === 401) {
        forgetSession()
        return
      }
      if (handleAiDenial(error)) return
      setTranslationsMessage(errorMessage(error))
      setTranslationsState('error')
    } finally {
      if (id === translationsRequestId.current) translationsLocked.current = false
    }
  }

  async function addExample(mode: 'append' | 'replace' = 'replace') {
    if (!showAi || !headword.trim() || exampleState === 'loading') return
    const id = ++exampleRequestId.current
    const currentRevision = getSessionRevision()
    revision.current = currentRevision
    const snapshotEn = exampleEn
    const snapshotRu = exampleRu
    setExampleState('loading')
    setExampleError(null)
    try {
      const previousExamples = exampleEn
        .split(/\n\s*\n/u)
        .map((example) => example.trim())
        .filter(Boolean)
      const result = await api.generateExample(headword.trim(), previousExamples)
      if (id !== exampleRequestId.current || currentRevision !== getSessionRevision()) return
      if (
        previousExamples.some(
          (example) => example.toLocaleLowerCase() === result.example_en.toLocaleLowerCase(),
        )
      ) {
        setExampleState('error')
        setExampleError('DeepSeek повторил прежний пример. Попробуйте ещё раз; текст не изменён.')
        return
      }
      const currentEn = exampleEnRef.current
      const currentRu = exampleRuRef.current
      if (mode === 'replace' && (currentEn !== snapshotEn || currentRu !== snapshotRu)) {
        setExampleState('error')
        setExampleError('Текст изменён вручную. Сгенерированный пример не применён.')
        return
      }
      const append = (current: string, addition: string) =>
        mode === 'append' && current.trim() ? `${current.trimEnd()}\n\n${addition}` : addition
      const nextEn = append(currentEn, result.example_en)
      const nextRu = append(currentRu, result.example_ru)
      if (nextEn.length > 2000 || nextRu.length > 2000) {
        setExampleState('error')
        setExampleError('Примеры не помещаются в поля: максимум 2000 символов. Текст не изменён.')
        return
      }
      exampleEnRef.current = nextEn
      exampleRuRef.current = nextRu
      setExampleEn(nextEn)
      setExampleRu(nextRu)
      onDirtyChange?.(true)
      setExampleGenerated(true)
      setExampleState('idle')
    } catch (error) {
      if (id !== exampleRequestId.current || currentRevision !== getSessionRevision()) return
      if (error instanceof ApiError && error.status === 401) {
        forgetSession()
        return
      }
      if (handleAiDenial(error)) return
      if (
        error instanceof ApiError &&
        ['examples_timeout', 'provider_rate_limited', 'ai_access_changed'].includes(error.message)
      )
        setExampleError(errorMessage(error))
      setExampleState('error')
    }
  }

  function chooseTranslation(value: string, entryId: number | null, preserveDraft = false) {
    if (revision.current !== getSessionRevision()) return
    const current = parseTranslations(translationsDraft.current)
    if (current.some((item) => normalizedAnswer(item) === normalizedAnswer(value))) {
      setChoiceError('Такой перевод уже добавлен.')
      return
    }
    if (current.length >= 10) {
      setChoiceError('Можно добавить не больше 10 переводов.')
      return
    }
    const latest = translationsDraft.current
    changeTranslations(
      preserveDraft
        ? `${latest}${latest && !latest.endsWith('\n') ? '\n' : ''}${value}`
        : [...current, value].join('\n'),
    )
    onDirtyChange?.(true)
    setChoiceError(null)
    if (entryId !== null) {
      setRefs((current) =>
        [
          ...current,
          { source_id: sourceId, entry_id: entryId, field: 'translation' as const, value },
        ].slice(0, 20),
      )
    }
    return true
  }

  function addTag(raw: string) {
    const name = normalizeTagName(raw)
    if (!name || Array.from(name).length > 80) {
      setTagError('Имя тега должно содержать от 1 до 80 символов.')
      return
    }
    if (tags.some((tag) => tagKey(tag) === tagKey(name))) {
      setTagError('Этот тег уже выбран.')
      return
    }
    if (tags.length >= 20) {
      setTagError('Можно выбрать не больше 20 тегов.')
      return
    }
    const existing = availableTags.find((tag) => tagKey(tag.name) === tagKey(name))
    setTags((current) => [...current, existing?.name ?? name])
    onDirtyChange?.(true)
    setTagInput('')
    setTagError(null)
  }

  function cancel() {
    invalidateTranslations()
    invalidateTranscription()
    clearDuplicate()
    lookupRequestId.current++
    lookupLocked.current = false
    exampleRequestId.current++
    submitGeneration.current++
    submitLock.current = false
    setCheckingDuplicate(false)
    onCancel()
  }

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (
      submitLock.current ||
      pending ||
      managementAction.state === 'pending' ||
      saveBlocked ||
      transcriptionLocked.current ||
      translationsLocked.current
    )
      return
    submitLock.current = true
    const requestId = ++submitGeneration.current
    const head = headword.trim()
    const lines = translations
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
    if (!head || lines.length === 0) {
      setLocalError('Нужно слово и хотя бы один перевод.')
      submitLock.current = false
      return
    }
    if (!normalizedAnswer(head) || lines.some((line) => !normalizedAnswer(line))) {
      setLocalError('Слово и переводы не могут состоять только из точки.')
      submitLock.current = false
      return
    }
    const parsed = parseTranslations(translations)
    if (parsed.length === 0) {
      setLocalError('Нужно слово и хотя бы один перевод.')
      submitLock.current = false
      return
    }
    if (parsed.length > 10) {
      setLocalError('Не больше 10 переводов.')
      submitLock.current = false
      return
    }
    if (parsed.some((value) => [...value].length > 200)) {
      setLocalError('Каждый перевод — не больше 200 символов.')
      submitLock.current = false
      return
    }
    const simpleText = verbFormsDraft?.past_simple ?? ''
    const participleText = verbFormsDraft?.past_participle ?? ''
    const pastSimple = parseTranslations(simpleText)
    const pastParticiple = parseTranslations(participleText)
    if (
      [simpleText, participleText].some((text) =>
        text.split('\n').some((line) => line.trim() && !normalizedAnswer(line)),
      )
    ) {
      setLocalError('Вариант формы глагола не может состоять только из точки.')
      submitLock.current = false
      return
    }
    if (Boolean(pastSimple.length) !== Boolean(pastParticiple.length)) {
      setLocalError('Заполните обе формы глагола или удалите их.')
      submitLock.current = false
      return
    }
    if (
      [pastSimple, pastParticiple].some(
        (variants) => variants.length > 10 || variants.some((value) => [...value].length > 99),
      )
    ) {
      setLocalError('Для каждой формы — до 10 вариантов по 99 символов.')
      submitLock.current = false
      return
    }
    const verbForms = pastSimple.length
      ? { past_simple: pastSimple, past_participle: pastParticiple }
      : null
    const verbFormsChanged =
      verbFormsOverride !== undefined && verbFormsKey(verbForms) !== verbFormsKey(word?.verb_forms)
    setLocalError(null)
    const key = normalizedAnswer(head)
    // The server skips this check when the normalized headword stays the same,
    // so a note on an already duplicated row can still be saved.
    const headwordUnchanged = word !== undefined && normalizedAnswer(word.headword) === key
    if (!manualOnly && !headwordUnchanged) {
      duplicateRequestId.current++
      setCheckingDuplicate(true)
      try {
        // Learned and excluded rows stay in this list. The open dictionary view does not.
        const existing = await api.listWords(head, 'created_desc', 'all')
        if (requestId !== submitGeneration.current) return
        const match = existing.find(
          (item) => item.id !== word?.id && normalizedAnswer(item.headword) === key,
        )
        if (match) {
          setLocalError(null)
          setDuplicate({ word: match, alert: true })
          submitLock.current = false
          return
        }
        setDuplicate(null)
      } catch {
        // The server still rejects a duplicate when this lookup fails.
        if (requestId !== submitGeneration.current) return
      } finally {
        if (requestId === submitGeneration.current) setCheckingDuplicate(false)
      }
    }
    if (requestId !== submitGeneration.current) return
    if (
      !manualOnly &&
      initialMeaning.current !== null &&
      (meaningKey(head, parsed) !== initialMeaning.current || verbFormsChanged)
    ) {
      const confirmed = await confirmAction({
        title: verbFormsChanged ? 'Изменить формы глагола?' : 'Изменить слово или переводы?',
        message: verbFormsChanged
          ? 'Изменение форм глагола сбросит прогресс.'
          : 'Изменение слова или набора переводов сбросит прогресс.',
        confirmLabel: 'Сохранить',
        tone: 'danger',
      })
      if (!confirmed) {
        submitLock.current = false
        return
      }
      if (requestId !== submitGeneration.current) return
    }
    const ipa = optional(transcription)
    const dialect = (ipa && savedDialect) || (word?.transcription_dialect ? null : undefined)
    onSubmit({
      headword: head,
      translations: parsed,
      ...(verbFormsOverride !== undefined && { verb_forms: verbForms }),
      transcription: ipa,
      ...(dialect !== undefined && { transcription_dialect: dialect }),
      example_en: optional(exampleEn),
      example_ru: optional(exampleRu),
      note: optional(note),
      tags,
      source_refs: refs.filter((ref) =>
        ref.field === 'translation' ? parsed.includes(ref.value) : ipa === ref.value,
      ),
    })
    if (requestId === submitGeneration.current) submitLock.current = false
  }

  const selectedTranslations = new Set(parseTranslations(translations).map(normalizedAnswer))
  const { entries: dictionaryTranscriptions, dialect: dictionaryDialect } = pronunciationOptions(
    headword,
    lookup?.matches ?? [],
  )
  const trimmedTranscription = transcription.trim()
  const manualDialect =
    trimmedTranscription && !dictionaryTranscriptions.has(trimmedTranscription)
      ? inferTranscriptionDialects([trimmedTranscription]).get(trimmedTranscription)
      : undefined
  const currentDialect =
    savedDialect ?? dictionaryDialect(trimmedTranscription) ?? manualDialect ?? '?'
  const currentDialectLabel = displayDialect(currentDialect)
  const showTranscriptionDialect = currentDialect !== '?'
  const spokenDialect =
    currentDialectLabel === 'US' || currentDialectLabel === 'UK'
      ? currentDialectLabel
      : defaultDialect
  const transcriptionAction = transcriptionActions[defaultDialect]
  const machine =
    lookup?.machine_translation?.provider === 'openrouter' && !showAi
      ? null
      : lookup?.machine_translation
  const machineChoices = machine ? [machine.text, ...(machine.alternatives ?? [])] : []
  const spokenPast = parseTranslations(verbFormsDraft?.past_simple ?? '')
  const spokenParticiple = parseTranslations(verbFormsDraft?.past_participle ?? '')
  const speaksForms = spokenPast.length > 0 && spokenParticiple.length > 0

  function translationChoice(value: string, entryId: number | null, generated = false) {
    const added = selectedTranslations.has(normalizedAnswer(value))
    const full =
      generated &&
      (selectedTranslations.size >= 10 ||
        parseTranslations(translations).some((value) => [...value].length > 200))
    return (
      <button
        type="button"
        className={`${ui.button} ${formCss.suggestionButton}`}
        key={value}
        disabled={added || full}
        data-added={added ? '' : undefined}
        title={
          added
            ? 'Уже в списке'
            : full
              ? 'Максимум 10 переводов по 200 символов. Сначала исправьте список.'
              : 'Добавить перевод'
        }
        onClick={() => {
          const added = chooseTranslation(value, entryId, generated)
          if (generated && added) setTranslationsMessage('')
        }}
      >
        <span className={formCss.choiceIcon} aria-hidden="true">
          {added ? '✓' : '+'}
        </span>
        <span>{value}</span>
      </button>
    )
  }
  const message = saveBlocked ? error : (localError ?? error)
  return (
    <form
      className={`${ui.card} ${css.form} ${compact ? formCss.compactForm : ''}`}
      onSubmit={submit}
      onChange={() => onDirtyChange?.(true)}
      aria-label="Слово"
      autoComplete={manualOnly ? 'off' : undefined}
      spellCheck={manualOnly ? false : undefined}
    >
      <div className={formCss.fieldArea}>
        <fieldset
          className={formCss.fields}
          disabled={checkingDuplicate || (manualOnly && pending)}
        >
          <div className={formCss.lookupFields}>
            <div className={formCss.headword}>
              <label className={ui.field}>
                <span className={ui.label}>Слово или выражение (EN)</span>
                <input
                  ref={headwordInput}
                  className={ui.input}
                  value={headword}
                  aria-describedby={duplicate ? duplicateWarningId : undefined}
                  onChange={(e) => changeHeadword(e.target.value)}
                  maxLength={200}
                  lang="en"
                  autoCapitalize="none"
                  autoFocus
                  required
                />
              </label>
              {!manualOnly && (
                <SpeakButton
                  text={
                    speaksForms
                      ? verbFormsSpeech(verbBase, {
                          past_simple: spokenPast,
                          past_participle: spokenParticiple,
                        })
                      : headword.trim()
                  }
                  lang="en-US"
                  aria-label={
                    speaksForms
                      ? `Озвучить формы «${headword.trim()}»`
                      : `Произнести EN «${headword.trim()}»`
                  }
                  disabled={!headword.trim()}
                />
              )}
            </div>
            <div className={ui.field}>
              <label className={ui.label} htmlFor={transcriptionId}>
                Транскрипция
              </label>
              <div className={formCss.transcriptionRow}>
                <input
                  id={transcriptionId}
                  className={ui.input}
                  value={transcription}
                  aria-describedby={
                    transcriptionState !== 'idle' ? transcriptionMessageId : undefined
                  }
                  onChange={(event) => {
                    const value = event.currentTarget.value
                    invalidateTranscription()
                    setTranscriptionDraft({ value, savedDialect: null })
                    setRefs((current) =>
                      current.filter(
                        (ref) => ref.field !== 'transcription' || ref.value === value.trim(),
                      ),
                    )
                  }}
                  maxLength={300}
                />
                {showAi && (showTranscriptionDialect || !trimmedTranscription) && (
                  <button
                    type="button"
                    className={`${ui.button} ${formCss.transcriptionButton}`}
                    data-filled={trimmedTranscription ? '' : undefined}
                    aria-label={
                      trimmedTranscription
                        ? `${currentDialectLabel} — ${transcriptionDialectNames[currentDialect]}`
                        : `${transcriptionAction} (${defaultDialect})`
                    }
                    title={
                      trimmedTranscription
                        ? 'Чтобы получить транскрипцию, сначала очистите поле.'
                        : transcriptionAction
                    }
                    disabled={
                      !headword.trim() ||
                      !!trimmedTranscription ||
                      transcriptionState === 'loading' ||
                      lookupState === 'loading' ||
                      translationsState === 'loading' ||
                      pending
                    }
                    onClick={() => void generateTranscription()}
                  >
                    {trimmedTranscription ? currentDialectLabel : defaultDialect}
                  </button>
                )}
                {!manualOnly && !showAi && trimmedTranscription && showTranscriptionDialect && (
                  <span title={transcriptionDialectNames[currentDialect]}>
                    {currentDialectLabel}
                  </span>
                )}
                {!manualOnly && trimmedTranscription && headword.trim() && (
                  <SpeakButton
                    text={headword.trim()}
                    lang="en-US"
                    locale={transcriptionLocales[spokenDialect]}
                    aria-label={`Произнести «${headword.trim()}» (${spokenDialect})`}
                  />
                )}
              </div>
            </div>
            {!manualOnly && (
              <button
                type="button"
                className={`${ui.button} ${formCss.dictionaryButton} ${formCss.lookupButton}`}
                disabled={
                  !headword.trim() ||
                  lookupState === 'loading' ||
                  transcriptionState === 'loading' ||
                  translationsState === 'loading'
                }
                onClick={() => findSuggestions()}
              >
                Подобрать перевод и транскрипцию
              </button>
            )}
            {(dictionaryTranscriptions.size > 1 || transcriptionState !== 'idle') && (
              <div className={`${ui.field} ${formCss.transcriptionDetails}`}>
                {dictionaryTranscriptions.size > 1 && (
                  <label className={ui.field}>
                    <span className={ui.label}>Варианты транскрипции</span>
                    <select
                      className={ui.input}
                      value={
                        dictionaryTranscriptions.has(trimmedTranscription)
                          ? trimmedTranscription
                          : ''
                      }
                      disabled={pending}
                      onChange={(event) => {
                        const value = event.currentTarget.value
                        const entryId = dictionaryTranscriptions.get(value)
                        if (entryId === undefined || revision.current !== getSessionRevision())
                          return
                        invalidateTranscription()
                        applyTranscription(value, entryId)
                      }}
                    >
                      <option value="" disabled>
                        Выберите вариант
                      </option>
                      {Array.from(dictionaryTranscriptions.keys(), (value) => {
                        const dialect = dictionaryDialect(value)
                        const label = dialect ? `${displayDialect(dialect)} · ${value}` : value
                        return (
                          <option
                            key={value}
                            value={value}
                            aria-label={
                              dialect === '≈ US' || dialect === '≈ UK'
                                ? `${label} — ${transcriptionDialectNames[dialect]}`
                                : undefined
                            }
                          >
                            {label}
                          </option>
                        )
                      })}
                    </select>
                  </label>
                )}
                {transcriptionState !== 'idle' && (
                  <p
                    id={transcriptionMessageId}
                    className={transcriptionState === 'error' ? ui.error : ui.muted}
                    role={transcriptionState === 'error' ? 'alert' : 'status'}
                  >
                    {transcriptionState === 'loading'
                      ? 'Получаем транскрипцию…'
                      : transcriptionState === 'error'
                        ? transcriptionError
                        : 'Транскрипция добавлена в черновик. Проверьте её и сохраните слово.'}
                  </p>
                )}
              </div>
            )}
          </div>
          <div className={formCss.dictionary}>
            {duplicate && (
              <div className={formCss.duplicateNotice}>
                <p
                  id={duplicateWarningId}
                  role={duplicate.alert ? 'alert' : 'status'}
                  className={ui.error}
                >
                  {errorMessage(new ApiError(409, 'word_exists'))}
                </p>
                <p className={ui.muted}>
                  Прогресс: <strong>{Math.min(100, duplicate.word.progress)}%</strong>
                  {duplicate.word.is_learned && ' · Выучено'}
                  {duplicate.word.is_excluded && ' · Исключено из обучения'}
                  {!duplicate.word.is_learned && !duplicate.word.is_excluded && ' · В обучении'}
                </p>
                {onEditDuplicate && (
                  <button
                    type="button"
                    className={ui.primary}
                    disabled={pending || managementAction.state === 'pending'}
                    onClick={() => onEditDuplicate(duplicate.word)}
                  >
                    Редактировать слово
                  </button>
                )}
              </div>
            )}
            {lookupState === 'loading' && <p role="status">Ищем в словаре…</p>}
            {lookupState === 'error' && (
              <p role="alert">
                {lookupError ??
                  'Словарь недоступен. Попробуйте ещё раз или введите данные вручную.'}
              </p>
            )}
            {lookup &&
              lookup.matches.length === 0 &&
              lookup.spelling_suggestions &&
              lookup.spelling_suggestions.length > 0 && (
                <section aria-label="Возможные исправления" className={formCss.suggestionPanel}>
                  <h2 className={ui.label}>Возможные исправления</h2>
                  <p className={ui.muted}>Точного совпадения нет.</p>
                  <div className={formCss.choices}>
                    {lookup.spelling_suggestions.map((value) => (
                      <button
                        type="button"
                        className={`${ui.button} ${formCss.suggestionButton}`}
                        key={value}
                        disabled={
                          transcriptionState === 'loading' || translationsState === 'loading'
                        }
                        onClick={() => selectSpelling(value)}
                      >
                        {value}
                      </button>
                    ))}
                  </div>
                </section>
              )}
            {lookup &&
              lookup.matches.length === 0 &&
              !lookup.spelling_suggestions?.length &&
              (machine ? (
                <p role="status">
                  Слова нет в локальном словаре. Проверьте написание или используйте машинный
                  перевод.
                </p>
              ) : (
                <p role="status">
                  {lookup.verb_forms
                    ? 'Перевод не найден. Введите его вручную.'
                    : 'Слово не найдено. Проверьте написание или введите перевод вручную.'}
                </p>
              ))}
            {machine && machineChoices.length > 0 && (
              <section aria-label="Машинный перевод" className={formCss.suggestionPanel}>
                <h2 className={ui.label}>
                  Машинный перевод ·{' '}
                  {machine.provider === 'deepl' ? 'DeepL' : 'DeepSeek · OpenRouter'}
                </h2>
                <div className={formCss.choices}>
                  {machineChoices.map((value) => translationChoice(value, null))}
                </div>
              </section>
            )}
            {lookup && lookup.matches.length > 0 && (
              <section aria-labelledby={dictionaryHeadingId} className={formCss.suggestionPanel}>
                <h2 id={dictionaryHeadingId} className={ui.label}>
                  Варианты из словаря
                </h2>
                {savedDialect &&
                  lookup.machine_transcription?.trim() === trimmedTranscription &&
                  dictionaryTranscriptions.size === 0 && (
                    <p className={ui.muted}>
                      В словаре нет транскрипции — показана{' '}
                      {savedDialect === 'UK' ? 'британская' : 'американская'}.
                    </p>
                  )}
                {lookup.matches.map((match) => (
                  <section
                    key={match.entry_id}
                    className={formCss.dictionaryEntry}
                    aria-label={`${match.headword}${match.part_of_speech ? `, ${partOfSpeech(match.part_of_speech)}` : ''}`}
                  >
                    <p className={formCss.entryDetails}>
                      <strong>{match.headword}</strong>
                      {match.part_of_speech && (
                        <span className={ui.muted}>{partOfSpeech(match.part_of_speech)}</span>
                      )}
                      {match.match === 'normalized' && (
                        <small className={ui.muted}>нормализованное совпадение</small>
                      )}
                    </p>
                    <div className={formCss.choices}>
                      {match.translations.map((value) => translationChoice(value, match.entry_id))}
                    </div>
                  </section>
                ))}
              </section>
            )}
            {choiceError && (
              <p role="alert" className={ui.error}>
                {choiceError}
              </p>
            )}
          </div>
          {verbFormsDraft ? (
            <fieldset className={formCss.verbForms} disabled={pending}>
              <legend className={ui.label}>
                Формы глагола
                {verbBase !== headword.trim() && (
                  <>
                    : <span lang="en">{verbBase}</span>
                  </>
                )}
              </legend>
              <div className={formCss.verbFormsInputs}>
                {(['past_simple', 'past_participle'] as const).map((field) => (
                  <label className={ui.field} key={field}>
                    <span className={ui.label} lang="en">
                      {verbFormFields[field]}
                    </span>
                    <textarea
                      className={`${ui.input} ${formCss.translationsInput}`}
                      rows={2}
                      lang="en"
                      autoCapitalize="none"
                      aria-describedby={verbFormsHintId}
                      value={verbFormsDraft[field]}
                      onChange={(event) =>
                        setVerbFormsOverride({ ...verbFormsDraft, [field]: event.target.value })
                      }
                    />
                  </label>
                ))}
              </div>
              <div className={formCss.verbFormsActions}>
                <span className={ui.muted} id={verbFormsHintId}>
                  Варианты — по одному в строке
                </span>
                <button
                  type="button"
                  className={ui.button}
                  onClick={() => {
                    onDirtyChange?.(true)
                    headwordInput.current?.focus()
                    setVerbFormsOverride(null)
                  }}
                >
                  Удалить формы
                </button>
              </div>
            </fieldset>
          ) : manualOnly && headwordKey && !sameHeadword ? (
            <label className={css.settingsChoice}>
              <input
                type="checkbox"
                checked={verbFormsOverride === null}
                onChange={(event) =>
                  setVerbFormsOverride(event.currentTarget.checked ? null : undefined)
                }
              />
              Без форм глагола
            </label>
          ) : null}
          <label className={ui.field}>
            <span className={ui.label}>Переводы — по одному в строке</span>
            <textarea
              ref={translationsInput}
              className={`${ui.input} ${formCss.translationsInput}`}
              value={translations}
              onChange={(e) => {
                changeTranslations(e.target.value)
                const values = parseTranslations(e.target.value)
                setRefs((current) =>
                  current.filter(
                    (ref) => ref.field !== 'translation' || values.includes(ref.value),
                  ),
                )
              }}
              rows={5}
              lang="ru"
              required
            />
          </label>
          {showAi && (
            <div className={formCss.aiTranslations}>
              <button
                ref={aiButton}
                type="button"
                className={`${ui.button} ${formCss.dictionaryButton} ${formCss.quietButton}`}
                disabled={
                  !headword.trim() ||
                  pending ||
                  lookupState === 'loading' ||
                  transcriptionState === 'loading' ||
                  translationsState === 'loading' ||
                  selectedTranslations.size >= 10
                }
                onClick={() => void generateTranslations()}
                aria-describedby={translationsHelpId}
              >
                Заполнить с помощью ИИ
              </button>
              <p id={translationsHelpId} className={ui.muted}>
                3–5 распространённых значений
              </p>
              {(translationsState === 'loading' || translationsMessage) && (
                <p
                  role={translationsState === 'error' ? 'alert' : 'status'}
                  className={translationsState === 'error' ? ui.error : ui.muted}
                >
                  {translationsState === 'loading' ? 'ИИ подбирает переводы…' : translationsMessage}
                </p>
              )}
              {aiSuggestions.length > 0 && (
                <section aria-label="Предложенные переводы ИИ" className={formCss.suggestionPanel}>
                  <h2 className={ui.label}>Предложенные переводы ИИ</h2>
                  <div className={formCss.choices}>
                    {aiSuggestions.map((value) => translationChoice(value, null, true))}
                  </div>
                </section>
              )}
            </div>
          )}
          {aiDeniedMessage && (
            <p role="alert" className={ui.error}>
              {aiDeniedMessage}
            </p>
          )}
          <OptionalWordSection
            compact={compact}
            label={tags.length ? `Теги · ${tags.length}` : 'Теги'}
          >
            <fieldset className={css.tagField}>
              <legend className={compact ? 'visually-hidden' : ui.label}>Теги</legend>
              <p className={ui.muted}>До 20 тегов, каждый — до 80 символов.</p>
              {tagsLoading && (
                <p role="status" className={ui.muted}>
                  Загружаем теги…
                </p>
              )}
              {tagsError && (
                <p role="alert" className={ui.error}>
                  {tagsError} Можно ввести тег вручную.
                </p>
              )}
              {availableTags.length > 0 && (
                <label className={ui.field}>
                  <span className={ui.label}>Выбрать существующий тег</span>
                  <select
                    className={ui.input}
                    value=""
                    onChange={(event) => addTag(event.target.value)}
                  >
                    <option value="">Выберите тег</option>
                    {availableTags
                      .filter(
                        (tag) => !tags.some((selected) => tagKey(selected) === tagKey(tag.name)),
                      )
                      .map((tag) => (
                        <option key={tag.id} value={tag.name}>
                          {tag.name}
                        </option>
                      ))}
                  </select>
                </label>
              )}
              <div className={css.tagEntry}>
                <label className={ui.field}>
                  <span className={ui.label}>Новый тег</span>
                  <input
                    className={ui.input}
                    value={tagInput}
                    onChange={(event) => setTagInput(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') {
                        event.preventDefault()
                        addTag(tagInput)
                      }
                    }}
                  />
                </label>
                <button type="button" className={ui.button} onClick={() => addTag(tagInput)}>
                  Добавить тег
                </button>
              </div>
              {tagError && (
                <p role="alert" className={ui.error}>
                  {tagError}
                </p>
              )}
              <div className={css.tagList}>
                {tags.map((tag) => (
                  <span className={css.tag} key={tag}>
                    {tag}
                    <button
                      type="button"
                      className={ui.ghost}
                      aria-label={`Снять тег «${tag}»`}
                      onClick={() => {
                        setTags((current) => current.filter((item) => item !== tag))
                        onDirtyChange?.(true)
                        setTagError(null)
                      }}
                    >
                      ✕
                    </button>
                  </span>
                ))}
              </div>
            </fieldset>
          </OptionalWordSection>
          <OptionalWordSection compact={compact} label="Примеры">
            {showAi && (
              <div>
                <div className={css.actions}>
                  {exampleGenerated ? (
                    <>
                      <button
                        type="button"
                        className={ui.button}
                        disabled={!headword.trim() || exampleState === 'loading'}
                        onClick={() => addExample('append')}
                      >
                        Добавить ещё 1 пример
                      </button>
                      <button
                        type="button"
                        className={ui.button}
                        disabled={!headword.trim() || exampleState === 'loading'}
                        onClick={() => addExample('replace')}
                      >
                        Заменить все примеры
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      className={ui.button}
                      disabled={!headword.trim() || exampleState === 'loading'}
                      onClick={() => addExample()}
                    >
                      Добавить пример с помощью ИИ
                    </button>
                  )}
                </div>
                {exampleState === 'loading' && <p role="status">DeepSeek составляет пример…</p>}
                {exampleState === 'error' && (
                  <p role="alert" className={ui.error}>
                    {exampleError ??
                      'Не удалось составить пример. Попробуйте ещё раз или введите его вручную.'}
                  </p>
                )}
              </div>
            )}
            <div className={css.formRow}>
              <label className={ui.field}>
                <span className={ui.label}>Пример (EN)</span>
                <textarea
                  className={ui.input}
                  value={exampleEn}
                  onChange={(e) => setExampleEn(e.target.value)}
                  rows={6}
                  maxLength={2000}
                  lang="en"
                />
              </label>
              <label className={ui.field}>
                <span className={ui.label}>Перевод примера</span>
                <textarea
                  className={ui.input}
                  value={exampleRu}
                  onChange={(e) => setExampleRu(e.target.value)}
                  rows={6}
                  maxLength={2000}
                  lang="ru"
                />
              </label>
            </div>
          </OptionalWordSection>
          <OptionalWordSection compact={compact} label="Заметка">
            <label className={ui.field}>
              <span className={compact ? 'visually-hidden' : ui.label}>Заметка</span>
              <textarea
                className={ui.input}
                value={note}
                onChange={(e) => setNote(e.target.value)}
                rows={2}
                maxLength={4000}
              />
            </label>
          </OptionalWordSection>
          {managedWord &&
            (onResetWordProgress ||
              onSetWordLearned ||
              onSetWordExcluded ||
              onShowWord ||
              onDeleteWord) && (
              <OptionalWordSection compact={compact} label="Прогресс и действия">
                <p className={`${ui.muted} ${formCss.managementStatus}`}>
                  Прогресс: <strong>{Math.min(100, managedWord.progress)}%</strong>
                  {managedWord.is_learned && ' · Выучено'}
                  {managedWord.is_excluded && ' · Исключено из обучения'}
                  {!managedWord.is_learned && !managedWord.is_excluded && ' · В обучении'}
                </p>
                <div className={css.actions}>
                  {onResetWordProgress && (
                    <>
                      <button
                        type="button"
                        className={ui.button}
                        disabled={pending || managementAction.state === 'pending'}
                        onClick={() => resetWordProgress(duplicateResetProgress)}
                      >
                        Сбросить прогресс до {duplicateResetProgress}%
                      </button>
                      <button
                        type="button"
                        className={ui.button}
                        disabled={pending || managementAction.state === 'pending'}
                        onClick={() => resetWordProgress(0)}
                      >
                        Сбросить прогресс до 0%
                      </button>
                    </>
                  )}
                  {onSetWordLearned && (
                    <button
                      type="button"
                      className={ui.button}
                      disabled={pending || managementAction.state === 'pending'}
                      onClick={() => setWordLearned(!managedWord.is_learned)}
                    >
                      {managedWord.is_learned ? 'Снять отметку «выучено»' : 'Отметить выученным'}
                    </button>
                  )}
                  {onSetWordExcluded && (
                    <button
                      type="button"
                      className={ui.button}
                      disabled={pending || managementAction.state === 'pending'}
                      onClick={() => setWordExcluded(!managedWord.is_excluded)}
                    >
                      {managedWord.is_excluded ? 'Вернуть в обучение' : 'Исключить из обучения'}
                    </button>
                  )}
                  {onShowWord && (
                    <button
                      type="button"
                      className={ui.button}
                      disabled={pending || managementAction.state === 'pending'}
                      onClick={() => onShowWord(managedWord)}
                    >
                      Показать в словаре
                    </button>
                  )}
                  {onDeleteWord && (
                    <button
                      type="button"
                      className={`${ui.button} ${ui.danger}`}
                      disabled={pending || managementAction.state === 'pending'}
                      onClick={deleteWord}
                    >
                      Удалить слово
                    </button>
                  )}
                </div>
                {managementAction.state === 'pending' && (
                  <p role="status" className={ui.muted}>
                    Выполняем действие…
                  </p>
                )}
                {managementAction.state === 'done' && (
                  <p role="status" className={ui.muted}>
                    {managementAction.message}
                  </p>
                )}
                {managementAction.state === 'error' && (
                  <p role="alert" className={ui.error}>
                    {managementAction.message}
                  </p>
                )}
              </OptionalWordSection>
            )}
        </fieldset>
      </div>
      <div className={formCss.saveBar}>
        {message && (
          <p className={ui.error} role="alert">
            {message}
          </p>
        )}
        <div className={css.actions}>
          <button
            className={ui.primary}
            disabled={
              pending ||
              managementAction.state === 'pending' ||
              saveBlocked ||
              checkingDuplicate ||
              transcriptionState === 'loading' ||
              translationsState === 'loading'
            }
          >
            {word ? 'Сохранить' : compact ? 'Сохранить слово' : 'Добавить'}
          </button>
          <button
            type="button"
            className={ui.button}
            disabled={manualOnly && pending}
            onClick={cancel}
          >
            Отмена
          </button>
        </div>
      </div>
    </form>
  )
}
