import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { api, type Word } from '../api'
import { setSpeechOwner } from '../speech'
import { WordsPage } from './WordsPage'

vi.mock('../api', async (original) => {
  const actual = await original<typeof import('../api')>()
  return { ...actual, api: { listWords: vi.fn(), listTags: vi.fn() } }
})

const word: Word = {
  edit_revision: 1,
  id: '1',
  headword: 'cat',
  translations: ['кот'],
  progress: 0,
  is_excluded: false,
  is_learned: false,
  transcription: null,
  example_en: null,
  example_ru: null,
  note: null,
  created_at: '',
  updated_at: '',
  tags: [],
}
const voice = {
  lang: 'en-US',
  voiceURI: 'en',
  name: 'English',
  default: true,
  localService: true,
} as SpeechSynthesisVoice
let voices: SpeechSynthesisVoice[]
let changed: () => void
let current: SpeechSynthesisUtterance
const engine = {
  getVoices: () => voices,
  addEventListener: (_name: string, callback: () => void) => {
    changed = callback
  },
  removeEventListener: vi.fn(),
  cancel: vi.fn(),
  speak: vi.fn((value: SpeechSynthesisUtterance) => {
    current = value
  }),
}
class Utterance {
  text: string
  constructor(text: string) {
    this.text = text
  }
}
beforeEach(() => {
  vi.clearAllMocks()
  voices = []
  vi.mocked(api.listWords).mockResolvedValue([word])
  vi.mocked(api.listTags).mockResolvedValue([])
  Object.defineProperty(window, 'speechSynthesis', { configurable: true, value: engine })
  vi.stubGlobal('SpeechSynthesisUtterance', Utterance)
})
afterEach(() => {
  setSpeechOwner(null)
  localStorage.clear()
  vi.unstubAllGlobals()
  Reflect.deleteProperty(window, 'speechSynthesis')
})

it('скрывает русскую кнопку, если русский выключен', async () => {
  localStorage.setItem(
    'lexicona:speech:v1:a',
    JSON.stringify({
      version: 1,
      enLocale: 'en-US',
      enVoiceURI: null,
      ruVoiceURI: null,
      rate: 1,
      autoPrompt: true,
      speakEn: true,
      speakRu: false,
    }),
  )
  setSpeechOwner('a')
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <WordsPage userId="a" />
      </MemoryRouter>
    </QueryClientProvider>,
  )
  expect(await screen.findByRole('button', { name: 'Произнести EN «cat»' })).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Озвучить переводы «cat»' })).not.toBeInTheDocument()
})

it('показывает переводы через запятую и озвучивает весь список в исходном порядке', async () => {
  const russian = { ...voice, lang: 'ru-RU', voiceURI: 'ru', name: 'Russian' }
  voices = [voice, russian]
  vi.mocked(api.listWords).mockResolvedValue([
    { ...word, translations: ['кот', 'кошка', 'питомец'] },
  ])
  setSpeechOwner('a')
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const user = userEvent.setup()
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <WordsPage userId="a" />
      </MemoryRouter>
    </QueryClientProvider>,
  )

  const text = await screen.findByText('кот, кошка, питомец', { exact: true })
  expect(text).toBeVisible()
  const summary = screen.getByLabelText('Действия со словом «cat»')
  expect(summary.closest('details')).not.toHaveAttribute('open')
  const audio = screen.getByRole('button', { name: 'Озвучить переводы «cat»' })
  expect(text.parentElement).toContainElement(audio)
  await user.click(audio)
  expect(engine.speak).toHaveBeenCalledOnce()
  expect(current).toMatchObject({ text: 'кот; кошка; питомец', lang: 'ru-RU', voice: russian })

  await user.click(summary)
  expect(
    within(summary.closest('details')!).queryByRole('button', { name: /озвучить|произнести/i }),
  ).not.toBeInTheDocument()
})

it('озвучивает все десять длинных переводов без обрезки', async () => {
  const translations = Array.from('абвгдежзий', (letter) => letter.repeat(200))
  const russian = { ...voice, lang: 'ru-RU', voiceURI: 'ru', name: 'Russian' }
  voices = [russian]
  vi.mocked(api.listWords).mockResolvedValue([{ ...word, translations }])
  setSpeechOwner('a')
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <WordsPage userId="a" />
      </MemoryRouter>
    </QueryClientProvider>,
  )

  await userEvent.click(await screen.findByRole('button', { name: 'Озвучить переводы «cat»' }))
  for (const translation of translations) {
    expect(current).toMatchObject({ text: translation, lang: 'ru-RU', voice: russian })
    act(() => current.onend?.({} as SpeechSynthesisEvent))
  }
  expect(engine.speak).toHaveBeenCalledTimes(10)
})

