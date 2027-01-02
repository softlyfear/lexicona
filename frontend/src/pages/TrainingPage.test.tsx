import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError, api, type Word } from '../api'
import { ConfirmDialogHost } from '../components/ConfirmDialog'
import ui from '../components/ui.module.css'
import * as speech from '../speech'
import { parseTranslations } from '../words'
import css from './pages.module.css'
import { Run, TrainingPage } from './TrainingPage'
import { summaryFixture } from './trainingSummaryFixture'

vi.mock('../api', async (original) => {
  const actual = await original<typeof import('../api')>()
  return {
    ...actual,
    api: {
      startTraining: vi.fn(),
      trainingSummary: vi.fn(),
      previewTraining: () =>
        Promise.resolve({
          count: 10,
          selection_seed: '0123456789abcdef0123456789abcdef',
          unavailable_reason: null,
        }),
      latestTraining: () => Promise.resolve(null),
      finishTraining: () => Promise.resolve({ id: 's', status: 'finished', finished_at: '' }),
      listTags: () => Promise.resolve([]),
      answer: vi.fn(),
      revealAnswer: vi.fn(),
      getWord: vi.fn(),
      updateTrainingWord: vi.fn(),
    },
  }
})

const relevant: Word = {
  edit_revision: 1,
  id: 'w1',
  headword: 'relevant',
  translations: ['соответствующий'],
  transcription: 'ˈrɛlɪvənt',
  example_en: null,
  example_ru: null,
  note: null,
  tags: [],
  progress: 4,
  is_excluded: false,
  is_learned: false,
  created_at: '',
  updated_at: '',
}

const relevantSession = {
  id: 's',
  purpose: 'free' as const,
  mode: 'choice' as const,
  direction: 'en_ru' as const,
  items: [
    {
      id: 'i1',
      word_id: 'w1',
      prompt: 'relevant',
      transcription: 'ˈrɛlɪvənt',
      options: ['слово', 'птица', 'сильный', 'соответствующий', 'соусник', 'утро'],
    },
  ],
}

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  client.setQueryData(['training', 'latest'], null)
  const view = render(
    <QueryClientProvider client={client}>
      <TrainingPage />
      <ConfirmDialogHost />
    </QueryClientProvider>,
  )
  return { ...view, client }
}

