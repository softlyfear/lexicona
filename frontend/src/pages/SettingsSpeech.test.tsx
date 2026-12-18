import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'
import { api } from '../api'
import { setSpeechOwner } from '../speech'
import { SettingsPage } from './SettingsPage'

function voiceDisclosure(label: string) {
  return screen.getByText(`Настроить голос ${label}`, { selector: 'summary' })
}

function mockBrowserVoices(
  voices: Pick<SpeechSynthesisVoice, 'lang' | 'voiceURI' | 'name' | 'localService'>[],
) {
  const speak = vi.fn()
  Object.defineProperty(window, 'speechSynthesis', {
    configurable: true,
    value: {
      getVoices: () => voices,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      cancel: vi.fn(),
      speak,
    },
  })
  return speak
}

afterEach(() => {
  act(() => setSpeechOwner(null))
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  localStorage.clear()
  Reflect.deleteProperty(window, 'speechSynthesis')
})

it('shows the local EN and RU voice availability when offline practice is enabled', async () => {
  vi.spyOn(api, 'listSpeechVoices').mockResolvedValue({ available: false, voices: [] })
  mockBrowserVoices([
    { lang: 'en_US', voiceURI: 'local', name: 'English', localService: true },
    { lang: 'ru_RU', voiceURI: 'remote', name: 'Russian', localService: false },
  ])
  await act(async () => setSpeechOwner('a'))
  render(
    <QueryClientProvider client={new QueryClient()}>
      <SettingsPage
        user={{
          id: 'a',
          login: 'a',
          is_admin: false,
          difficulty: 'medium',
          ai_translation_enabled: false,
        }}
        offline={{
          supported: true,
          optedIn: true,
          ready: false,
          message: '',
          settingError: '',
          changeOptIn: vi.fn(),
        }}
      />
    </QueryClientProvider>,
  )
  const voices = screen.getByText('Локальные голоса').parentElement!
  expect(within(voices).getByText('English')).toBeVisible()
  expect(within(voices).getByText('не найден')).toBeVisible()
  await userEvent.setup().click(voiceDisclosure('US'))
  expect(
    within(screen.getByLabelText('Голос US')).getByRole('option', {
      name: 'English (en_US, локальный)',
    }),
  ).toBeInTheDocument()
})

