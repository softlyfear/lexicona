import { act, render, renderHook, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { api, ApiError, type ServerVoice } from './api'
import {
  cancelSpeech,
  isSpeechBusy,
  setSpeechOwner,
  speak,
  updateSpeechPreferences,
  useSpeech,
} from './speech'
import { Layout } from './components/Layout'
import { createElement } from 'react'
import { verbFormsSpeech } from './wordEdit'

const serverVoices: ServerVoice[] = [
  { id: 'us', name: 'Lessac', language: 'en-US', gender: 'female' },
  { id: 'gb', name: 'Alan', language: 'en-GB', gender: 'male' },
  { id: 'ru', name: 'Denis', language: 'ru-RU', gender: 'male' },
]
class FakeAudio {
  static instances: FakeAudio[] = []
  onended: (() => void) | null = null
  onerror: (() => void) | null = null
  onplaying: (() => void) | null = null
  pause = vi.fn()
  removeAttribute = vi.fn()
  play = vi.fn().mockResolvedValue(undefined)
  constructor(_src: string) {
    FakeAudio.instances.push(this)
  }
}

beforeEach(() => {
  FakeAudio.instances = []
  localStorage.clear()
  vi.spyOn(api, 'listSpeechVoices').mockResolvedValue({ available: true, voices: serverVoices })
  vi.stubGlobal('Audio', FakeAudio)
  vi.stubGlobal(
    'URL',
    Object.assign(URL, {
      createObjectURL: vi.fn().mockReturnValue('blob:test'),
      revokeObjectURL: vi.fn(),
    }),
  )
})
afterEach(() => {
  act(() => setSpeechOwner(null))
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

async function owner(id = 'a') {
  await act(async () => {
    setSpeechOwner(id)
    await Promise.resolve()
  })
}

describe('серверная речь', () => {
  it('запрашивает три формы глагола одним аудиофрагментом', async () => {
    const synthesize = vi.spyOn(api, 'synthesizeSpeech').mockResolvedValue(new Blob(['wav']))
    await owner()
    const parts = verbFormsSpeech('go', { past_simple: ['went'], past_participle: ['gone'] })

    await act(async () => speak(parts, 'en', { locale: 'en-GB' }))
    const player = FakeAudio.instances[0]!
    expect(player.play).toHaveBeenCalledOnce()
    await act(async () => player.onended?.())

    expect(synthesize).toHaveBeenCalledExactlyOnceWith(
      'go, went, gone',
      'gb',
      1,
      expect.any(AbortSignal),
    )
    expect(isSpeechBusy()).toBe(false)
  })

  it('продолжает список с заблокированного фрагмента и отменяет оставшиеся при новой речи', async () => {
    const synthesize = vi.spyOn(api, 'synthesizeSpeech').mockResolvedValue(new Blob(['wav']))
    vi.stubGlobal(
      'Audio',
      class extends FakeAudio {
        constructor(src: string) {
          super(src)
          this.play.mockRejectedValueOnce(new DOMException('gesture required', 'NotAllowedError'))
        }
      },
    )
    await owner()
    act(() => updateSpeechPreferences({ rate: 0.5 }))
    const parts = ['первый', 'второй', 'третий', 'четвёртый']
    const requestedTexts = () => synthesize.mock.calls.map(([text, , rate]) => [text, rate])
    await act(async () => speak(parts, 'ru'))
    expect(isSpeechBusy()).toBe(false)
    await act(async () => speak(parts, 'ru'))
    const player = FakeAudio.instances[0]!
    expect(player.play).toHaveBeenCalledTimes(2)
    expect(synthesize).toHaveBeenCalledOnce()

    await act(async () => player.onended?.())
    await act(async () => player.onended?.())
    expect(FakeAudio.instances).toHaveLength(1)
    expect(player.play).toHaveBeenCalledTimes(4)
    expect(requestedTexts().at(-1)).toEqual(['третий', 0.5])

    const staleEnd = player.onended
    await act(async () => speak('новое слово', 'ru'))
    await act(async () => staleEnd?.())
    expect(requestedTexts()).toEqual([
      ['первый', 0.5],
      ['второй', 0.5],
      ['третий', 0.5],
      ['новое слово', 0.5],
    ])
  })

  it('использует локальный голос в офлайне и снова выбирает серверный после подключения', async () => {
    const synthesize = vi.spyOn(api, 'synthesizeSpeech').mockResolvedValue(new Blob(['wav']))
    const remote = { lang: 'en-GB', voiceURI: 'remote', localService: false }
    const local = { lang: 'en-GB', voiceURI: 'local', localService: true }
    const browser = {
      getVoices: () => [remote, local],
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      cancel: vi.fn(),
      speak: vi.fn(),
    }
    vi.stubGlobal('speechSynthesis', browser)
    vi.stubGlobal('SpeechSynthesisUtterance', class {})
    await owner()
    act(() =>
      updateSpeechPreferences({ engineEnGB: 'server', enLocale: 'en-GB', enGBVoiceURI: 'remote' }),
    )

    act(() => speak('hello', 'en', { offline: true }))
    expect(browser.speak).toHaveBeenCalledWith(expect.objectContaining({ voice: local }))
    expect(synthesize).not.toHaveBeenCalled()

    await act(async () => speak('hello', 'en'))
    expect(synthesize).toHaveBeenCalledWith('hello', 'gb', 1, expect.any(AbortSignal))
  })

  it('выбирает голос акцента и пользователя и очищает WAV после завершения', async () => {
    const synthesize = vi.spyOn(api, 'synthesizeSpeech').mockResolvedValue(new Blob(['wav']))
    await owner()
    const { result } = renderHook(() => useSpeech())
    expect(result.current.serverState).toBe('ready')
    act(() => updateSpeechPreferences({ enLocale: 'en-GB', serverEnGB: 'gb', rate: 0.75 }))
    await act(async () => {
      speak('hello', 'en')
      await Promise.resolve()
    })
    expect(synthesize).toHaveBeenCalledWith('hello', 'gb', 0.75, expect.any(AbortSignal))
    const instance = FakeAudio.instances[0]
    expect(instance.play).toHaveBeenCalledOnce()
    expect(result.current.busy).toBe(true)
    act(() => instance.onended?.())
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:test')
    expect(instance.pause).toHaveBeenCalledOnce()
    expect(result.current.status).toContain('завершено')
    expect(result.current.busy).toBe(false)
    await owner('b')
    expect(result.current.preferences.enLocale).toBe('en-US')
    await owner('a')
    expect(result.current.preferences.serverEnGB).toBe('gb')
  })

  it('явно выбирает серверный UK для текущей фразы при общем выборе US', async () => {
    const synthesize = vi.spyOn(api, 'synthesizeSpeech').mockResolvedValue(new Blob(['wav']))
    await owner()
    act(() => updateSpeechPreferences({ serverEnUS: 'us', serverEnGB: 'gb' }))
    await act(async () => speak('schedule', 'en', { locale: 'en-GB' }))
    await act(async () => speak('schedule', 'en'))
    expect(synthesize).toHaveBeenNthCalledWith(1, 'schedule', 'gb', 1, expect.any(AbortSignal))
    expect(synthesize).toHaveBeenNthCalledWith(2, 'schedule', 'us', 1, expect.any(AbortSignal))
    expect(renderHook(() => useSpeech()).result.current.preferences.enLocale).toBe('en-US')
  })

  it('при отсутствии серверного UK ищет браузерный UK, затем любой английский голос', async () => {
    vi.mocked(api.listSpeechVoices).mockResolvedValue({
      available: true,
      voices: serverVoices.slice(0, 1),
    })
    const us = { lang: 'en-US', voiceURI: 'us', default: true } as SpeechSynthesisVoice
    const gb = { lang: 'en-GB', voiceURI: 'gb' } as SpeechSynthesisVoice
    const browser = {
      getVoices: () => [us, gb],
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      cancel: vi.fn(),
      speak: vi.fn(),
    }
    Object.defineProperty(window, 'speechSynthesis', { configurable: true, value: browser })
    vi.stubGlobal('SpeechSynthesisUtterance', class {})
    try {
      await owner()
      act(() => updateSpeechPreferences({ enGBVoiceURI: 'saved-on-other-device' }))
      act(() => speak('schedule', 'en', { locale: 'en-GB' }))
      expect(browser.speak).toHaveBeenLastCalledWith(expect.objectContaining({ voice: gb }))
      browser.getVoices = () => [us]
      act(() => speak('schedule', 'en', { locale: 'en-GB' }))
      expect(browser.speak).toHaveBeenLastCalledWith(expect.objectContaining({ voice: us }))
      expect(renderHook(() => useSpeech()).result.current.preferences.enGBVoiceURI).toBe(
        'saved-on-other-device',
      )
    } finally {
      Reflect.deleteProperty(window, 'speechSynthesis')
    }
  })

  it('при отсутствии серверного RU использует браузерный голос ru без региона', async () => {
    vi.mocked(api.listSpeechVoices).mockResolvedValue({
      available: true,
      voices: serverVoices.filter((voice) => voice.language !== 'ru-RU'),
    })
    const ru = { lang: 'ru', voiceURI: 'browser-ru', localService: true }
    const browser = {
      getVoices: () => [ru],
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      cancel: vi.fn(),
      speak: vi.fn(),
    }
    vi.stubGlobal('speechSynthesis', browser)
    vi.stubGlobal('SpeechSynthesisUtterance', class {})
    await owner()
    act(() => speak('словарь', 'ru'))
    expect(browser.speak).toHaveBeenCalledWith(expect.objectContaining({ voice: ru, lang: 'ru' }))
  })

  it('отменяет запрос и игнорирует опоздавший WAV', async () => {
    let resolve!: (blob: Blob) => void
    const synthesize = vi.spyOn(api, 'synthesizeSpeech').mockReturnValue(
      new Promise((done) => {
        resolve = done
      }),
    )
    await owner()
    act(() => speak('hello', 'en'))
    expect(isSpeechBusy()).toBe(true)
    const signal = synthesize.mock.calls[0][3]
    act(() => cancelSpeech())
    expect(isSpeechBusy()).toBe(false)
    expect(signal.aborted).toBe(true)
    await act(async () => resolve(new Blob(['wav'])))
    expect(URL.createObjectURL).not.toHaveBeenCalled()
  })

  it('не подменяет серверный голос браузерным при сбое или отказе play', async () => {
    const synthesize = vi
      .spyOn(api, 'synthesizeSpeech')
      .mockRejectedValueOnce(new ApiError(503, 'speech_busy'))
      .mockResolvedValueOnce(new Blob(['wav']))
    await owner()
    const { result } = renderHook(() => useSpeech())
    await act(async () => {
      speak('hello', 'en')
      await Promise.resolve()
    })
    expect(result.current.status).toContain('занят')
    expect(result.current.busy).toBe(false)
    vi.stubGlobal(
      'Audio',
      class extends FakeAudio {
        constructor(src: string) {
          super(src)
          this.play.mockRejectedValue(new Error('autoplay denied'))
        }
      },
    )
    await act(async () => {
      speak('hello', 'en')
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(synthesize).toHaveBeenCalledTimes(2)
    expect(result.current.status).toContain('Попробуйте ещё раз')
    expect(result.current.busy).toBe(false)
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:test')
  })

  it('повторно воспроизводит готовый WAV по нажатию после отказа iOS без нового запроса', async () => {
    const synthesize = vi.spyOn(api, 'synthesizeSpeech').mockResolvedValue(new Blob(['wav']))
    vi.stubGlobal(
      'Audio',
      class extends FakeAudio {
        constructor(src: string) {
          super(src)
          this.play.mockRejectedValueOnce(new DOMException('gesture required', 'NotAllowedError'))
        }
      },
    )
    await owner()
    const { result } = renderHook(() => useSpeech())
    await act(async () => {
      speak('hello', 'en')
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(result.current.status).toContain('Аудио готово')
    expect(result.current.busy).toBe(false)
    expect(URL.revokeObjectURL).not.toHaveBeenCalled()
    const current = FakeAudio.instances[0]
    act(() => {
      speak('hello', 'en')
      expect(current.play).toHaveBeenCalledTimes(2)
    })
    expect(synthesize).toHaveBeenCalledOnce()
    expect(result.current.busy).toBe(true)
    act(() => cancelSpeech())
    expect(result.current.busy).toBe(false)
    expect(current.pause).toHaveBeenCalledOnce()
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:test')
  })

  it('сообщает о необходимости повторного нажатия на любой странице приложения', async () => {
    let finish!: (blob: Blob) => void
    vi.spyOn(api, 'synthesizeSpeech').mockReturnValue(
      new Promise((resolve) => {
        finish = resolve
      }),
    )
    vi.stubGlobal(
      'Audio',
      class extends FakeAudio {
        constructor(src: string) {
          super(src)
          this.play.mockRejectedValueOnce(new DOMException('gesture required', 'NotAllowedError'))
        }
      },
    )
    await act(async () => {
      render(
        createElement(
          MemoryRouter,
          null,
          createElement(Layout, {
            user: {
              id: 'a',
              login: 'a',
              is_admin: false,
              difficulty: 'medium',
              ai_translation_enabled: false,
            },
          }),
        ),
      )
      await Promise.resolve()
    })
    act(() => speak('hello', 'en'))
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Остановить речь' })).not.toBeInTheDocument()
    await act(async () => {
      finish(new Blob(['wav']))
      await Promise.resolve()
    })
    expect(screen.getByRole('status')).toHaveTextContent('Аудио готово. Нажмите озвучку ещё раз.')
    expect(screen.queryByRole('button', { name: 'Остановить речь' })).not.toBeInTheDocument()
    act(() => cancelSpeech())
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
  })

  it('не использует отсутствующий сохранённый голос и защищается от старых метаданных', async () => {
    let resolve!: (value: { available: boolean; voices: ServerVoice[] }) => void
    vi.mocked(api.listSpeechVoices).mockReturnValueOnce(
      new Promise((done) => {
        resolve = done
      }),
    )
    const synthesize = vi.spyOn(api, 'synthesizeSpeech')
    act(() => setSpeechOwner('old'))
    await owner('new')
    await act(async () => resolve({ available: true, voices: [{ ...serverVoices[0], id: 'old' }] }))
    const { result } = renderHook(() => useSpeech())
    expect(result.current.serverVoices[0].id).toBe('us')
    act(() => updateSpeechPreferences({ serverEnUS: 'missing' }))
    await act(async () => {
      speak('hello', 'en')
      await Promise.resolve()
    })
    expect(synthesize).toHaveBeenCalledWith('hello', 'us', 1, expect.any(AbortSignal))
  })

  it('сохраняет старый en-AU и использует браузер при отсутствии серверного акцента', async () => {
    localStorage.setItem(
      'lexicona:speech:v1:a',
      JSON.stringify({
        version: 1,
        enLocale: 'en-AU',
        enVoiceURI: 'au',
        ruVoiceURI: null,
        rate: 1,
        autoPrompt: true,
      }),
    )
    const australian = {
      lang: 'en-AU',
      voiceURI: 'au',
      name: 'Australian',
      default: true,
      localService: true,
    } as SpeechSynthesisVoice
    const browser = {
      getVoices: () => [australian],
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      cancel: vi.fn(),
      speak: vi.fn((_utterance: SpeechSynthesisUtterance) => {}),
    }
    Object.defineProperty(window, 'speechSynthesis', { configurable: true, value: browser })
    vi.stubGlobal(
      'SpeechSynthesisUtterance',
      class {
        constructor(_text: string) {}
      },
    )
    const synthesize = vi.spyOn(api, 'synthesizeSpeech')
    await owner()
    act(() => speak('hello', 'en'))
    expect(browser.speak).toHaveBeenCalledOnce()
    expect(browser.speak.mock.calls[0][0]).toMatchObject({ voice: australian, lang: 'en-AU' })
    expect(synthesize).not.toHaveBeenCalled()
    browser.getVoices = () => [{ ...australian, lang: 'en-US', voiceURI: 'us' }]
    act(() => speak('hello again', 'en'))
    expect(browser.speak).toHaveBeenCalledOnce()
    act(() => updateSpeechPreferences({ engineEn: 'server' }))
    act(() => speak('hello', 'en'))
    expect(browser.speak).toHaveBeenCalledOnce()
    expect(synthesize).not.toHaveBeenCalled()
    Reflect.deleteProperty(window, 'speechSynthesis')
  })

  it('раздельно применяет источники US, UK и RU и оставляет браузер в офлайне', async () => {
    const synthesize = vi.spyOn(api, 'synthesizeSpeech').mockResolvedValue(new Blob(['wav']))
    const russian = {
      lang: 'ru-RU',
      voiceURI: 'browser-ru',
      name: 'Browser RU',
      default: true,
      localService: true,
    } as SpeechSynthesisVoice
    const british = { ...russian, lang: 'en-GB', voiceURI: 'browser-gb' }
    let spoken: SpeechSynthesisUtterance | undefined
    const browser = {
      getVoices: () => [russian, british],
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      cancel: vi.fn(),
      speak: vi.fn((utterance: SpeechSynthesisUtterance) => {
        spoken = utterance
      }),
    }
    Object.defineProperty(window, 'speechSynthesis', { configurable: true, value: browser })
    vi.stubGlobal(
      'SpeechSynthesisUtterance',
      class {
        text: string
        voice: SpeechSynthesisVoice | null = null
        lang = ''
        rate = 1
        constructor(text: string) {
          this.text = text
        }
      },
    )
    await owner()
    act(() =>
      updateSpeechPreferences({
        engineEnUS: 'server',
        engineEnGB: 'browser',
        engineRu: 'browser',
        rate: 1.25,
      }),
    )
    await act(async () => {
      speak('hello', 'en')
      await Promise.resolve()
    })
    expect(synthesize).toHaveBeenCalledWith('hello', 'us', 1.25, expect.any(AbortSignal))
    expect(browser.speak).not.toHaveBeenCalled()
    act(() => speak('hello', 'en', { locale: 'en-GB' }))
    expect(spoken).toMatchObject({ text: 'hello', voice: british, lang: 'en-GB' })
    act(() => speak('кот', 'ru'))
    expect(synthesize).toHaveBeenCalledOnce()
    expect(spoken).toMatchObject({ text: 'кот', rate: 1.25, lang: 'ru-RU' })

    act(() => updateSpeechPreferences({ engineRu: 'server', serverRu: 'ru' }))
    await act(async () => speak('кошка', 'ru'))
    expect(synthesize).toHaveBeenNthCalledWith(2, 'кошка', 'ru', 1.25, expect.any(AbortSignal))
    expect(browser.speak).toHaveBeenCalledTimes(2)
    act(() => speak('словарь', 'ru', { offline: true }))
    expect(synthesize).toHaveBeenCalledTimes(2)
    expect(spoken).toMatchObject({ text: 'словарь', voice: russian })
    Reflect.deleteProperty(window, 'speechSynthesis')
  })
})