it('озвучивает английское слово с сохранённой британской IPA британским голосом', async () => {
  const british = { ...voice, lang: 'en-GB', voiceURI: 'gb', default: false }
  voices = [voice, british]
  vi.mocked(api.listWords).mockResolvedValue([
    { ...word, transcription: '/kæt/', transcription_dialect: 'UK' },
  ])
  setSpeechOwner('a')
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const user = userEvent.setup()
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <WordsPage userId="a" />
      </MemoryRouter>
    </QueryClientProvider>,
  )
  expect(await screen.findByText('/kæt/')).toBeInTheDocument()
  expect(screen.queryByText(/UK ·/)).not.toBeInTheDocument()
  await user.click(screen.getByRole('button', { name: 'Произнести EN «cat»' }))
  expect(current).toMatchObject({ text: 'cat', lang: 'en-GB', voice: british })
})

it('озвучивает базовую форму и все варианты по порядку, включая повторы', async () => {
  const british = { ...voice, lang: 'en-GB', voiceURI: 'gb', default: false }
  voices = [voice, british]
  vi.mocked(api.listWords).mockResolvedValue([
    {
      ...word,
      headword: 'Learns',
      verb_base: 'learn',
      verb_forms: { past_simple: ['learned', 'learnt'], past_participle: ['learned', 'learnt'] },
      transcription_dialect: 'UK',
    },
  ])
  setSpeechOwner('a')
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <WordsPage userId="a" />
      </MemoryRouter>
    </QueryClientProvider>,
  )
  expect(await screen.findByText('learn → learned / learnt → learned / learnt')).toBeVisible()
  await userEvent.click(screen.getByRole('button', { name: 'Озвучить формы «Learns»' }))
  for (const text of ['learn', 'learned', 'learnt', 'learned', 'learnt']) {
    expect(current).toMatchObject({ text, lang: 'en-GB', voice: british })
    act(() => current.onend?.({} as SpeechSynthesisEvent))
  }
  expect(engine.speak).toHaveBeenCalledTimes(5)
})

it.each(['Добавить слово', 'Изменить «cat»'])('%s отменяет текущую речь', async (action) => {
  voices = [voice]
  setSpeechOwner('a')
  const user = userEvent.setup()
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <WordsPage userId="a" />
      </MemoryRouter>
    </QueryClientProvider>,
  )
  await user.click(await screen.findByRole('button', { name: 'Произнести EN «cat»' }))
  expect(engine.speak).toHaveBeenCalledOnce()
  const old = current
  const before = engine.cancel.mock.calls.length
  await user.click(screen.getByRole('button', { name: action }))
  expect(engine.cancel).toHaveBeenCalledTimes(before + 1)
  expect(screen.getByLabelText('Слово или выражение (EN)')).toBeInTheDocument()
  if (action === 'Добавить слово')
    expect(screen.queryByRole('button', { name: 'Остановить речь' })).not.toBeInTheDocument()
  act(() => old.onerror?.({} as SpeechSynthesisErrorEvent))
  expect(screen.queryByText(/Не удалось воспроизвести речь/)).not.toBeInTheDocument()
})

it.each(['Добавить слово', 'Изменить «cat»'])('%s отменяет ожидающий голос', async (action) => {
  setSpeechOwner('a')
  const user = userEvent.setup()
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <WordsPage userId="a" />
      </MemoryRouter>
    </QueryClientProvider>,
  )
  await user.click(await screen.findByRole('button', { name: 'Произнести EN «cat»' }))
  expect(engine.speak).not.toHaveBeenCalled()
  expect(screen.queryByText('Ожидание голосов…')).not.toBeInTheDocument()
  await user.click(screen.getByRole('button', { name: action }))
  voices = [voice]
  act(() => changed())
  expect(engine.speak).not.toHaveBeenCalled()
  expect(screen.queryByText('Ожидание голосов…')).not.toBeInTheDocument()
})
