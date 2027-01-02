import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError, api } from '../api'
import { ConfirmDialogHost } from '../components/ConfirmDialog'
import ui from '../components/ui.module.css'
import { TrainingPage } from './TrainingPage'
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
      answerText: vi.fn(),
      answerVerbForms: vi.fn(),
      revealAnswer: vi.fn(),
      skipItem: vi.fn(),
      letterHint: vi.fn(),
      getWord: vi.fn(),
      updateTrainingWord: vi.fn(),
    },
  }
})

function renderPage(autoCheck = false, autoCheckSeconds?: number) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  client.setQueryData(['training', 'latest'], null)
  const tree = (paused = false) => (
    <QueryClientProvider client={client}>
      <TrainingPage autoCheck={autoCheck} autoCheckSeconds={autoCheckSeconds} paused={paused} />
      <ConfirmDialogHost />
    </QueryClientProvider>
  )
  const view = render(tree())
  return { ...view, pause: () => view.rerender(tree(true)) }
}

describe('письменная тренировка', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    vi.mocked(api.startTraining).mockResolvedValue({
      id: 's',
      purpose: 'free',
      mode: 'input',
      direction: 'en_ru',
      items: [
        { id: 'i1', prompt: 'cat', options: [] },
        { id: 'i2', prompt: 'dog', options: [] },
      ],
    })
  })

  it('отправляет ввод по Enter, показывает ответ сервера и итог', async () => {
    vi.mocked(api.trainingSummary).mockResolvedValue(
      summaryFixture({ answered: 2 }, { correct: 1, incorrect: 1, accuracy_percent: 50 }),
    )
    const user = userEvent.setup()
    vi.mocked(api.answerText)
      .mockResolvedValueOnce({
        outcome: 'answered',
        correct: true,
        submitted_text: 'кот 1',
        expected_answers: ['кот', 'кошка'],
        delta: 8,
        progress: 8,
      })
      .mockResolvedValueOnce({
        outcome: 'answered',
        correct: false,
        submitted_text: 'волк',
        expected_answers: ['собака'],
        delta: -4,
        progress: 0,
      })
      .mockResolvedValueOnce({
        outcome: 'answered',
        correct: true,
        submitted_text: 'собака',
        expected_answers: ['собака'],
        delta: 0,
        progress: 0,
      })
    renderPage()
    await user.click(screen.getByLabelText('Написание перевода: EN → RU'))
    await user.click(screen.getByRole('button', { name: 'Начать' }))
    const input = await screen.findByRole('textbox', { name: 'Введите перевод' })
    expect(api.startTraining).toHaveBeenCalledWith(
      'en_ru',
      10,
      'input',
      undefined,
      'free',
      true,
      '0123456789abcdef0123456789abcdef',
    )
    expect(screen.getByRole('button', { name: 'Проверить' })).toBeDisabled()
    await user.type(input, 'кот 1')
    expect(api.answer).not.toHaveBeenCalled()
    await user.keyboard('{Enter}')
    expect(api.answerText).toHaveBeenCalledWith('i1', 'кот 1')
    const feedback = await screen.findByRole('status')
    expect(feedback).toHaveTextContent('Ответ: кот, кошка')
    expect(feedback).not.toHaveTextContent('прогресс')
    expect(screen.getByRole('group', { name: 'Ответ' })).toHaveTextContent('Ответ: кот, кошка')
    expect(input).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Проверить' })).toBeDisabled()
    await user.click(screen.getByRole('button', { name: 'Далее' }))
    expect(await screen.findByText('dog')).toBeInTheDocument()
    await user.type(screen.getByRole('textbox', { name: 'Введите перевод' }), 'волк{Enter}')
    const retryFeedback = await screen.findByRole('status')
    expect(retryFeedback).toHaveTextContent('Неверно (-4)')
    expect(retryFeedback).not.toHaveTextContent('прогресс')
    expect(screen.getByRole('button', { name: 'Далее' })).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Далее' })).toHaveClass(ui.button)
    expect(screen.getByRole('button', { name: 'Далее' })).not.toHaveClass(ui.primary)
    expect(
      retryFeedback.compareDocumentPosition(screen.getByRole('button', { name: 'Проверить' })),
    ).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
    expect(screen.queryByRole('group', { name: 'Ответ' })).not.toBeInTheDocument()
    expect(screen.queryByText('собака')).not.toBeInTheDocument()
    const retry = screen.getByRole('textbox', { name: 'Введите перевод' })
    expect(retry).toBeEnabled()
    await user.clear(retry)
    await user.type(retry, 'собака{Enter}')
    expect(await screen.findByRole('status')).toHaveTextContent('Ответ: собака')
    expect(screen.getByRole('status')).not.toHaveTextContent('прогресс')
    await user.click(screen.getByRole('button', { name: 'Далее' }))
    const results = await screen.findByRole('region', { name: 'Первые ответы' })
    expect(results).toHaveTextContent('Точность50%')
    expect(results).toHaveTextContent('Верно1')
    expect(results).toHaveTextContent('Неверно1')
  })

  it('отправляет две формы и показывает допустимые ответы по отдельности', async () => {
    const user = userEvent.setup()
    vi.mocked(api.startTraining).mockResolvedValue({
      id: 's',
      purpose: 'free',
      mode: 'input',
      direction: 'ru_en',
      items: [{ id: 'i1', prompt: 'learn', options: [], asks_verb_forms: true }],
    })
    vi.mocked(api.answerVerbForms).mockResolvedValue({
      outcome: 'answered',
      correct: true,
      submitted_text: 'learnt\nlearned',
      expected_answers: ['learnt / learned', 'learnt / learned'],
      delta: 8,
      progress: 8,
    })
    renderPage()
    await user.click(screen.getByLabelText('Написание слова: RU → EN'))
    await user.click(screen.getByRole('button', { name: 'Начать' }))
    await user.type(await screen.findByRole('textbox', { name: 'Past Simple' }), 'learnt')
    expect(screen.getByRole('button', { name: 'Проверить' })).toBeDisabled()
    expect(screen.queryByRole('button', { name: 'Подсказка' })).not.toBeInTheDocument()
    await user.type(screen.getByRole('textbox', { name: 'Past Participle' }), 'learned{Enter}')
    expect(api.answerVerbForms).toHaveBeenCalledWith('i1', 'learnt', 'learned')
    expect(api.answerText).not.toHaveBeenCalled()
    expect(await screen.findByRole('group', { name: 'Ответ' })).toHaveTextContent(
      'Past Simple: learnt / learned · Past Participle: learnt / learned',
    )
  })

  it.each([true, false])(
    'updates the written exercise after editing verb forms (asks forms: %s)',
    async (asksVerbForms) => {
      const user = userEvent.setup()
      const word = {
        id: 'w',
        edit_revision: 1,
        headword: 'learn',
        translations: ['учиться'],
        verb_forms: { past_simple: ['learnt', 'learned'], past_participle: ['learnt', 'learned'] },
        transcription: null,
        example_en: null,
        example_ru: null,
        note: null,
        tags: [],
        progress: 10,
        is_excluded: false,
        is_learned: false,
        created_at: '',
        updated_at: '',
      }
      const prompt = asksVerbForms ? 'learn' : 'учиться'
      vi.mocked(api.startTraining).mockResolvedValue({
        id: 's',
        purpose: 'free',
        mode: 'input',
        direction: 'ru_en',
        items: [
          { id: 'i1', word_id: word.id, prompt, options: [], asks_verb_forms: asksVerbForms },
        ],
      })
      vi.mocked(api.getWord).mockResolvedValue(word)
      vi.mocked(api.updateTrainingWord).mockResolvedValue({
        word: {
          ...word,
          edit_revision: 2,
          verb_forms: { ...word.verb_forms, past_participle: ['learned'] },
        },
        item: {
          id: 'i1',
          word_id: word.id,
          prompt,
          options: [],
          asks_verb_forms: asksVerbForms,
          snapshot_revision: 1,
          state: 'open',
          result: null,
        },
      })
      renderPage()
      await user.click(screen.getByLabelText('Написание слова: RU → EN'))
      await user.click(screen.getByRole('button', { name: 'Начать' }))
      await user.click(
        await screen.findByRole('button', { name: `Редактировать слово «${prompt}»` }),
      )
      const participle = await screen.findByRole('textbox', { name: 'Past Participle' })
      fireEvent.change(participle, { target: { value: 'learned' } })
      await user.click(screen.getByRole('button', { name: 'Сохранить' }))
      expect(await screen.findByText(prompt)).toBeInTheDocument()
      expect(screen.queryByRole('heading', { name: 'Редактировать слово' })).not.toBeInTheDocument()
      expect(api.updateTrainingWord).toHaveBeenCalledWith(
        'i1',
        word,
        expect.objectContaining({
          verb_forms: {
            past_simple: ['learnt', 'learned'],
            past_participle: ['learned'],
          },
        }),
        undefined,
      )
      expect(api.answerVerbForms).not.toHaveBeenCalled()
      expect(api.answerText).not.toHaveBeenCalled()
    },
  )

  it.each([
    { serverAnswer: 'пёс', delta: -4, draft: 'черновик', shown: 'черновик' },
    { serverAnswer: 'лось', delta: 0, draft: 'черновик', shown: 'черновик' },
    { serverAnswer: 'лось', delta: 0, draft: null, shown: 'лось' },
  ])(
    'сохраняет черновик и показывает актуальную попытку после правки заметки (%j)',
    async ({ serverAnswer, delta, draft, shown }) => {
      const user = userEvent.setup()
      const word = {
        id: 'w',
        edit_revision: 1,
        headword: 'cat',
        translations: ['кот'],
        transcription: null,
        example_en: null,
        example_ru: null,
        note: null,
        tags: [],
        progress: 10,
        is_excluded: false,
        is_learned: false,
        created_at: '',
        updated_at: '',
      }
      const item = { id: 'i1', word_id: word.id, prompt: 'cat', options: [] }
      vi.mocked(api.startTraining).mockResolvedValue({
        id: 's',
        purpose: 'free',
        mode: 'input',
        direction: 'en_ru',
        items: [item],
      })
      vi.mocked(api.getWord).mockResolvedValue(word)
      vi.mocked(api.answerText).mockResolvedValue({
        outcome: 'answered',
        correct: false,
        submitted_text: 'пёс',
        expected_answers: ['кот'],
        delta: -4,
        progress: 6,
      })
      vi.mocked(api.updateTrainingWord).mockResolvedValue({
        word: { ...word, note: 'Домашнее животное', edit_revision: 2, progress: 6 },
        item: {
          ...item,
          state: 'retryable',
          result: {
            outcome: 'retryable',
            correct: false,
            submitted_text: serverAnswer,
            delta,
            progress: 6,
          },
        },
      })
      renderPage()
      await user.click(screen.getByLabelText('Написание перевода: EN → RU'))
      await user.click(screen.getByRole('button', { name: 'Начать' }))
      const field = () => screen.getByRole('textbox', { name: 'Введите перевод' })
      await user.type(await screen.findByRole('textbox', { name: 'Введите перевод' }), 'пёс{Enter}')
      expect(await screen.findByRole('status')).toHaveTextContent('Неверно (-4)')
      if (draft) {
        await user.clear(field())
        await user.type(field(), draft)
      }
      await user.click(screen.getByRole('button', { name: 'Редактировать слово «cat»' }))
      await user.type(await screen.findByRole('textbox', { name: 'Заметка' }), 'Домашнее животное')
      await user.click(screen.getByRole('button', { name: 'Сохранить' }))
      expect(await screen.findByRole('textbox', { name: 'Введите перевод' })).toHaveValue(shown)
      expect(screen.getByRole('status')).toHaveTextContent(`Неверно (${delta})`)
      expect(api.answerText).toHaveBeenCalledExactlyOnceWith('i1', 'пёс')
    },
  )

  it('объясняет недоступность задания на формы без утверждения об исключении слова', async () => {
    const user = userEvent.setup()
    vi.mocked(api.startTraining).mockResolvedValue({
      id: 's',
      purpose: 'free',
      mode: 'input',
      direction: 'ru_en',
      items: [{ id: 'i1', prompt: 'learn', options: [], asks_verb_forms: true }],
    })
    vi.mocked(api.answerVerbForms).mockResolvedValue({
      outcome: 'unavailable',
      reason: 'training_state_changed',
      delta: 0,
      progress: 0,
    })
    renderPage()
    await user.click(screen.getByLabelText('Написание слова: RU → EN'))
    await user.click(screen.getByRole('button', { name: 'Начать' }))
    await user.type(await screen.findByRole('textbox', { name: 'Past Simple' }), 'learnt')
    await user.type(screen.getByRole('textbox', { name: 'Past Participle' }), 'learned{Enter}')
    expect(await screen.findByRole('status')).toHaveTextContent(
      'Задание недоступно: изменились данные слова или его статус в обучении',
    )
    expect(screen.getByRole('button', { name: 'Далее' })).toBeEnabled()
    expect(screen.queryByRole('group', { name: 'Ответ' })).not.toBeInTheDocument()
  })

  it('подсказка открывает одну букву и сама отправляет полное слово без баллов', async () => {
    const user = userEvent.setup()
    vi.mocked(api.letterHint)
      .mockResolvedValueOnce({ text: 'к', complete: false })
      .mockResolvedValueOnce({ text: 'кот', complete: true })
    vi.mocked(api.answerText).mockResolvedValueOnce({
      outcome: 'answered',
      correct: true,
      submitted_text: 'кот',
      expected_answers: ['кот'],
      delta: 0,
      progress: 0,
    })
    renderPage()
    await user.click(screen.getByLabelText('Написание перевода: EN → RU'))
    await user.click(screen.getByRole('button', { name: 'Начать' }))
    const input = await screen.findByRole('textbox', { name: 'Введите перевод' })
    await user.click(screen.getByRole('button', { name: 'Подсказка' }))
    expect(api.letterHint).toHaveBeenCalledWith('i1', '')
    expect(input).toHaveValue('к')
    await user.click(screen.getByRole('button', { name: 'Подсказка' }))
    expect(api.letterHint).toHaveBeenLastCalledWith('i1', 'к')
    expect(api.answerText).toHaveBeenCalledWith('i1', 'кот')
    expect(await screen.findByRole('status')).toHaveTextContent('Ответ: кот')
  })

  it('автоматически проверяет введённый ответ после паузы', async () => {
    const user = userEvent.setup()
    vi.mocked(api.answerText).mockResolvedValueOnce({
      outcome: 'answered',
      correct: true,
      submitted_text: 'кот',
      expected_answers: ['кот'],
      delta: 8,
      progress: 8,
    })
    renderPage(true)
    await user.click(screen.getByLabelText('Написание перевода: EN → RU'))
    await user.click(screen.getByRole('button', { name: 'Начать' }))
    const input = await screen.findByRole('textbox', { name: 'Введите перевод' })
    await user.type(input, 'кот')
    expect(api.answerText).not.toHaveBeenCalled()
    await waitFor(() => expect(api.answerText).toHaveBeenCalledWith('i1', 'кот'), { timeout: 4000 })
    expect(await screen.findByRole('status')).toHaveTextContent('Ответ: кот')
    expect(screen.getByRole('status')).not.toHaveTextContent('прогресс')
  })

  it('проверяет каждую новую попытку с заданной паузой, не повторяя неизменённый ответ', async () => {
    const user = userEvent.setup()
    const answer = (submitted_text: string, correct: boolean, delta: number) => ({
      outcome: 'answered' as const,
      correct,
      submitted_text,
      expected_answers: ['кот'],
      delta,
      progress: 0,
    })
    vi.mocked(api.answerText)
      .mockResolvedValueOnce(answer('кит', false, -4))
      .mockResolvedValueOnce(answer('котик', false, 0))
      .mockResolvedValueOnce(answer('кот', true, 0))

    renderPage(true, 5)
    await user.click(screen.getByLabelText('Написание перевода: EN → RU'))
    await user.click(screen.getByRole('button', { name: 'Начать' }))
    const input = await screen.findByRole('textbox', { name: 'Введите перевод' })
    vi.useFakeTimers()
    const elapse = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms))
    try {
      fireEvent.change(input, { target: { value: 'к' } })
      await elapse(4000)
      expect(api.answerText).not.toHaveBeenCalled()
      fireEvent.change(input, { target: { value: 'кит' } })
      await elapse(4999)
      expect(api.answerText).not.toHaveBeenCalled()
      await elapse(1)
      expect(api.answerText).toHaveBeenNthCalledWith(1, 'i1', 'кит')
      await elapse(6000)
      expect(screen.getByRole('status')).toHaveTextContent('Неверно (-4)')
      expect(api.answerText).toHaveBeenCalledTimes(1)

      fireEvent.change(input, { target: { value: 'кита' } })
      await elapse(1000)
      fireEvent.change(input, { target: { value: 'кит' } })
      await elapse(5010)
      expect(api.answerText).toHaveBeenCalledTimes(1)
      expect(screen.getByRole('status')).toHaveTextContent('Неверно (-4)')

      fireEvent.change(input, { target: { value: 'котик' } })
      await elapse(5010)
      expect(api.answerText).toHaveBeenNthCalledWith(2, 'i1', 'котик')
      expect(screen.getByRole('status')).toHaveTextContent('Неверно (0)')
      fireEvent.change(input, { target: { value: 'кот' } })
      await elapse(5010)
      expect(api.answerText).toHaveBeenNthCalledWith(3, 'i1', 'кот')
      expect(screen.getByRole('status')).toHaveTextContent('Ответ: кот')
      expect(input).toBeDisabled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('не проверяет автоматически текст подсказки, пока не начнут печатать', async () => {
    const user = userEvent.setup()
    vi.mocked(api.letterHint).mockResolvedValueOnce({ text: 'к', complete: false })
    vi.mocked(api.answerText).mockResolvedValueOnce({
      outcome: 'answered',
      correct: true,
      submitted_text: 'кот',
      expected_answers: ['кот'],
      delta: 4,
      progress: 4,
    })
    renderPage(true)
    await user.click(screen.getByLabelText('Написание перевода: EN → RU'))
    await user.click(screen.getByRole('button', { name: 'Начать' }))
    const input = await screen.findByRole('textbox', { name: 'Введите перевод' })
    await user.click(screen.getByRole('button', { name: 'Подсказка' }))
    expect(input).toHaveValue('к')
    await act(async () => {
      await new Promise((done) => setTimeout(done, 2300))
    })
    expect(api.answerText).not.toHaveBeenCalled()
    await user.type(input, 'от')
    await waitFor(() => expect(api.answerText).toHaveBeenCalledWith('i1', 'кот'), { timeout: 4000 })
  })

  it('показывает раскрытые ответы отдельным текстом и не подставляет их в поле', async () => {
    const user = userEvent.setup()
    vi.mocked(api.revealAnswer).mockResolvedValue({
      outcome: 'revealed',
      expected_answers: ['moved her stuff out today', 'carried her things out'],
    })
    vi.mocked(api.startTraining).mockResolvedValue({
      id: 's',
      purpose: 'free',
      mode: 'input',
      direction: 'ru_en',
      items: [
        { id: 'i', prompt: 'перенесла вещи', options: [] },
        { id: 'i2', prompt: 'кот', options: [] },
      ],
    })
    renderPage()
    await user.click(screen.getByLabelText('Написание слова: RU → EN'))
    await user.click(screen.getByRole('button', { name: 'Начать' }))
    const input = await screen.findByRole('textbox', { name: 'Введите слово' })
    await user.type(input, 'my draft')
    await user.click(screen.getByRole('button', { name: 'Показать ответ' }))
    expect(await screen.findByRole('group', { name: 'Ответ' })).toHaveTextContent(
      'Ответ: moved her stuff out today, carried her things out',
    )
    expect(input).toHaveValue('my draft')
    expect(input).toBeDisabled()
    vi.mocked(api.skipItem).mockResolvedValue({ outcome: 'skipped', delta: 0, progress: 0 })
    await user.click(screen.getByRole('button', { name: 'Далее' }))
    expect(api.skipItem).toHaveBeenCalledExactlyOnceWith('i')
    expect(await screen.findByText('кот')).toBeInTheDocument()
  })

  it('сохраняет текст после сетевой ошибки и позволяет повторить', async () => {
    const user = userEvent.setup()
    vi.mocked(api.answerText)
      .mockRejectedValueOnce(new TypeError('offline'))
      .mockResolvedValueOnce({
        outcome: 'answered',
        correct: true,
        submitted_text: 'cat',
        expected_answers: ['cat'],
        delta: 8,
        progress: 8,
      })
    vi.mocked(api.startTraining).mockResolvedValue({
      id: 's',
      purpose: 'free',
      mode: 'input',
      direction: 'ru_en',
      items: [{ id: 'i', prompt: 'кот', options: [] }],
    })
    renderPage()
    await user.click(screen.getByLabelText('Написание слова: RU → EN'))
    await user.click(screen.getByRole('button', { name: 'Начать' }))
    const input = await screen.findByRole('textbox', { name: 'Введите слово' })
    expect(api.startTraining).toHaveBeenCalledWith(
      'ru_en',
      10,
      'input',
      undefined,
      'free',
      true,
      '0123456789abcdef0123456789abcdef',
    )
    await user.type(input, 'cat{Enter}')
    expect(await screen.findByRole('alert')).toHaveTextContent('Нет связи с сервером')
    expect(input).toHaveValue('cat')
    expect(input).toBeEnabled()
    await user.click(screen.getByRole('button', { name: 'Проверить' }))
    expect(await screen.findByRole('status')).toHaveTextContent('Ответ: cat')
    expect(api.answerText).toHaveBeenCalledTimes(2)
  })

  it.each(['wrong', 'request failure', 'moved focus'] as const)(
    'restores answer focus after %s only when focus was lost',
    async (scenario) => {
      const user = userEvent.setup()
      let resolve!: (result: Awaited<ReturnType<typeof api.answerText>>) => void
      let reject!: (error: Error) => void
      vi.mocked(api.answerText).mockReturnValueOnce(
        new Promise((done, fail) => {
          resolve = done
          reject = fail
        }),
      )
      renderPage()
      render(<button type="button">Другая часть страницы</button>)
      await user.click(screen.getByLabelText('Написание перевода: EN → RU'))
      await user.click(screen.getByRole('button', { name: 'Начать' }))
      const input = await screen.findByRole('textbox', { name: 'Введите перевод' })
      await user.type(input, 'кит{Enter}')
      await waitFor(() => expect(input).toBeDisabled())
      // Disabling a focused control blurs it in a browser but not in jsdom.
      document.body.tabIndex = -1
      document.body.focus()
      document.body.removeAttribute('tabindex')
      expect(document.body).toHaveFocus()
      const elsewhere = screen.getByRole('button', { name: 'Другая часть страницы' })
      if (scenario === 'moved focus') await user.click(elsewhere)
      if (scenario === 'request failure') {
        await act(async () => reject(new TypeError('offline')))
        expect(await screen.findByRole('alert')).toHaveTextContent('Нет связи')
      } else {
        await act(async () =>
          resolve({
            outcome: 'answered',
            correct: false,
            submitted_text: 'кит',
            expected_answers: ['кот'],
            delta: -4,
            progress: 0,
          }),
        )
        expect(await screen.findByRole('status')).toHaveTextContent('Неверно')
      }
      expect(input).toBeEnabled()
      expect(input).toHaveValue('кит')
      expect(scenario === 'moved focus' ? elsewhere : input).toHaveFocus()
    },
  )

  it('объясняет, что для ввода достаточно одного слова', async () => {
    vi.mocked(api.startTraining).mockRejectedValue(new ApiError(409, 'not_enough_words'))
    renderPage()
    const user = userEvent.setup()
    await user.click(screen.getByLabelText('Написание слова: RU → EN'))
    await user.click(screen.getByRole('button', { name: 'Начать' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Добавьте хотя бы одно слово')
  })

  it('не повторяет автопроверку после сетевой ошибки', async () => {
    const user = userEvent.setup()
    vi.mocked(api.answerText).mockRejectedValue(new TypeError('offline'))
    renderPage(true)
    await user.click(screen.getByLabelText('Написание перевода: EN → RU'))
    await user.click(screen.getByRole('button', { name: 'Начать' }))
    const input = await screen.findByRole('textbox', { name: 'Введите перевод' })
    await user.type(input, 'кот')
    await waitFor(() => expect(api.answerText).toHaveBeenCalledTimes(1), { timeout: 4000 })
    expect(await screen.findByRole('alert')).toHaveTextContent('Нет связи')
    await act(async () => {
      await new Promise((done) => setTimeout(done, 2300))
    })
    expect(api.answerText).toHaveBeenCalledTimes(1)
  })

  it('does not auto-retry a manually submitted answer after a network failure', async () => {
    const user = userEvent.setup()
    vi.mocked(api.answerText).mockRejectedValue(new TypeError('offline'))
    renderPage(true)
    await user.click(screen.getByLabelText('Написание перевода: EN → RU'))
    await user.click(screen.getByRole('button', { name: 'Начать' }))
    const input = await screen.findByRole('textbox', { name: 'Введите перевод' })
    await user.type(input, 'кот{Enter}')
    expect(await screen.findByRole('alert')).toHaveTextContent('Нет связи')
    await act(async () => {
      await new Promise((done) => setTimeout(done, 2300))
    })
    expect(api.answerText).toHaveBeenCalledTimes(1)
  })

  it('does not submit a completed hint after the exercise is left', async () => {
    const user = userEvent.setup()
    let resolve!: (hint: { text: string; complete: boolean }) => void
    vi.mocked(api.letterHint).mockReturnValue(new Promise((done) => (resolve = done)))
    const view = renderPage()
    await user.click(screen.getByLabelText('Написание перевода: EN → RU'))
    await user.click(screen.getByRole('button', { name: 'Начать' }))
    await user.click(await screen.findByRole('button', { name: 'Подсказка' }))
    expect(screen.getByRole('button', { name: 'Завершить' })).toBeDisabled()
    view.unmount()
    await act(async () => resolve({ text: 'кот', complete: true }))
    expect(api.answerText).not.toHaveBeenCalled()
  })

  it('does not submit a completed hint while offline practice covers the exercise', async () => {
    const user = userEvent.setup()
    let resolve!: (hint: { text: string; complete: boolean }) => void
    vi.mocked(api.letterHint).mockReturnValue(new Promise((done) => (resolve = done)))
    const view = renderPage()
    await user.click(screen.getByLabelText('Написание перевода: EN → RU'))
    await user.click(screen.getByRole('button', { name: 'Начать' }))
    await user.click(await screen.findByRole('button', { name: 'Подсказка' }))
    view.pause()
    await act(async () => resolve({ text: 'кот', complete: true }))
    expect(api.answerText).not.toHaveBeenCalled()
  })

  it('не отправляет ответ, пока открыт редактор слова', async () => {
    const user = userEvent.setup()
    vi.mocked(api.startTraining).mockResolvedValue({
      id: 's',
      purpose: 'free',
      mode: 'input',
      direction: 'en_ru',
      items: [
        { id: 'i1', word_id: 'w1', prompt: 'cat', options: [] },
        { id: 'i2', prompt: 'dog', options: [] },
      ],
    })
    vi.mocked(api.getWord).mockReturnValue(new Promise(() => {}))
    vi.mocked(api.answerText).mockResolvedValue({
      outcome: 'answered',
      correct: true,
      submitted_text: 'кот',
      expected_answers: ['кот'],
      delta: 8,
      progress: 8,
    })
    renderPage(true)
    await user.click(screen.getByLabelText('Написание перевода: EN → RU'))
    await user.click(screen.getByRole('button', { name: 'Начать' }))
    const input = await screen.findByRole('textbox', { name: 'Введите перевод' })
    await user.type(input, 'кот')
    await user.click(screen.getByRole('button', { name: 'Редактировать слово «cat»' }))
    await act(async () => {
      await new Promise((done) => setTimeout(done, 2300))
    })
    expect(api.answerText).not.toHaveBeenCalled()
  })

  it('ждёт окончания IME-композиции', async () => {
    const user = userEvent.setup()
    vi.mocked(api.answerText).mockResolvedValue({
      outcome: 'answered',
      correct: true,
      submitted_text: 'ко',
      expected_answers: ['кот'],
      delta: 4,
      progress: 4,
    })
    renderPage(true)
    await user.click(screen.getByLabelText('Написание перевода: EN → RU'))
    await user.click(screen.getByRole('button', { name: 'Начать' }))
    const input = await screen.findByRole('textbox', { name: 'Введите перевод' })
    fireEvent.compositionStart(input)
    fireEvent.change(input, { target: { value: 'ко' } })
    await act(async () => {
      await new Promise((done) => setTimeout(done, 2300))
    })
    expect(api.answerText).not.toHaveBeenCalled()
    fireEvent.compositionEnd(input)
    await waitFor(() => expect(api.answerText).toHaveBeenCalledWith('i1', 'ко'), { timeout: 4000 })
  })

  it('не отправляет точку автоматически', async () => {
    const user = userEvent.setup()
    vi.mocked(api.answerText).mockResolvedValue({
      outcome: 'answered',
      correct: false,
      submitted_text: '.',
      expected_answers: ['кот'],
      delta: -4,
      progress: 0,
    })
    renderPage(true)
    await user.click(screen.getByLabelText('Написание перевода: EN → RU'))
    await user.click(screen.getByRole('button', { name: 'Начать' }))
    const input = await screen.findByRole('textbox', { name: 'Введите перевод' })
    await user.type(input, '.')
    await act(async () => {
      await new Promise((done) => setTimeout(done, 2300))
    })
    expect(api.answerText).not.toHaveBeenCalled()
  })
})
