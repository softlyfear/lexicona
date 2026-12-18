import { useSyncExternalStore } from 'react'
import { api, ApiError, type ServerVoice } from './api'

export const SPEECH_RATES = [0.5, 0.75, 1, 1.25, 1.5] as const
export type SpeechRate = (typeof SPEECH_RATES)[number]
export type SpeechEngine = 'auto' | 'server' | 'browser'
export type EnglishAccentLocale = 'en-US' | 'en-GB'
export type SpeechPreferences = {
  enLocale: string
  enVoiceURI: string | null
  enUSVoiceURI: string | null
  enGBVoiceURI: string | null
  ruVoiceURI: string | null
  rate: SpeechRate
  autoPrompt: boolean
  speakEn: boolean
  speakRu: boolean
  engineEn: SpeechEngine
  engineEnUS: SpeechEngine
  engineEnGB: SpeechEngine
  engineRu: SpeechEngine
  serverEnUS: string | null
  serverEnGB: string | null
  serverRu: string | null
}
const defaults: SpeechPreferences = {
  enLocale: 'en-US',
  enVoiceURI: null,
  enUSVoiceURI: null,
  enGBVoiceURI: null,
  ruVoiceURI: null,
  rate: 1,
  autoPrompt: true,
  speakEn: true,
  speakRu: true,
  engineEn: 'auto',
  engineEnUS: 'auto',
  engineEnGB: 'auto',
  engineRu: 'auto',
  serverEnUS: null,
  serverEnGB: null,
  serverRu: null,
}
function isSpeechRate(value: unknown): value is SpeechRate {
  return typeof value === 'number' && (SPEECH_RATES as readonly number[]).includes(value)
}
export function isSpeechEngine(value: unknown): value is SpeechEngine {
  return value === 'auto' || value === 'server' || value === 'browser'
}
type Snapshot = {
  busy: boolean
  preferences: SpeechPreferences
  voices: SpeechSynthesisVoice[]
  voiceState: 'loading' | 'ready' | 'unavailable'
  status: string
  notice: string
  storageError: boolean
  syncError: boolean
  serverVoices: ServerVoice[]
  serverState: 'loading' | 'ready' | 'unavailable'
}
const initial: Snapshot = {
  busy: false,
  preferences: defaults,
  voices: [],
  voiceState: 'loading',
  status: '',
  notice: '',
  storageError: false,
  syncError: false,
  serverVoices: [],
  serverState: 'loading',
}
export { defaults as DEFAULT_SPEECH }
let snapshot = initial
const listeners = new Set<() => void>()
let owner: string | null = null
type SpeechPublisher = (ownerId: string, preferences: SpeechPreferences) => void
let publisher: SpeechPublisher | null = null
let generation = 0
let utterance: SpeechSynthesisUtterance | null = null
let timer: ReturnType<typeof setTimeout> | null = null
let voiceTimer: ReturnType<typeof setTimeout> | null = null
let pending: (() => void) | null = null
let metadataRequest: AbortController | null = null
let metadataTimer: ReturnType<typeof setTimeout> | null = null
let audioRequest: AbortController | null = null
let audio: HTMLAudioElement | null = null
let audioUrl: string | null = null
let readyFingerprint: string | null = null
const notify = (patch: Partial<Snapshot>) => {
  snapshot = { ...snapshot, ...patch }
  listeners.forEach((listener) => listener())
}
const problem = (message: string) => notify({ status: message, notice: message, busy: false })
const synthesis = () =>
  typeof window !== 'undefined' && 'speechSynthesis' in window ? window.speechSynthesis : null

export function normalizeSpeechLocale(locale: string) {
  // Chromium on Android can expose locale identifiers such as en_US.
  return locale.replaceAll('_', '-')
}

const localeKey = (locale: string) => normalizeSpeechLocale(locale).toLowerCase()
const primary = (lang: string) => localeKey(lang).split('-')[0]

export function englishAccentLocale(locale: string): EnglishAccentLocale | undefined {
  switch (localeKey(locale)) {
    case 'en-us':
      return 'en-US'
    case 'en-gb':
      return 'en-GB'
  }
}