describe('TrainingPage', () => {
  beforeEach(() => {
    vi.mocked(api.answer).mockReset()
    vi.mocked(api.startTraining).mockResolvedValue({
      id: 's',
      purpose: 'free',
      mode: 'choice',
      direction: 'en_ru',
      items: [
        { id: 'i1', prompt: 'cat', options: ['собака', 'кот', 'лиса', 'сова'] },
        { id: 'i2', prompt: 'dog', options: ['собака', 'кот', 'лиса', 'сова'] },
      ],
    })
  })

  it('does not clear a later resume after this page unmounts', async () => {
    let resolveFinish: (value: {
      id: string
      status: 'finished'
      finished_at: string
    }) => void = () => {}
    const finish = vi.spyOn(api, 'finishTraining').mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveFinish = resolve
        }),
    )
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    client.setQueryData(['training', 'latest'], null)
    const user = userEvent.setup()
    const view = render(
      <QueryClientProvider client={client}>
        <TrainingPage />
        <ConfirmDialogHost />
      </QueryClientProvider>,
    )
    try {
      await waitFor(() => expect(screen.getByRole('button', { name: 'Начать' })).toBeEnabled())
      await user.click(screen.getByRole('button', { name: 'Начать' }))
      await user.click(await screen.findByRole('button', { name: 'Завершить' }))
      view.unmount()
      const other = {
        id: 'other',
        status: 'active',
        mode: 'input',
        direction: 'en_ru',
        purpose: 'free',
        items: [],
      }
      client.setQueryData(['training', 'latest'], other)
      resolveFinish({ id: 's', status: 'finished', finished_at: '' })
      await act(async () => {})
      expect(client.getQueryData(['training', 'latest'])).toEqual(other)
    } finally {
      finish.mockRestore()
    }
  })

  it('показывает транскрипцию английского слова и озвучивает нажатый ответ', async () => {
    const speak = vi.spyOn(speech, 'speak').mockImplementation(() => {})
    const user = userEvent.setup()
    vi.mocked(api.answer).mockResolvedValue({
      outcome: 'answered',
      correct: true,
      correct_option: 1,
      chosen_option: 1,
      delta: 4,
      progress: 4,
    })
    vi.mocked(api.startTraining).mockResolvedValue({
      id: 's',
      purpose: 'free',
      mode: 'choice',
      direction: 'en_ru',
      items: [
        {
          id: 'i1',
          prompt: 'hype',
          transcription: '/haɪp/',
          options: ['чай', 'хайп, шумиха'],
        },
      ],
    })
    const view = renderPage()
    await user.click(screen.getByRole('button', { name: 'Начать' }))
    expect(await screen.findByText('hype')).toBeInTheDocument()
    expect(screen.getByText('/haɪp/')).toBeInTheDocument()
    view.unmount()

    vi.mocked(api.startTraining).mockResolvedValue({
      id: 's',
      purpose: 'free',
      mode: 'choice',
      direction: 'ru_en',
      items: [
        {
          id: 'i1',
          prompt: 'хайп, шумиха',
          transcription: null,
          options: ['tea', 'hype', 'old'],
        },
      ],
    })
    renderPage()
    await user.click(screen.getByRole('button', { name: 'Начать' }))
    expect(await screen.findByText('хайп, шумиха')).toBeInTheDocument()
    expect(screen.queryByText('/haɪp/')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Произнести вариант 2' }))
    expect(speak).toHaveBeenCalledWith('hype', 'en')
    speak.mockClear()
    await user.click(screen.getByRole('button', { name: /^2\s*hype$|^hype$/ }))
    expect(speak).toHaveBeenCalledWith('hype', 'en')
    speak.mockRestore()
  })

  it('не предлагает новые занятия с карточками', () => {
    renderPage()
    expect(screen.queryByLabelText('Карточки: EN → RU')).not.toBeInTheDocument()
    expect(screen.queryByLabelText('Карточки: RU → EN')).not.toBeInTheDocument()
    expect(screen.getByText('Теги:')).toBeInTheDocument()
  })

  it('uses keys 5 and 6 for six options and ignores repeated answers', async () => {
    const user = userEvent.setup()
    vi.mocked(api.startTraining).mockResolvedValue({
      id: 's',
      purpose: 'free',
      mode: 'choice',
      direction: 'en_ru',
      items: [
        { id: 'i1', prompt: 'cat', options: ['один', 'два', 'три', 'четыре', 'пять', 'шесть'] },
        { id: 'i2', prompt: 'dog', options: ['один', 'два', 'три', 'четыре', 'пять', 'шесть'] },
      ],
    })
    vi.mocked(api.answer).mockImplementation(async (_id, option) => ({
      outcome: 'answered',
      correct: true,
      correct_option: option,
      chosen_option: option,
      delta: 4,
      progress: 4,
    }))
    renderPage()
    await user.click(screen.getByRole('button', { name: 'Начать' }))
    expect(await screen.findByRole('button', { name: /шесть/ })).toBeInTheDocument()
    await user.keyboard('55')
    expect(api.answer).toHaveBeenCalledTimes(1)
    expect(api.answer).toHaveBeenCalledWith('i1', 4)
    await waitFor(() => expect(screen.getByRole('button', { name: /пять/ })).toBeDisabled())
    await user.keyboard('6')
    expect(api.answer).toHaveBeenCalledTimes(1)
    await user.click(screen.getByRole('button', { name: 'Далее' }))
    await act(async () => {
      fireEvent.keyDown(window, { key: '5', repeat: true })
    })
    expect(api.answer).toHaveBeenCalledTimes(1)
    await user.keyboard('6')
    expect(api.answer).toHaveBeenLastCalledWith('i2', 5)
    expect(api.answer).toHaveBeenCalledTimes(2)
  })

  it('ignores keys 5 and 6 for a saved four-option item', async () => {
    const user = userEvent.setup()
    renderPage()
    await user.click(screen.getByRole('button', { name: 'Начать' }))
    await screen.findByText('cat')
    await user.keyboard('56')
    expect(api.answer).not.toHaveBeenCalled()
  })

  it('restores focus to a choice when a retry becomes available', async () => {
    const user = userEvent.setup()
    let resolve!: (result: Awaited<ReturnType<typeof api.answer>>) => void
    vi.mocked(api.answer).mockReturnValueOnce(new Promise((done) => (resolve = done)))
    renderPage()
    await user.click(screen.getByRole('button', { name: 'Начать' }))
    const option = await screen.findByRole('button', { name: 'лиса' })
    option.focus()
    await user.keyboard('{Enter}')
    await waitFor(() => expect(option).toBeDisabled())
    // jsdom retains focus on disabled controls; model the browser's fallback.
    document.body.tabIndex = -1
    document.body.focus()
    document.body.removeAttribute('tabindex')
    expect(document.body).toHaveFocus()
    await act(async () =>
      resolve({
        outcome: 'answered',
        correct: false,
        correct_option: 1,
        chosen_option: 2,
        delta: -4,
        progress: 0,
      }),
    )
    expect(await screen.findByRole('status')).toHaveTextContent('Попробуйте ещё раз')
    expect(option.parentElement).toHaveClass(css.wrong)
    expect(option).toBeEnabled()
    expect(option).toHaveFocus()
  })

  it('ignores choice shortcuts while offline practice covers the online exercise', () => {
    const client = new QueryClient()
    const view = (paused: boolean) => (
      <QueryClientProvider client={client}>
        <div hidden={paused}>
          <Run session={relevantSession} requestedSize={1} onFinish={vi.fn()} paused={paused} />
        </div>
        <input aria-label="Ответ в офлайн-тренировке" />
      </QueryClientProvider>
    )
    const mounted = render(view(true))
    fireEvent.keyDown(window, { key: '1' })
    expect(api.answer).not.toHaveBeenCalled()
    mounted.rerender(view(false))
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'Ответ в офлайн-тренировке' }), {
      key: '1',
    })
    expect(api.answer).not.toHaveBeenCalled()
  })

  it('runs a session: answer, see feedback, finish with a score', async () => {
    vi.mocked(api.trainingSummary).mockResolvedValue(
      summaryFixture({ answered: 2 }, { correct: 1, incorrect: 1, accuracy_percent: 50 }),
    )
    const user = userEvent.setup()
    vi.mocked(api.answer)
      .mockResolvedValueOnce({
        outcome: 'answered',
        correct: true,
        correct_option: 1,
        chosen_option: 1,
        delta: 4,
        progress: 4,
      })
      .mockResolvedValueOnce({
        outcome: 'answered',
        correct: false,
        correct_option: 0,
        chosen_option: 2,
        delta: -4,
        progress: 0,
      })
      .mockResolvedValueOnce({
        outcome: 'answered',
        correct: true,
        correct_option: 0,
        chosen_option: 0,
        delta: 0,
        progress: 0,
      })
    renderPage()

    await user.click(screen.getByRole('button', { name: 'Начать' }))
    expect(await screen.findByText('cat')).toBeInTheDocument()
    expect(screen.getByText('1 / 2')).toBeInTheDocument()

    const correctOption = screen.getByRole('button', { name: /кот/ })
    await user.click(correctOption)
    expect(api.answer).toHaveBeenCalledWith('i1', 1)
    await waitFor(() => expect(correctOption).toBeDisabled())
    expect(correctOption.parentElement).toHaveClass(css.right)
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
    expect(screen.queryByRole('group', { name: 'Ответ' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: /собака/ })).toBeDisabled()

    await user.click(screen.getByRole('button', { name: 'Далее' }))
    expect(await screen.findByText('dog')).toBeInTheDocument()

    await user.keyboard('3')
    expect(api.answer).toHaveBeenLastCalledWith('i2', 2)
    const feedback = await screen.findByRole('status')
    expect(feedback).toHaveTextContent('Попробуйте ещё раз')
    expect(feedback).not.toHaveTextContent('прогресс')
    expect(screen.queryByRole('group', { name: 'Ответ' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: /лиса/ }).parentElement).toHaveClass(css.wrong)
    const next = screen.getByRole('button', { name: 'Далее' })
    expect(next).toBeEnabled()
    expect(next).toHaveClass(ui.button)
    expect(next).not.toHaveClass(ui.primary)
    const options = screen.getByRole('group', { name: 'Варианты ответа' })
    expect(feedback.compareDocumentPosition(options)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)

    expect(api.answer).toHaveBeenCalledTimes(2)
    await user.keyboard('1')
    await waitFor(() =>
      expect(screen.getByRole('button', { name: /собака/ }).parentElement).toHaveClass(css.right),
    )
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
    expect(screen.queryByRole('group', { name: 'Ответ' })).not.toBeInTheDocument()
    await user.keyboard('{Enter}')
    const results = await screen.findByRole('region', { name: 'Первые ответы' })
    expect(results).toHaveTextContent('Верно1')
    expect(results).toHaveTextContent('Неверно1')
  })

  it('не показывает кнопку правки без идентификатора слова', async () => {
    const user = userEvent.setup()
    renderPage()
    await user.click(screen.getByRole('button', { name: 'Начать' }))
    expect(await screen.findByText('cat')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Редактировать слово/ })).not.toBeInTheDocument()
  })

  it('открывает редактор текущего слова и не раскрывает ответ', async () => {
    const user = userEvent.setup()
    vi.mocked(api.getWord).mockResolvedValue(relevant)
    vi.mocked(api.startTraining).mockResolvedValue(relevantSession)
    renderPage()
    await user.click(screen.getByRole('button', { name: 'Начать' }))
    await user.click(await screen.findByRole('button', { name: 'Редактировать слово «relevant»' }))
    expect(await screen.findByRole('heading', { name: 'Редактировать слово' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Показать ответ' })).not.toBeInTheDocument()
    await user.keyboard('1')
    expect(api.answer).not.toHaveBeenCalled()
    expect(api.revealAnswer).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'Отмена' }))
    expect(screen.getByRole('button', { name: 'Показать ответ' })).toBeInTheDocument()
    expect(screen.getByText('relevant')).toBeInTheDocument()
    expect(screen.getByText('ˈrɛlɪvənt')).toBeInTheDocument()
  })

  it('обновляет транскрипцию в текущем задании', async () => {
    const user = userEvent.setup()
    vi.mocked(api.getWord).mockResolvedValue(relevant)
    vi.mocked(api.updateTrainingWord).mockResolvedValue({
      word: { ...relevant, transcription: 'rel' },
      item: { ...relevantSession.items[0], transcription: 'rel', state: 'open', result: null },
    })
    vi.mocked(api.startTraining).mockResolvedValue(relevantSession)
    renderPage()
    await user.click(screen.getByRole('button', { name: 'Начать' }))
    await user.click(await screen.findByRole('button', { name: 'Редактировать слово «relevant»' }))
    const transcription = await screen.findByLabelText('Транскрипция')
    await user.clear(transcription)
    await user.type(transcription, 'rel')
    await user.click(screen.getByRole('button', { name: 'Сохранить' }))
    expect(await screen.findByText('rel')).toBeInTheDocument()
    expect(screen.getByText('relevant')).toBeInTheDocument()
    expect(api.updateTrainingWord).toHaveBeenCalledWith(
      'i1',
      relevant,
      expect.objectContaining({ headword: 'relevant', transcription: 'rel' }),
      undefined,
    )
    expect(api.answer).not.toHaveBeenCalled()
    expect(api.revealAnswer).not.toHaveBeenCalled()
  })

  it('sends the original training edit revision even after refreshing the word and keeps the draft on conflict', async () => {
    const user = userEvent.setup()
    vi.mocked(api.getWord).mockResolvedValue(relevant)
    vi.mocked(api.updateTrainingWord)
      .mockClear()
      .mockRejectedValueOnce(new ApiError(412, 'word_changed'))
    vi.mocked(api.startTraining).mockResolvedValue(relevantSession)
    const { client } = renderPage()
    await user.click(screen.getByRole('button', { name: 'Начать' }))
    await user.click(await screen.findByRole('button', { name: 'Редактировать слово «relevant»' }))
    await user.type(await screen.findByLabelText('Заметка'), 'Моя правка')

    const current = { ...relevant, edit_revision: 2, note: 'Другая правка' }
    vi.mocked(api.getWord).mockResolvedValue(current)
    await act(async () => client.invalidateQueries({ queryKey: ['word', relevant.id] }))
    await user.click(screen.getByRole('button', { name: 'Сохранить' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Слово изменилось')
    expect(screen.getByLabelText('Заметка')).toHaveValue('Моя правка')
    expect(screen.getByRole('button', { name: 'Сохранить' })).toBeDisabled()
    expect(api.updateTrainingWord).toHaveBeenCalledExactlyOnceWith(
      'i1',
      relevant,
      expect.objectContaining({ note: 'Моя правка' }),
      undefined,
    )
    expect(api.answer).not.toHaveBeenCalled()

    await user.click(screen.getByRole('button', { name: 'Отмена' }))
    await user.click(screen.getByRole('button', { name: 'Редактировать слово «relevant»' }))
    expect(await screen.findByLabelText('Заметка')).toHaveValue('Другая правка')
  })

  it('обновляет вопрос и варианты и отправляет ответ для новой ревизии', async () => {
    const user = userEvent.setup()
    vi.mocked(api.getWord).mockResolvedValue(relevant)
    vi.mocked(api.updateTrainingWord).mockResolvedValue({
      word: {
        ...relevant,
        headword: 'relevantly',
        translations: ['актуальный'],
        transcription: 'new',
      },
      item: {
        ...relevantSession.items[0],
        prompt: 'relevantly',
        transcription: 'new',
        options: ['слово', 'актуальный'],
        snapshot_revision: 1,
        state: 'open',
        result: null,
      },
    })
    vi.mocked(api.answer).mockResolvedValue({
      outcome: 'answered',
      correct: true,
      chosen_option: 1,
      correct_option: 1,
      delta: 4,
      progress: 8,
    })
    vi.mocked(api.startTraining).mockResolvedValue(relevantSession)
    renderPage()
    await user.click(screen.getByRole('button', { name: 'Начать' }))
    await user.click(await screen.findByRole('button', { name: 'Редактировать слово «relevant»' }))
    const translations = await screen.findByRole('textbox', { name: /Переводы/ })
    await user.clear(translations)
    await user.type(translations, 'актуальный')
    await user.click(screen.getByRole('button', { name: 'Сохранить' }))
    expect(await screen.findByText('relevantly')).toBeInTheDocument()
    expect(screen.getByText('new')).toBeInTheDocument()
    expect(screen.queryByText('relevant')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'соответствующий' })).not.toBeInTheDocument()
    expect(api.revealAnswer).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'актуальный' }))
    expect(api.answer).toHaveBeenCalledExactlyOnceWith('i1', 1, 1)
  })

  it('сообщает, что слово уже удалено, и возвращает к заданию', async () => {
    const user = userEvent.setup()
    vi.mocked(api.getWord).mockRejectedValue(new ApiError(404, 'word_not_found'))
    vi.mocked(api.startTraining).mockResolvedValue(relevantSession)
    renderPage()
    await user.click(screen.getByRole('button', { name: 'Начать' }))
    await user.click(await screen.findByRole('button', { name: 'Редактировать слово «relevant»' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Слово уже удалено.')
    expect(api.revealAnswer).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'Вернуться к заданию' }))
    expect(screen.getByRole('button', { name: 'Показать ответ' })).toBeInTheDocument()
  })

  it('explains why a session cannot start', async () => {
    const { ApiError } = await import('../api')
    vi.mocked(api.startTraining).mockRejectedValue(new ApiError(409, 'not_enough_words'))
    renderPage()
    await userEvent.click(screen.getByRole('button', { name: 'Начать' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Нужно хотя бы 6 подходящих активных слов',
    )
  })
})

describe('parseTranslations', () => {
  it('keeps one translation per line without blanks or repeats', () => {
    expect(parseTranslations(' кот \n\nКот\nкошка\nёж\nеж')).toEqual(['кот', 'кошка', 'ёж'])
    expect(parseTranslations("кот\nкот.\nкот  дома\nкот дома\nDon’t\ndon't\n.\n...")).toEqual([
      'кот',
      'кот  дома',
      'Don’t',
      '...',
    ])
    expect(parseTranslations('Straße\nstrasse')).toEqual(['Straße'])
  })
})
