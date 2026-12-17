import { act, cleanup, render, renderHook, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { api } from '../api'
import { PHONEME_GROUPS, type PhonemeGroup } from '../phonemes'
import { isSpeechBusy, setSpeechOwner, speak, updateSpeechPreferences, useSpeech } from '../speech'
import { SoundsPage } from './SoundsPage'

class FakeUtterance {
  static instances: FakeUtterance[] = []
  text: string
  voice: SpeechSynthesisVoice | null = null
  lang = ''
  rate = 1
  volume = 1
  pitch = 1
  onstart: ((event: SpeechSynthesisEvent) => void) | null = null
  onend: ((event: SpeechSynthesisEvent) => void) | null = null
  onerror: ((event: SpeechSynthesisEvent) => void) | null = null

  constructor(text: string) {
    this.text = text
    FakeUtterance.instances.push(this)
  }
}

const voices = [
  { lang: 'en-GB', voiceURI: 'gb', name: 'British', localService: true, default: false },
  { lang: 'en-US', voiceURI: 'us', name: 'American', localService: true, default: true },
]

function installSpeech(availableVoices = voices) {
  const browser = {
    getVoices: () => availableVoices,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    cancel: vi.fn(),
    speak: vi.fn(),
  }
  vi.stubGlobal('speechSynthesis', browser)
  vi.stubGlobal('SpeechSynthesisUtterance', FakeUtterance)
  return browser
}

function expectGroupCounts(vowels: number, diphthongs: number, consonants: number) {
  for (const [name, count] of [
    ['Гласные', vowels],
    ['Дифтонги', diphthongs],
    ['Согласные', consonants],
  ] as const) {
    const group = screen.getByRole('region', { name })
    expect(within(group).getAllByRole('button', { name: /^Прослушать / })).toHaveLength(count)
  }
}

beforeEach(async () => {
  FakeUtterance.instances = []
  localStorage.clear()
  installSpeech()
  vi.spyOn(api, 'listSpeechVoices').mockResolvedValue({
    available: true,
    voices: [
      { id: 'server-gb', language: 'en-GB', name: 'Server British', gender: 'male' },
      { id: 'server-us', language: 'en-US', name: 'Server American', gender: 'female' },
    ],
  })
  vi.spyOn(api, 'synthesizeSpeech').mockResolvedValue(new Blob(['wav']))
  await act(async () => {
    setSpeechOwner('a')
    updateSpeechPreferences({ enLocale: 'en-GB', engineEnGB: 'server' })
  })
})

afterEach(() => {
  cleanup()
  act(() => setSpeechOwner(null))
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it('показывает британские группы 12 + 8 + 24 и только IPA в карточках без иконок', () => {
  render(<SoundsPage />)

  expect(screen.getByRole('heading', { name: 'Звуки' })).toBeInTheDocument()
  expect(screen.queryByText('Слышно в слове')).not.toBeInTheDocument()
  expect(screen.getByRole('radio', { name: 'Британский' })).toBeChecked()
  expectGroupCounts(12, 8, 24)
  expect(screen.getAllByText('iː').length).toBeGreaterThan(0)
  expect(screen.getAllByText('əʊ').length).toBeGreaterThan(0)
  expect(screen.getAllByText('ɒ').length).toBeGreaterThan(0)
  expect(screen.queryByText(/sheep|green|chair/)).not.toBeInTheDocument()
  expect(document.querySelector('details')).not.toBeInTheDocument()
  const fleece = screen.getByRole('button', { name: 'Прослушать /iː/, британский акцент' })
  expect(fleece.querySelector('[class*="hit"]')).toHaveTextContent('iː')
  expect(fleece).toHaveTextContent('siː')
  const key = screen.getByRole('button', { name: 'Прослушать /k/, британский акцент' })
  expect(key).toHaveTextContent('key')

  for (const button of screen.getAllByRole('button', { name: /^Прослушать / })) {
    const card = button.closest('li')!
    expect(card.children).toHaveLength(1)
    expect(card.firstElementChild).toBe(button)
    expect(button.querySelector('svg')).not.toBeInTheDocument()
    expect(button).not.toHaveAttribute('aria-pressed')
    expect(button.querySelectorAll('[class*="hit"]')).toHaveLength(1)
  }
})

it.each(['en-GB', 'en-US'] as const)('даёт каждому звуку короткое слово %s', (locale) => {
  const groups: readonly PhonemeGroup[] = PHONEME_GROUPS[locale]
  const sounds = groups.flatMap((group) => group.sounds)
  expect(sounds).toHaveLength(locale === 'en-GB' ? 44 : 41)
  expect(new Set(sounds.map((sound) => sound.id)).size).toBe(sounds.length)
  for (const sound of sounds) {
    expect(sound.speech).toMatch(/^[a-z]{2,6}$/)
    expect(sound.speech.startsWith(sound.before)).toBe(true)
    expect(sound.speech.endsWith(sound.after)).toBe(true)
    expect(sound.before.length + sound.after.length).toBeLessThan(sound.speech.length)
  }
  expect(new Set(sounds.map((sound) => sound.speech)).size).toBe(sounds.length)
})

it('переключается на американский набор 12 + 5 + 24 и останавливает прежнюю речь', async () => {
  const user = userEvent.setup()
  render(<SoundsPage />)
  await user.click(screen.getByRole('button', { name: 'Прослушать /iː/, британский акцент' }))
  const first = FakeUtterance.instances[0]
  expect(first.text).toBe('see')
  expect(first.voice).toMatchObject({ voiceURI: 'gb' })
  expect(
    screen.getByRole('button', { name: 'Прослушать /iː/, британский акцент' }),
  ).toHaveAttribute('data-playing', 'true')
  expect(api.synthesizeSpeech).not.toHaveBeenCalled()

  await user.click(screen.getByRole('radio', { name: 'Американский' }))

  expect(screen.getByRole('radio', { name: 'Американский' })).toBeChecked()
  expectGroupCounts(12, 5, 24)
  expect(screen.getAllByText('i').length).toBeGreaterThan(0)
  expect(screen.getAllByText('oʊ').length).toBeGreaterThan(0)
  expect(screen.getAllByText('ɝ').length).toBeGreaterThan(0)
  expect(screen.queryByText('iː')).not.toBeInTheDocument()
  expect(document.querySelector('[data-playing]')).not.toBeInTheDocument()
  expect(isSpeechBusy()).toBe(false)

  await user.click(screen.getByRole('button', { name: 'Прослушать /i/, американский акцент' }))
  expect(FakeUtterance.instances[1]).toMatchObject({ text: 'see', voice: { voiceURI: 'us' } })
  expect(api.synthesizeSpeech).not.toHaveBeenCalled()
})

it('берёт локальный британский голос устройства без явного URI, даже если в настройках американский', async () => {
  const user = userEvent.setup()
  installSpeech([
    voices[1],
    {
      lang: 'en_GB',
      voiceURI: 'cloud-gb',
      name: 'Cloud British',
      localService: false,
      default: true,
    },
    {
      lang: 'en_GB',
      voiceURI: 'android-uk',
      name: 'English United Kingdom',
      localService: true,
      default: false,
    },
  ])
  act(() => updateSpeechPreferences({ enLocale: 'en-US', enUSVoiceURI: null, enGBVoiceURI: null }))
  render(<SoundsPage />)
  await user.click(screen.getByRole('radio', { name: 'Британский' }))
  await user.click(screen.getByRole('button', { name: 'Прослушать /iː/, британский акцент' }))
  expect(FakeUtterance.instances.at(-1)).toMatchObject({
    text: 'see',
    voice: { voiceURI: 'android-uk' },
    lang: 'en-GB',
  })
})

it('использует голос устройства для обоих акцентов, сохраняя выбранные голоса для обычной озвучки', async () => {
  const user = userEvent.setup()
  installSpeech([
    voices[0],
    { ...voices[0], voiceURI: 'gb-default', default: true },
    { ...voices[1], default: false },
    { ...voices[1], voiceURI: 'us-default', default: true },
  ])
  act(() =>
    updateSpeechPreferences({
      enLocale: 'en-US',
      enUSVoiceURI: 'us',
      enGBVoiceURI: 'gb',
      serverEnUS: 'server-us',
      serverEnGB: 'server-gb',
      autoPrompt: false,
      speakEn: false,
      rate: 0.75,
    }),
  )
  expect(renderHook(useSpeech).result.current.serverState).toBe('ready')
  render(<SoundsPage />)

  await user.click(screen.getByRole('button', { name: 'Прослушать /i/, американский акцент' }))
  expect(FakeUtterance.instances[0]).toMatchObject({
    text: 'see',
    voice: { voiceURI: 'us-default' },
    rate: 0.75,
  })

  await user.click(screen.getByRole('radio', { name: 'Британский' }))
  await user.click(screen.getByRole('button', { name: 'Прослушать /iː/, британский акцент' }))
  expect(FakeUtterance.instances[1]).toMatchObject({
    text: 'see',
    voice: { voiceURI: 'gb-default' },
    rate: 0.75,
  })

  act(() => updateSpeechPreferences({ engineEnUS: 'browser', engineEnGB: 'browser' }))
  await user.click(screen.getByRole('button', { name: 'Прослушать /iː/, британский акцент' }))
  expect(FakeUtterance.instances.at(-1)).toMatchObject({ voice: { voiceURI: 'gb-default' } })
  act(() => speak('hello', 'en', { force: true }))
  expect(FakeUtterance.instances.at(-1)).toMatchObject({ text: 'hello', voice: { voiceURI: 'us' } })
  act(() => speak('hello', 'en', { force: true, locale: 'en-GB' }))
  expect(FakeUtterance.instances.at(-1)).toMatchObject({ text: 'hello', voice: { voiceURI: 'gb' } })
  expect(api.synthesizeSpeech).not.toHaveBeenCalled()
})

it('берёт браузерный голос нужного акцента, если нет локального', async () => {
  const user = userEvent.setup()
  installSpeech([voices[1], { ...voices[0], lang: 'EN-gb', localService: false }])
  render(<SoundsPage />)

  await user.click(screen.getByRole('button', { name: 'Прослушать /iː/, британский акцент' }))
  expect(FakeUtterance.instances[0]).toMatchObject({
    voice: { voiceURI: 'gb', localService: false },
  })
  expect(api.synthesizeSpeech).not.toHaveBeenCalled()
})

it('сообщает об отсутствии британского голоса и не подменяет его другим акцентом или сервером', async () => {
  const user = userEvent.setup()
  const browser = installSpeech([voices[1], { ...voices[0], lang: 'en', voiceURI: 'generic' }])
  const { result } = renderHook(useSpeech)
  render(<SoundsPage />)

  const playback = screen.getByRole('button', { name: 'Прослушать /iː/, британский акцент' })
  await user.click(playback)
  expect(browser.speak).not.toHaveBeenCalled()
  expect(api.synthesizeSpeech).not.toHaveBeenCalled()
  expect(result.current.notice).toBe('Браузер не предоставил голос для выбранного акцента.')
  expect(playback).not.toHaveAttribute('data-playing')

  await user.click(screen.getByRole('radio', { name: 'Американский' }))
  await user.click(screen.getByRole('button', { name: 'Прослушать /i/, американский акцент' }))
  expect(browser.speak).toHaveBeenCalledOnce()
  expect(result.current.notice).toBe('')
})

it('запускает речь символом и всей карточкой и поддерживает клавиатуру', async () => {
  const user = userEvent.setup()
  const browser = installSpeech()
  render(<SoundsPage />)
  const playback = screen.getByRole('button', {
    name: 'Прослушать /iː/, британский акцент',
  })
  const symbol = playback.querySelector('[class*="hit"]')!

  expect(playback.tagName).toBe('BUTTON')
  expect(playback).not.toHaveAttribute('data-playing')
  await user.click(symbol)
  expect(FakeUtterance.instances).toHaveLength(1)
  expect(browser.speak).toHaveBeenCalledTimes(1)
  expect(playback).toHaveAttribute('data-playing', 'true')

  await user.click(playback)
  expect(FakeUtterance.instances).toHaveLength(2)
  expect(browser.cancel).toHaveBeenCalled()
  expect(playback).toHaveAttribute('data-playing', 'true')

  playback.focus()
  await user.keyboard('{Enter}')
  expect(FakeUtterance.instances).toHaveLength(3)
  await user.keyboard(' ')
  expect(FakeUtterance.instances).toHaveLength(4)
  expect(playback).toHaveAttribute('data-playing', 'true')
  expect(api.synthesizeSpeech).not.toHaveBeenCalled()
})

it('снимает выделение после завершения речи браузера', async () => {
  const user = userEvent.setup()
  render(<SoundsPage />)
  const playback = screen.getByRole('button', {
    name: 'Прослушать /iː/, британский акцент',
  })
  await user.click(playback)
  expect(playback).toHaveAttribute('data-playing', 'true')

  act(() => FakeUtterance.instances[0].onend?.({} as SpeechSynthesisEvent))

  expect(playback).not.toHaveAttribute('data-playing')
  expect(isSpeechBusy()).toBe(false)
})

it('снимает выделение, если браузер не смог произнести слово', async () => {
  const user = userEvent.setup()
  render(<SoundsPage />)
  const playback = screen.getByRole('button', {
    name: 'Прослушать /iː/, британский акцент',
  })
  await user.click(playback)
  expect(playback).toHaveAttribute('data-playing', 'true')

  act(() => FakeUtterance.instances[0].onerror?.({} as SpeechSynthesisEvent))

  expect(playback).not.toHaveAttribute('data-playing')
  expect(isSpeechBusy()).toBe(false)
  expect(api.synthesizeSpeech).not.toHaveBeenCalled()
})

it('следует акценту настроек, пока пользователь не выбрал его на странице', async () => {
  render(<SoundsPage />)
  expect(screen.getByRole('radio', { name: 'Британский' })).toBeChecked()

  act(() => updateSpeechPreferences({ enLocale: 'en-US' }))

  expect(screen.getByRole('radio', { name: 'Американский' })).toBeChecked()
  expect(screen.queryByText('iː')).not.toBeInTheDocument()
})