it('выбирает и сохраняет источник и голос отдельно для US, UK и RU', async () => {
  vi.spyOn(api, 'listSpeechVoices').mockResolvedValue({
    available: true,
    voices: [
      { id: 'us', name: 'Lessac', language: 'en-US', gender: 'female' },
      { id: 'sam', name: 'Sam', language: 'en-US', gender: 'nonbinary' },
      { id: 'gb', name: 'Alan', language: 'en-GB', gender: 'male' },
      { id: 'ru', name: 'Denis', language: 'ru-RU', gender: 'male' },
    ],
  })
  mockBrowserVoices([
    { lang: 'en-US', voiceURI: 'browser-us', name: 'American', localService: true },
    { lang: 'en-GB', voiceURI: 'browser-gb', name: 'British', localService: true },
    { lang: 'ru-RU', voiceURI: 'browser-ru', name: 'Russian', localService: true },
  ])
  const synthesize = vi.spyOn(api, 'synthesizeSpeech').mockRejectedValue(new Error('unavailable'))
  await act(async () => {
    setSpeechOwner('a')
    await Promise.resolve()
  })
  const client = new QueryClient()
  render(
    <QueryClientProvider client={client}>
      <SettingsPage
        user={{
          id: 'a',
          login: 'a',
          is_admin: false,
          difficulty: 'medium',
          ai_translation_enabled: false,
        }}
      />
    </QueryClientProvider>,
  )
  const user = userEvent.setup()
  const us = screen.getByRole('combobox', { name: 'Источник US' })
  const uk = screen.getByRole('combobox', { name: 'Источник UK' })
  const ru = screen.getByRole('combobox', { name: 'Источник RU' })
  const accent = screen.getByRole('combobox', { name: 'Вариант английского' })
  expect(screen.queryByText(/в этом браузере/)).not.toBeInTheDocument()
  expect(screen.queryByRole('combobox', { name: 'Источник EN' })).not.toBeInTheDocument()
  for (const source of [us, uk, ru]) {
    expect(source).toHaveValue('auto')
    expect(within(source).getByRole('option', { name: 'Сервер' })).toBeEnabled()
  }
  expect(screen.queryByRole('button', { name: 'Остановить речь' })).not.toBeInTheDocument()
  for (const label of ['US', 'UK', 'RU']) {
    expect(voiceDisclosure(label).parentElement).not.toHaveAttribute('open')
    expect(screen.getByLabelText(`Голос ${label}`)).not.toBeVisible()
    expect(screen.getByRole('button', { name: `Проверить ${label}` })).toBeVisible()
  }
  await user.click(screen.getByRole('button', { name: 'Проверить US' }))
  expect(voiceDisclosure('US').parentElement).not.toHaveAttribute('open')
  const usDisclosure = voiceDisclosure('US')
  usDisclosure.focus()
  expect(usDisclosure).toHaveFocus()
  await user.click(usDisclosure)
  expect(usDisclosure.parentElement).toHaveAttribute('open')
  expect(screen.getByRole('combobox', { name: 'Голос US' })).toBeVisible()
  expect(screen.getByLabelText('Голос UK')).not.toBeVisible()
  expect(screen.getByLabelText('Голос RU')).not.toBeVisible()
  await user.click(voiceDisclosure('UK'))
  await user.click(voiceDisclosure('RU'))
  expect(usDisclosure.parentElement).toHaveAttribute('open')
  expect(
    within(screen.getByLabelText('Голос US')).getByRole('option', {
      name: 'Lessac (en-US, женский)',
    }),
  ).toBeInTheDocument()
  expect(
    within(screen.getByLabelText('Голос US')).getByRole('option', {
      name: 'Sam (en-US, небинарный)',
    }),
  ).toBeInTheDocument()
  expect(
    within(screen.getByLabelText('Голос RU')).getByRole('option', {
      name: 'Denis (ru-RU, мужской)',
    }),
  ).toBeInTheDocument()
  expect(
    within(screen.getByLabelText('Голос UK')).getByRole('option', {
      name: 'Alan (en-GB, мужской)',
    }),
  ).toBeInTheDocument()
  expect(
    within(screen.getByLabelText('Голос UK')).queryByRole('option', { name: /Lessac/ }),
  ).not.toBeInTheDocument()
  await user.selectOptions(screen.getByLabelText('Голос US'), 'sam')
  await user.selectOptions(screen.getByLabelText('Голос UK'), 'gb')
  await user.selectOptions(accent, 'en-GB')
  await user.selectOptions(us, 'browser')
  expect(uk).toHaveValue('auto')
  expect(ru).toHaveValue('auto')
  expect(accent).toHaveValue('en-GB')
  const usVoice = screen.getByLabelText('Голос US')
  expect(within(usVoice).queryByRole('option', { name: /British|Lessac/ })).not.toBeInTheDocument()
  await user.selectOptions(usVoice, 'browser-us')
  await user.selectOptions(uk, 'browser')
  expect(us).toHaveValue('browser')
  expect(ru).toHaveValue('auto')
  expect(accent).toHaveValue('en-GB')
  const ukVoice = screen.getByLabelText('Голос UK')
  expect(within(ukVoice).queryByRole('option', { name: /American|Alan/ })).not.toBeInTheDocument()
  await user.selectOptions(ukVoice, 'browser-gb')
  await user.selectOptions(uk, 'server')
  expect(screen.getByLabelText('Голос UK')).toHaveValue('gb')
  await user.selectOptions(ru, 'browser')
  await user.selectOptions(screen.getByLabelText('Голос RU'), 'browser-ru')
  await user.selectOptions(ru, 'server')
  expect(us).toHaveValue('browser')
  expect(uk).toHaveValue('server')
  expect(accent).toHaveValue('en-GB')
  await user.selectOptions(screen.getByLabelText('Голос RU'), 'ru')
  expect(screen.getByRole('option', { name: 'Очень медленная' })).toBeInTheDocument()
  expect(screen.getByRole('option', { name: 'Быстрая' })).toBeInTheDocument()
  await user.selectOptions(screen.getByLabelText('Скорость'), '1.5')
  expect(screen.getByLabelText('Английский')).toBeChecked()
  expect(screen.getByLabelText('Русский')).toBeChecked()
  await user.click(screen.getByLabelText('Русский'))
  expect(screen.getByLabelText('Русский')).not.toBeChecked()
  await user.selectOptions(accent, 'en-US')
  for (const label of ['UK', 'RU']) {
    await user.click(voiceDisclosure(label))
    expect(screen.getByLabelText(`Голос ${label}`)).not.toBeVisible()
  }
  await user.click(screen.getByRole('button', { name: 'Проверить UK' }))
  const previewRu = screen.getByRole('button', { name: 'Проверить RU' })
  previewRu.focus()
  await user.keyboard('{Enter}')
  await user.keyboard('{Enter}')
  expect(synthesize.mock.calls.map(([, id]) => id)).toEqual(['us', 'gb', 'ru', 'ru'])
  expect(voiceDisclosure('UK').parentElement).not.toHaveAttribute('open')
  expect(voiceDisclosure('RU').parentElement).not.toHaveAttribute('open')
  expect(await screen.findByText(/Не удалось озвучить текст/)).toBeVisible()
  expect(JSON.parse(localStorage.getItem('lexicona:speech:v1:a')!)).toMatchObject({
    enLocale: 'en-US',
    engineEn: 'auto',
    engineEnUS: 'browser',
    engineEnGB: 'server',
    engineRu: 'server',
    enUSVoiceURI: 'browser-us',
    enGBVoiceURI: 'browser-gb',
    ruVoiceURI: 'browser-ru',
    serverEnUS: 'sam',
    serverEnGB: 'gb',
    serverRu: 'ru',
    rate: 1.5,
    speakRu: false,
  })
  await act(async () => {
    setSpeechOwner(null)
    setSpeechOwner('a')
  })
  expect(us).toHaveValue('browser')
  expect(uk).toHaveValue('server')
  expect(ru).toHaveValue('server')
  expect(screen.getByLabelText('Голос US')).toHaveValue('browser-us')
  expect(screen.getByLabelText('Голос UK')).toHaveValue('gb')
  expect(screen.getByLabelText('Голос RU')).toHaveValue('ru')
})