export function restoreAccentVoices(
  locale: string,
  legacy: string | null,
  us: string | null | undefined,
  gb: string | null | undefined,
) {
  const accent = englishAccentLocale(locale)
  return {
    enUSVoiceURI: us !== undefined ? us : accent === 'en-US' ? legacy : null,
    enGBVoiceURI: gb !== undefined ? gb : accent === 'en-GB' ? legacy : null,
  }
}

export function browserVoiceKey(lang: 'en' | 'ru', locale: string) {
  if (lang === 'ru') return 'ruVoiceURI'
  const accent = englishAccentLocale(locale)
  if (accent === 'en-US') return 'enUSVoiceURI'
  if (accent === 'en-GB') return 'enGBVoiceURI'
  return 'enVoiceURI'
}

export function serverVoiceKey(lang: 'en' | 'ru', locale: string) {
  if (lang === 'ru') return 'serverRu'
  return englishAccentLocale(locale) === 'en-GB' ? 'serverEnGB' : 'serverEnUS'
}

export function speechEngineKey(lang: 'en' | 'ru', locale: string) {
  if (lang === 'ru') return 'engineRu'
  const accent = englishAccentLocale(locale)
  if (accent === 'en-US') return 'engineEnUS'
  if (accent === 'en-GB') return 'engineEnGB'
  return 'engineEn'
}

export function languageEngine(
  lang: 'en' | 'ru',
  preferences: SpeechPreferences = snapshot.preferences,
  locale = preferences.enLocale,
) {
  return preferences[speechEngineKey(lang, locale)]
}

export function speechEnabled(
  lang: 'en' | 'ru',
  preferences: SpeechPreferences = snapshot.preferences,
) {
  return lang === 'en' ? preferences.speakEn : preferences.speakRu
}

export function hasServerLocale(
  voices: ServerVoice[],
  lang: 'en' | 'ru',
  preferences: SpeechPreferences,
  locale = lang === 'ru' ? 'ru-RU' : preferences.enLocale,
) {
  return voices.some((voice) => localeKey(voice.language) === localeKey(locale))
}

export function selectServerVoice(
  voices: ServerVoice[],
  lang: 'en' | 'ru',
  preferences: SpeechPreferences,
  locale = lang === 'ru' ? 'ru-RU' : preferences.enLocale,
) {
  const requested = preferences[serverVoiceKey(lang, locale)]
  const candidates = voices.filter((voice) => localeKey(voice.language) === localeKey(locale))
  if (candidates.length === 0) return null
  if (requested && candidates.some((voice) => voice.id === requested)) {
    return candidates.find((voice) => voice.id === requested) ?? null
  }
  return candidates[0]
}

export function selectVoice(
  voices: SpeechSynthesisVoice[],
  lang: 'en' | 'ru',
  preferences: SpeechPreferences,
  locale = lang === 'ru' ? 'ru-RU' : preferences.enLocale,
) {
  const candidates = voices.filter((voice) => primary(voice.lang) === lang)
  const key = browserVoiceKey(lang, locale)
  const uri = preferences[key]
  const exact = candidates.filter((voice) => localeKey(voice.lang) === localeKey(locale))
  const requested = key === 'enUSVoiceURI' || key === 'enGBVoiceURI' ? exact : candidates
  return (
    requested.find((voice) => uri && voice.voiceURI === uri) ??
    exact.find((voice) => voice.localService) ??
    exact[0] ??
    candidates.find((voice) => voice.default) ??
    candidates[0] ??
    null
  )
}

function selectBrowserAccentVoice(
  voices: SpeechSynthesisVoice[],
  locale: string,
  offline?: boolean,
) {
  const requested = localeKey(locale)
  const exact = voices.filter(
    (voice) => localeKey(voice.lang) === requested && (!offline || voice.localService),
  )
  return (
    exact.find((voice) => voice.localService && voice.default) ??
    exact.find((voice) => voice.localService) ??
    exact[0] ??
    null
  )
}