it('сохраняет два браузерных голоса при смене варианта английского', async () => {
  vi.spyOn(api, 'listSpeechVoices').mockResolvedValue({ available: false, voices: [] })
  mockBrowserVoices([
    { lang: 'en-US', voiceURI: 'browser-us', name: 'American', localService: true },
    { lang: 'en-GB', voiceURI: 'browser-gb', name: 'British', localService: true },
  ])
  await act(async () => setSpeechOwner('a'))
  const client = new QueryClient()
  render(
    <QueryClientProvider client={client}>
      <SettingsPage
        user={{
          id: 'a',
          login: 'a',
          is_admin: false,
          difficulty: 'medium',
          ai_translation_enabled: false,
        }}
      />
    </QueryClientProvider>,
  )
  const user = userEvent.setup()
  await user.selectOptions(screen.getByLabelText('Источник US'), 'browser')
  await user.selectOptions(screen.getByLabelText('Источник UK'), 'browser')
  await user.selectOptions(screen.getByLabelText('Источник RU'), 'browser')
  expect(screen.queryByText(/Серверные голоса недоступны/)).not.toBeInTheDocument()
  expect(screen.getByText('Подходящий RU голос не найден.')).toBeVisible()
  expect(voiceDisclosure('RU').parentElement).not.toHaveAttribute('open')
  await user.click(voiceDisclosure('US'))
  await user.click(voiceDisclosure('UK'))
  const us = screen.getByLabelText('Голос US')
  const uk = screen.getByLabelText('Голос UK')
  expect(within(us).queryByRole('option', { name: /British/ })).not.toBeInTheDocument()
  expect(within(uk).queryByRole('option', { name: /American/ })).not.toBeInTheDocument()
  await user.selectOptions(us, 'browser-us')
  await user.selectOptions(uk, 'browser-gb')
  await user.selectOptions(screen.getByLabelText('Вариант английского'), 'en-GB')
  expect(us).toHaveValue('browser-us')
  expect(uk).toHaveValue('browser-gb')
  expect(JSON.parse(localStorage.getItem('lexicona:speech:v1:a')!)).toMatchObject({
    enLocale: 'en-GB',
    enUSVoiceURI: 'browser-us',
    enGBVoiceURI: 'browser-gb',
  })
})