function refreshVoices() {
  try {
    const voices = synthesis()?.getVoices() ?? []
    notify({
      voices,
      voiceState: voices.length
        ? 'ready'
        : snapshot.voiceState === 'ready'
          ? 'unavailable'
          : snapshot.voiceState,
    })
    if (voices.length) pending?.()
  } catch {
    notify({ voices: [], voiceState: 'unavailable' })
  }
}
export function speechGeneration() {
  return generation
}
export function isSpeechBusy() {
  return snapshot.busy
}
export function cancelSpeech() {
  generation++
  pending = null
  if (timer) clearTimeout(timer)
  timer = null
  utterance = null
  readyFingerprint = null
  audioRequest?.abort()
  audioRequest = null
  if (audio) {
    audio.onended = null
    audio.onerror = null
    audio.onplaying = null
    audio.pause()
    audio.removeAttribute('src')
    audio = null
  }
  if (audioUrl) URL.revokeObjectURL(audioUrl)
  audioUrl = null
  try {
    synthesis()?.cancel()
  } catch {
    /* Browser implementation failed to cancel. */
  }
  if (snapshot.status || snapshot.notice || snapshot.busy)
    notify({ status: '', notice: '', busy: false })
}
function speechStorageKey(id: string) {
  return `lexicona:speech:v1:${id}`
}

function writeSpeechLocal(id: string, preferences: SpeechPreferences) {
  localStorage.setItem(speechStorageKey(id), JSON.stringify({ version: 1, ...preferences }))
}

function readStoredSpeech(
  id: string,
): { present: false } | { present: true; preferences: SpeechPreferences | null } {
  const raw = localStorage.getItem(speechStorageKey(id))
  if (!raw) return { present: false }
  const v: unknown = JSON.parse(raw)
  if (typeof v !== 'object' || v === null) throw new Error('invalid')
  const p = v as Record<string, unknown>
  if (
    p.version !== 1 ||
    typeof p.enLocale !== 'string' ||
    !/^en(?:-[a-z0-9]+)*$/iu.test(p.enLocale) ||
    !(p.enVoiceURI === null || typeof p.enVoiceURI === 'string') ||
    (p.enUSVoiceURI !== undefined &&
      p.enUSVoiceURI !== null &&
      typeof p.enUSVoiceURI !== 'string') ||
    (p.enGBVoiceURI !== undefined &&
      p.enGBVoiceURI !== null &&
      typeof p.enGBVoiceURI !== 'string') ||
    !(p.ruVoiceURI === null || typeof p.ruVoiceURI === 'string') ||
    !isSpeechRate(p.rate) ||
    typeof p.autoPrompt !== 'boolean' ||
    (p.speakEn !== undefined && typeof p.speakEn !== 'boolean') ||
    (p.speakRu !== undefined && typeof p.speakRu !== 'boolean') ||
    (p.engine !== undefined && !isSpeechEngine(p.engine)) ||
    (p.engineEn !== undefined && !isSpeechEngine(p.engineEn)) ||
    (p.engineEnUS !== undefined && !isSpeechEngine(p.engineEnUS)) ||
    (p.engineEnGB !== undefined && !isSpeechEngine(p.engineEnGB)) ||
    (p.engineRu !== undefined && !isSpeechEngine(p.engineRu)) ||
    [p.serverEnUS, p.serverEnGB, p.serverRu].some(
      (value) => value !== undefined && value !== null && typeof value !== 'string',
    )
  )
    throw new Error('invalid')
  const legacyEngine = p.engine ?? 'auto'
  const engineEn = p.engineEn ?? legacyEngine
  return {
    present: true,
    preferences: {
      enLocale: p.enLocale,
      enVoiceURI: p.enVoiceURI,
      ...restoreAccentVoices(p.enLocale, p.enVoiceURI, p.enUSVoiceURI, p.enGBVoiceURI),
      ruVoiceURI: p.ruVoiceURI,
      rate: p.rate,
      autoPrompt: p.autoPrompt,
      speakEn: typeof p.speakEn === 'boolean' ? p.speakEn : true,
      speakRu: typeof p.speakRu === 'boolean' ? p.speakRu : true,
      engineEn,
      engineEnUS: p.engineEnUS ?? engineEn,
      engineEnGB: p.engineEnGB ?? engineEn,
      engineRu: p.engineRu ?? legacyEngine,
      serverEnUS: typeof p.serverEnUS === 'string' ? p.serverEnUS : null,
      serverEnGB: typeof p.serverEnGB === 'string' ? p.serverEnGB : null,
      serverRu: typeof p.serverRu === 'string' ? p.serverRu : null,
    },
  }
}

export function setSpeechAccountPublisher(next: SpeechPublisher | null) {
  publisher = next
}

export function reportSpeechSyncError(failed: boolean) {
  notify({ syncError: failed })
}

export function setSpeechOwner(
  id: string | null,
  account?: { speech: SpeechPreferences | null; offline?: boolean; deferServerVoices?: boolean },
) {
  cancelSpeech()
  metadataRequest?.abort()
  metadataRequest = null
  if (metadataTimer) clearTimeout(metadataTimer)
  metadataTimer = null
  if (voiceTimer) clearTimeout(voiceTimer)
  synthesis()?.removeEventListener('voiceschanged', refreshVoices)
  if (!id) publisher = null
  owner = id
  let preferences = defaults
  let storageError = false
  let seed: SpeechPreferences | null = null
  if (id) {
    let stored: ReturnType<typeof readStoredSpeech> = { present: false }
    let unreadable = false
    try {
      stored = readStoredSpeech(id)
    } catch {
      unreadable = true
    }
    const local = stored.present ? stored.preferences : null
    if (account?.speech) {
      preferences = account.speech
      try {
        writeSpeechLocal(id, preferences)
      } catch {
        storageError = true
      }
    } else if (local) {
      preferences = local
      if (account) seed = local
    } else if (unreadable) {
      storageError = true
    }
  }
  notify({
    ...initial,
    preferences,
    storageError,
    voiceState: synthesis() ? 'loading' : 'unavailable',
  })
  if (seed && id) publisher?.(id, seed)
  if (id && !account?.offline && !account?.deferServerVoices) refreshServerVoices()
  if (!id || !synthesis()) return
  synthesis()?.addEventListener('voiceschanged', refreshVoices)
  refreshVoices()
  voiceTimer = setTimeout(() => {
    refreshVoices()
    if (!snapshot.voices.length) notify({ voiceState: 'unavailable' })
  }, 2000)
}

export function ensureServerVoices() {
  // The initial loading state has no request until a speech-enabled route needs it.
  if (snapshot.serverState === 'loading' && !metadataRequest) refreshServerVoices()
}

export function refreshServerVoices() {
  if (!owner) return
  metadataRequest?.abort()
  if (metadataTimer) clearTimeout(metadataTimer)
  const request = new AbortController()
  const currentOwner = owner
  metadataRequest = request
  notify({ serverState: 'loading', serverVoices: [] })
  metadataTimer = setTimeout(() => {
    if (metadataRequest !== request) return
    request.abort()
    metadataRequest = null
    metadataTimer = null
    notify({ serverVoices: [], serverState: 'unavailable' })
  }, 10000)
  void (async () => {
    try {
      const result = await api.listSpeechVoices(request.signal)
      if (metadataRequest !== request || owner !== currentOwner) return
      notify({
        serverVoices: result.voices,
        serverState: result.available && result.voices.length ? 'ready' : 'unavailable',
      })
    } catch {
      if (metadataRequest === request && owner === currentOwner)
        notify({ serverVoices: [], serverState: 'unavailable' })
    } finally {
      if (metadataRequest === request) {
        if (metadataTimer) clearTimeout(metadataTimer)
        metadataTimer = null
        metadataRequest = null
      }
    }
  })()
}
export function updateSpeechPreferences(patch: Partial<SpeechPreferences>) {
  cancelSpeech()
  const preferences = { ...snapshot.preferences, ...patch }
  notify({ preferences })
  const currentOwner = owner
  try {
    if (currentOwner) writeSpeechLocal(currentOwner, preferences)
  } catch {
    notify({ storageError: true })
  }
  if (currentOwner) publisher?.(currentOwner, preferences)
}
type SpeechOptions = {
  force?: boolean
  locale?: EnglishAccentLocale
  offline?: boolean
  source?: 'browser-accent'
}

export function speak(
  text: string | readonly string[],
  lang: 'en' | 'ru',
  options?: SpeechOptions,
) {
  playSpeechPart(typeof text === 'string' ? [text] : text, 0, lang, options)
}