it('при неполном каталоге блокирует недоступный сервер и сохраняет предыдущий выбор', async () => {
  localStorage.setItem(
    'lexicona:speech:v1:a',
    JSON.stringify({
      version: 1,
      enLocale: 'en-AU',
      enVoiceURI: 'au',
      ruVoiceURI: null,
      rate: 1,
      autoPrompt: true,
      engineEnGB: 'server',
    }),
  )
  let loadCatalog!: () => void
  vi.spyOn(api, 'listSpeechVoices')
    .mockResolvedValueOnce({ available: false, voices: [] })
    .mockReturnValueOnce(
      new Promise((resolve) => {
        loadCatalog = () =>
          resolve({
            available: true,
            voices: [{ id: 'us', name: 'Lessac', language: 'en-US', gender: 'female' }],
          })
      }),
    )
  const playVoice = mockBrowserVoices([
    { lang: 'en-AU', voiceURI: 'au', name: 'Australian', localService: true },
    { lang: 'en-GB', voiceURI: 'gb-browser', name: 'British', localService: true },
    { lang: 'ru', voiceURI: 'ru-browser', name: 'Russian', localService: true },
  ])
  vi.stubGlobal(
    'SpeechSynthesisUtterance',
    class {
      text: string
      constructor(text: string) {
        this.text = text
      }
    },
  )
  await act(async () => {
    setSpeechOwner('a')
    await Promise.resolve()
  })
  const client = new QueryClient()
  render(
    <QueryClientProvider client={client}>
      <SettingsPage
        user={{
          id: 'a',
          login: 'a',
          is_admin: false,
          difficulty: 'medium',
          ai_translation_enabled: false,
        }}
      />
    </QueryClientProvider>,
  )
  const user = userEvent.setup()
  expect(screen.getByLabelText('Вариант английского')).toHaveValue('en-AU')
  const us = screen.getByRole('combobox', { name: 'Источник US' })
  const uk = screen.getByRole('combobox', { name: 'Источник UK' })
  const ru = screen.getByRole('combobox', { name: 'Источник RU' })
  const custom = screen.getByRole('combobox', { name: 'Источник EN' })
  expect(uk).toHaveValue('server')
  expect(within(us).getByRole('option', { name: 'Сервер' })).toBeDisabled()
  await user.click(screen.getByRole('button', { name: 'Повторить загрузку голосов' }))
  expect(screen.getByRole('status')).toHaveTextContent('Загружаем серверные голоса…')
  expect(uk).toHaveValue('server')
  expect(within(us).getByRole('option', { name: 'Сервер' })).toBeDisabled()
  await act(async () => loadCatalog())
  expect(within(us).getByRole('option', { name: 'Сервер' })).toBeEnabled()
  for (const source of [uk, ru, custom]) {
    expect(within(source).getByRole('option', { name: 'Сервер' })).toBeDisabled()
  }
  expect(uk).toHaveValue('server')
  expect(uk).toHaveAccessibleDescription('Для UK нет серверного голоса.')
  expect(screen.queryByLabelText('Голос UK')).not.toBeInTheDocument()
  expect(screen.getByText('Для UK нет серверного голоса.')).toBeVisible()
  expect(custom).toHaveValue('auto')
  expect(ru).toHaveValue('auto')
  expect(voiceDisclosure('EN').parentElement).not.toHaveAttribute('open')
  expect(screen.getByLabelText('Голос EN')).not.toBeVisible()
  expect(screen.getByText('Для EN нет серверного голоса. Озвучивание через браузер.')).toBeVisible()
  await user.click(screen.getByRole('button', { name: 'Проверить EN' }))
  expect(playVoice).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      text: 'Hello. This is an English voice test.',
      lang: 'en-AU',
      voice: expect.objectContaining({ voiceURI: 'au' }),
    }),
  )
  await user.selectOptions(custom, 'browser')
  expect(voiceDisclosure('EN').parentElement).not.toHaveAttribute('open')
  await user.click(voiceDisclosure('EN'))
  await user.click(voiceDisclosure('RU'))
  expect(screen.getByLabelText('Голос EN')).toHaveValue('au')
  expect(
    within(screen.getByLabelText('Голос EN')).getByRole('option', {
      name: 'Australian (en-AU, локальный)',
    }),
  ).toBeInTheDocument()
  expect(
    within(screen.getByLabelText('Голос RU')).getByRole('option', {
      name: 'Russian (ru, локальный)',
    }),
  ).toBeInTheDocument()
  expect(uk).toHaveValue('server')
  expect(JSON.parse(localStorage.getItem('lexicona:speech:v1:a')!)).toMatchObject({
    engineEn: 'browser',
    engineEnUS: 'auto',
    engineEnGB: 'server',
    engineRu: 'auto',
  })
  await user.selectOptions(uk, 'auto')
  expect(uk).toHaveValue('auto')
  await user.selectOptions(uk, 'server')
  expect(uk).toHaveValue('auto')
  await user.click(voiceDisclosure('UK'))
  expect(
    within(screen.getByLabelText('Голос UK')).getByRole('option', {
      name: 'British (en-GB, локальный)',
    }),
  ).toBeInTheDocument()
  expect(us).toHaveValue('auto')
  expect(ru).toHaveValue('auto')
  expect(screen.getByLabelText('Вариант английского')).toHaveValue('en-AU')
})