function playSpeechPart(
  parts: readonly string[],
  index: number,
  lang: 'en' | 'ru',
  options?: SpeechOptions,
) {
  const text = parts[index]
  if (text === undefined) return
  if (!options?.force && !speechEnabled(lang)) return
  const next =
    index + 1 < parts.length ? () => playSpeechPart(parts, index + 1, lang, options) : null
  const browserAccent = options?.source === 'browser-accent'
  const locale = lang === 'ru' ? 'ru-RU' : (options?.locale ?? snapshot.preferences.enLocale)
  const choice =
    options?.offline || browserAccent
      ? 'browser'
      : languageEngine(lang, snapshot.preferences, locale)
  if (audio && readyFingerprint && choice !== 'browser') {
    const voice = selectServerVoice(snapshot.serverVoices, lang, snapshot.preferences, locale)
    const fingerprint = JSON.stringify([parts, lang, voice?.id, snapshot.preferences.rate])
    if (fingerprint === readyFingerprint) {
      const current = audio
      readyFingerprint = null
      notify({ notice: '' })
      startAudio(current, generation, fingerprint)
      return
    }
  }
  cancelSpeech()
  const token = generation
  notify({ busy: true })
  if (choice !== 'browser') {
    if (snapshot.serverState === 'loading') {
      problem('Загружаем серверные голоса. Попробуйте ещё раз.')
      return
    }
    if (
      snapshot.serverState === 'ready' &&
      (choice === 'server' ||
        hasServerLocale(snapshot.serverVoices, lang, snapshot.preferences, locale))
    ) {
      speakServer(parts, index, lang, token, locale)
      return
    }
    if (choice === 'server') {
      problem('Серверные голоса недоступны. Выберите браузерное озвучивание в настройках.')
      return
    }
  }
  const engine = synthesis()
  if (!engine || typeof SpeechSynthesisUtterance === 'undefined') {
    problem('Озвучивание недоступно в этом браузере.')
    return
  }
  const exactLocale =
    lang === 'en' &&
    choice === 'auto' &&
    snapshot.serverState === 'ready' &&
    !englishAccentLocale(locale) &&
    !hasServerLocale(snapshot.serverVoices, lang, snapshot.preferences, locale)
  const findVoice = () =>
    browserAccent
      ? selectBrowserAccentVoice(snapshot.voices, locale, options?.offline)
      : selectVoice(
          snapshot.voices.filter(
            (voice) =>
              (!options?.offline || voice.localService) &&
              (!exactLocale || localeKey(voice.lang) === localeKey(locale)),
          ),
          lang,
          snapshot.preferences,
          locale,
        )
  const reportMissing = () =>
    problem(
      options?.offline
        ? `Браузер не предоставил локальный голос ${lang.toUpperCase()} для озвучки без сети.`
        : browserAccent
          ? 'Браузер не предоставил голос для выбранного акцента.'
          : `Подходящий ${lang.toUpperCase()} голос не найден. Попробуйте ещё раз.`,
    )
  const start = (voice: SpeechSynthesisVoice) => {
    if (token !== generation) return
    pending = null
    if (timer) clearTimeout(timer)
    timer = null
    try {
      const current = new SpeechSynthesisUtterance(text)
      utterance = current
      current.voice = voice
      current.lang = normalizeSpeechLocale(voice.lang)
      current.rate = snapshot.preferences.rate
      current.volume = 1
      current.pitch = 1
      current.onstart = () => {
        if (generation === token) notify({ status: 'Воспроизводится…' })
      }
      current.onend = () => {
        if (generation === token) {
          if (timer) clearTimeout(timer)
          timer = null
          utterance = null
          generation++
          if (next) next()
          else notify({ status: 'Воспроизведение завершено.', busy: false })
        }
      }
      current.onerror = () => {
        if (generation === token) {
          if (timer) clearTimeout(timer)
          timer = null
          utterance = null
          generation++
          problem('Не удалось воспроизвести речь. Попробуйте вручную ещё раз.')
        }
      }
      notify({ status: 'Ожидание воспроизведения…' })
      timer = setTimeout(
        () => {
          if (generation === token && utterance === current) {
            cancelSpeech()
            problem('Воспроизведение не завершилось. Попробуйте ещё раз.')
          }
        },
        Math.min(600000, Math.max(20000, (15 + [...text].length / (8 * current.rate)) * 1000)),
      )
      engine.speak(current)
    } catch {
      if (generation === token) {
        cancelSpeech()
        problem('Не удалось запустить речь. Попробуйте ещё раз.')
      }
    }
  }
  refreshVoices()
  const voice = findVoice()
  if (voice) {
    start(voice)
    return
  }
  if (!options?.offline && (snapshot.voices.length || snapshot.voiceState === 'unavailable')) {
    reportMissing()
    return
  }
  notify({ status: 'Ожидание голосов…' })
  pending = () => {
    const available = findVoice()
    if (available) start(available)
  }
  timer = setTimeout(() => {
    if (token !== generation) return
    pending = null
    timer = null
    refreshVoices()
    const available = findVoice()
    if (available) start(available)
    else {
      if (!snapshot.voices.length) notify({ voiceState: 'unavailable' })
      reportMissing()
    }
  }, 2000)
}

function speakServer(
  parts: readonly string[],
  index: number,
  lang: 'en' | 'ru',
  token: number,
  locale: string,
) {
  const text = parts[index]
  if (text === undefined) return
  const voice = selectServerVoice(snapshot.serverVoices, lang, snapshot.preferences, locale)
  if (!voice) {
    if (audio) cancelSpeech()
    problem(
      `Выбранный серверный ${lang.toUpperCase()} голос недоступен. Выберите другой в настройках.`,
    )
    return
  }
  const request = new AbortController()
  // Retapping the same control resumes a blocked part, not just the first one.
  const fingerprint = JSON.stringify([parts, lang, voice.id, snapshot.preferences.rate])
  audioRequest = request
  notify({ status: 'Готовим озвучивание…' })
  timer = setTimeout(
    () => {
      if (generation !== token) return
      cancelSpeech()
      problem('Озвучивание не завершилось. Попробуйте ещё раз.')
    },
    Math.min(
      600000,
      Math.max(90000, (60 + [...text].length / (8 * snapshot.preferences.rate)) * 1000),
    ),
  )
  void (async () => {
    try {
      const blob = await api.synthesizeSpeech(
        text,
        voice.id,
        snapshot.preferences.rate,
        request.signal,
      )
      if (token !== generation || request.signal.aborted) return
      const previousUrl = audioUrl
      audioUrl = URL.createObjectURL(blob)
      // Some browsers grant playback permission to the element, not to the page.
      const current = audio ?? new Audio(audioUrl)
      if (audio) current.src = audioUrl
      if (previousUrl) URL.revokeObjectURL(previousUrl)
      audio = current
      current.onplaying = () => {
        if (generation === token) notify({ status: 'Воспроизводится…' })
      }
      current.onended = () => {
        if (generation !== token) return
        if (index + 1 < parts.length) {
          current.onended = null
          current.onerror = null
          current.onplaying = null
          if (timer) clearTimeout(timer)
          generation++
          speakServer(parts, index + 1, lang, generation, locale)
        } else {
          cancelSpeech()
          notify({ status: 'Воспроизведение завершено.' })
        }
      }
      current.onerror = () => {
        if (generation !== token) return
        cancelSpeech()
        problem('Не удалось воспроизвести речь. Попробуйте вручную ещё раз.')
      }
      startAudio(current, token, fingerprint)
    } catch (error) {
      if (generation !== token || request.signal.aborted) return
      cancelSpeech()
      const message =
        error instanceof ApiError && error.message === 'speech_busy'
          ? 'Сервер озвучивания занят.'
          : error instanceof ApiError && error.message === 'speech_timeout'
            ? 'Сервер озвучивания не ответил вовремя.'
            : 'Не удалось озвучить текст.'
      problem(`${message} Попробуйте ещё раз или выберите браузерное озвучивание в настройках.`)
    }
  })()
}

function startAudio(current: HTMLAudioElement, token: number, fingerprint: string) {
  notify({ busy: true })
  if (timer) clearTimeout(timer)
  timer = setTimeout(() => {
    if (generation !== token) return
    cancelSpeech()
    problem('Воспроизведение не завершилось. Попробуйте ещё раз.')
  }, 600000)
  notify({ status: 'Ожидание воспроизведения…' })
  const failed = (error: unknown) => {
    if (generation !== token || audio !== current) return
    if (error && typeof error === 'object' && 'name' in error && error.name === 'NotAllowedError') {
      if (timer) clearTimeout(timer)
      timer = null
      readyFingerprint = fingerprint
      problem('Аудио готово. Нажмите озвучку ещё раз.')
      return
    }
    cancelSpeech()
    problem('Не удалось воспроизвести речь. Попробуйте ещё раз.')
  }
  try {
    void current.play().catch(failed)
  } catch (error) {
    failed(error)
  }
}
export function useSpeech() {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    () => snapshot,
    () => initial,
  )
}
