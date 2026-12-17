import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { api, type TrainingSession } from '../api'
import ui from '../components/ui.module.css'
import { TrainingPage } from './TrainingPage'
import css from './pages.module.css'
import { summaryFixture } from './trainingSummaryFixture'
import { speak } from '../speech'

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
      skipItem: vi.fn(),
      getWord: vi.fn(),
      updateWord: vi.fn(),
    },
  }
})

vi.mock('../speech', async (original) => {
  const actual = await original<typeof import('../speech')>()
  return { ...actual, speak: vi.fn() }
})

const twoItems: TrainingSession = {
  id: 's',
  purpose: 'free',
  mode: 'matching',
  direction: 'en_ru',
  items: [
    { id: 'cat', prompt: 'cat', options: ['кот', 'собака'] },
    { id: 'dog', prompt: 'dog', options: ['кот', 'собака'] },
  ],
}

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  client.setQueryData(['training', 'latest'], null)
  return render(
    <QueryClientProvider client={client}>
      <TrainingPage />
    </QueryClientProvider>,
  )
}

async function start(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByLabelText('Сопоставление пар: EN → RU'))
  await user.click(screen.getByRole('button', { name: 'Начать' }))
  return within(await screen.findByRole('group', { name: 'Русские переводы' }))
}

describe('сопоставление пар', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    vi.mocked(api.startTraining).mockResolvedValue(twoItems)
  })

  it('показывает восемь пар и затем оставшиеся две', async () => {
    const user = userEvent.setup()
    const items = Array.from({ length: 10 }, (_, index) => ({
      id: `i${index}`,
      prompt: `word${index}`,
      options: Array.from(
        { length: index < 8 ? 8 : 2 },
        (_, option) => `перевод${index < 8 ? option : option + 8}`,
      ),
    }))
    vi.mocked(api.startTraining).mockResolvedValue({ ...twoItems, items })
    vi.mocked(api.skipItem).mockResolvedValue({ outcome: 'skipped', delta: 0, progress: 0 })
    renderPage()
    await start(user)
    expect(
      within(screen.getByRole('group', { name: 'Английские слова' })).getAllByRole('button'),
    ).toHaveLength(8)
    expect(
      within(screen.getByRole('group', { name: 'Русские переводы' })).getAllByRole('button'),
    ).toHaveLength(8)
    for (let index = 0; index < 8; index++) {
      await user.click(screen.getByRole('button', { name: `word${index}` }))
      await user.click(screen.getByRole('button', { name: 'Пропустить' }))
    }
    await user.click(await screen.findByRole('button', { name: 'Следующая группа' }))
    expect(screen.getByText('Группа 2 / 2')).toBeInTheDocument()
    expect(
      within(screen.getByRole('group', { name: 'Английские слова' })).getAllByRole('button'),
    ).toHaveLength(2)
    expect(
      within(screen.getByRole('group', { name: 'Русские переводы' })).getAllByRole('button'),
    ).toHaveLength(2)
    expect(screen.getByRole('button', { name: 'word8' })).toBeInTheDocument()
  })

  it('сопоставляет две колонки и разрешает исправление без второго штрафа', async () => {
    vi.mocked(api.trainingSummary).mockResolvedValue(
      summaryFixture({ answered: 2 }, { correct: 1, incorrect: 1, accuracy_percent: 50 }),
    )
    const user = userEvent.setup()
    vi.mocked(api.answer)
      .mockResolvedValueOnce({
        outcome: 'answered',
        correct: false,
        correct_option: 0,
        chosen_option: 1,
        delta: -4,
        progress: 46,
      })
      .mockResolvedValueOnce({
        outcome: 'answered',
        correct: true,
        correct_option: 0,
        chosen_option: 0,
        delta: 0,
        progress: 46,
      })
      .mockResolvedValueOnce({
        outcome: 'answered',
        correct: true,
        correct_option: 1,
        chosen_option: 1,
        delta: 4,
        progress: 4,
      })
    renderPage()
    const translations = await start(user)
    const translationGroup = screen.getByRole('group', { name: 'Русские переводы' })
    expect(api.startTraining).toHaveBeenCalledWith(
      'en_ru',
      10,
      'matching',
      undefined,
      'free',
      true,
      '0123456789abcdef0123456789abcdef',
    )
    expect(screen.getByRole('button', { name: 'Завершить' })).toHaveClass(ui.button)
    expect(screen.getByRole('group', { name: 'Английские слова' }).parentElement).toHaveStyle({
      gridTemplateRows: 'repeat(2, auto)',
    })

    await user.click(translations.getByRole('button', { name: 'кот' }))
    expect(await screen.findByRole('status')).toHaveTextContent('Сначала выберите английское слово')
    expect(api.answer).not.toHaveBeenCalled()

    await user.click(screen.getByRole('button', { name: 'cat' }))
    expect(translationGroup).toHaveAccessibleDescription(/^Выбрано:\s*cat$/)
    await user.click(translations.getByRole('button', { name: 'собака' }))
    expect(api.answer).toHaveBeenCalledWith('cat', 1)
    expect(await screen.findByRole('status')).toHaveTextContent('Неверно (-4) · прогресс 46%')
    expect(screen.getByRole('status')).toHaveTextContent('Повторного штрафа не будет')
    expect(screen.queryByText('Ответ: кот')).not.toBeInTheDocument()
    expect(screen.queryByRole('group', { name: 'Ответ' })).not.toBeInTheDocument()
    expect(speak).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'cat' })).toHaveClass(css.wrong)
    expect(screen.getByRole('button', { name: 'cat' })).not.toHaveClass(css.selected)
    expect(translationGroup).toHaveAccessibleDescription(/^Выбрано:\s*cat$/)
    expect(translationGroup.parentElement?.previousElementSibling).toHaveTextContent('Выбрано: cat')

    await user.click(translations.getByRole('button', { name: 'кот' }))
    expect(await screen.findByRole('status')).toHaveTextContent('Верно (0) · прогресс 46%')
    expect(screen.getByRole('button', { name: 'cat' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'cat' })).toHaveClass(css.right)
    expect(screen.getByRole('button', { name: 'cat' })).not.toHaveClass(css.selected)
    expect(translations.getByRole('button', { name: 'кот' })).toBeDisabled()
    const acceptedAnswer = screen.getByRole('group', { name: 'Ответ' })
    expect(acceptedAnswer).toHaveClass(css.revealedAnswer)
    await user.click(within(acceptedAnswer).getByRole('button', { name: 'Произнести RU «кот»' }))
    expect(speak).toHaveBeenCalledExactlyOnceWith('кот', 'ru')
    expect(api.answer).toHaveBeenCalledTimes(2)

    await user.click(screen.getByRole('button', { name: 'dog' }))
    expect(translationGroup).toHaveAccessibleDescription(/^Выбрано:\s*dog$/)
    await user.click(translations.getByRole('button', { name: 'собака' }))
    await user.click(await screen.findByRole('button', { name: 'Завершить занятие' }))
    const results = await screen.findByRole('region', { name: 'Первые ответы' })
    expect(results).toHaveTextContent('Точность50%')
    expect(results).toHaveTextContent('Верно1')
    expect(results).toHaveTextContent('Неверно1')
    expect(api.trainingSummary).toHaveBeenCalledWith('s')
    expect(api.answer).toHaveBeenCalledTimes(3)
  })

  it('снимает красный перевод при другом слове и оставляет верную пару зелёной', async () => {
    const user = userEvent.setup()
    vi.mocked(api.startTraining).mockResolvedValue({
      ...twoItems,
      items: [
        { id: 'agent', prompt: 'agent', options: ['проклятие', 'исполнитель', 'привет'] },
        { id: 'intern', prompt: 'intern', options: ['проклятие', 'исполнитель', 'привет'] },
        { id: 'hello', prompt: 'hello', options: ['проклятие', 'исполнитель', 'привет'] },
      ],
    })
    vi.mocked(api.answer)
      .mockResolvedValueOnce({
        outcome: 'answered',
        correct: false,
        correct_option: 0,
        chosen_option: 1,
        delta: -4,
        progress: 0,
      })
      .mockResolvedValueOnce({
        outcome: 'answered',
        correct: true,
        correct_option: 1,
        chosen_option: 1,
        delta: 2,
        progress: 2,
      })
      .mockResolvedValueOnce({
        outcome: 'answered',
        correct: false,
        correct_option: 2,
        chosen_option: 0,
        delta: -4,
        progress: 0,
      })
    renderPage()
    const translations = await start(user)

    await user.click(screen.getByRole('button', { name: 'intern' }))
    await user.click(translations.getByRole('button', { name: 'исполнитель' }))
    expect(screen.getByRole('button', { name: 'intern' })).toHaveClass(css.wrong)
    expect(translations.getByRole('button', { name: 'исполнитель' })).toHaveClass(css.wrong)

    await user.click(screen.getByRole('button', { name: 'agent' }))
    expect(translations.getByRole('button', { name: 'исполнитель' })).not.toHaveClass(css.wrong)
    await user.click(translations.getByRole('button', { name: 'исполнитель' }))
    expect(screen.getByRole('button', { name: 'agent' })).toHaveClass(css.right)
    expect(translations.getByRole('button', { name: 'исполнитель' })).toHaveClass(css.right)
    expect(translations.getByRole('button', { name: 'исполнитель' })).not.toHaveClass(css.wrong)

    await user.click(screen.getByRole('button', { name: 'intern' }))
    expect(translations.getByRole('button', { name: 'исполнитель' })).toHaveClass(css.right)
    expect(translations.getByRole('button', { name: 'исполнитель' })).not.toHaveClass(css.wrong)
    expect(screen.getByRole('button', { name: 'intern' })).toHaveClass(css.wrong)

    await user.click(screen.getByRole('button', { name: 'hello' }))
    await user.click(translations.getByRole('button', { name: 'проклятие' }))
    expect(translations.getByRole('button', { name: 'проклятие' })).toHaveClass(css.wrong)
    await user.click(screen.getByRole('button', { name: 'intern' }))
    expect(translations.getByRole('button', { name: 'проклятие' })).not.toHaveClass(css.wrong)
    expect(translations.getByRole('button', { name: 'исполнитель' })).toHaveClass(css.right)
    expect(screen.getByRole('button', { name: 'agent' })).toHaveClass(css.right)
    expect(screen.getByRole('button', { name: 'intern' })).toHaveClass(css.wrong)
  })

  it('переходит между группами и учитывает reveal/skip без дополнительного ответа', async () => {
    vi.mocked(api.trainingSummary).mockResolvedValue(
      summaryFixture(
        { answered: 3, assisted: 1, skipped: 1 },
        { correct: 3, assisted: 1, not_attempted: 1, accuracy_percent: 100 },
      ),
    )
    const user = userEvent.setup()
    const items = [
      { id: 'cat', prompt: 'cat', options: ['кот', 'собака', 'лиса', 'сова'] },
      { id: 'dog', prompt: 'dog', options: ['кот', 'собака', 'лиса', 'сова'] },
      { id: 'fox', prompt: 'fox', options: ['кот', 'собака', 'лиса', 'сова'] },
      { id: 'owl', prompt: 'owl', options: ['кот', 'собака', 'лиса', 'сова'] },
      { id: 'wolf', prompt: 'wolf', options: ['волк'] },
    ]
    vi.mocked(api.startTraining).mockResolvedValue({ ...twoItems, items })
    vi.mocked(api.revealAnswer).mockResolvedValue({
      outcome: 'assisted',
      expected_answers: ['кот'],
      correct_option: 0,
      delta: 0,
      progress: 50,
    })
    vi.mocked(api.skipItem).mockResolvedValue({ outcome: 'skipped', delta: 0, progress: 50 })
    vi.mocked(api.answer).mockImplementation(async (id, option) => ({
      outcome: 'answered',
      correct: true,
      correct_option: option,
      chosen_option: option,
      delta: 4,
      progress: id === 'cat' ? 54 : 4,
    }))
    renderPage()
    await start(user)

    await user.click(screen.getByRole('button', { name: 'cat' }))
    await user.click(screen.getByRole('button', { name: 'Показать ответ' }))
    expect(api.revealAnswer).toHaveBeenCalledWith('cat')
    expect(await screen.findByRole('status')).toHaveTextContent('Ответ: кот')
    const revealedAnswer = screen.getByRole('group', { name: 'Ответ' })
    expect(revealedAnswer).toHaveClass(css.revealedAnswer)
    const playback = within(revealedAnswer).getByRole('button', { name: 'Произнести RU «кот»' })
    playback.focus()
    await user.keyboard('{Enter}')
    expect(speak).toHaveBeenCalledExactlyOnceWith('кот', 'ru')
    expect(api.revealAnswer).toHaveBeenCalledOnce()
    expect(api.answer).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'dog' }))
    await user.click(screen.getByRole('button', { name: 'Пропустить' }))
    expect(api.skipItem).toHaveBeenCalledWith('dog')

    const translations = screen.getByRole('group', { name: 'Русские переводы' })
    for (const [word, option] of [
      ['fox', 'лиса'],
      ['owl', 'сова'],
    ]) {
      await user.click(screen.getByRole('button', { name: word }))
      await user.click(within(translations).getByRole('button', { name: option }))
    }
    await user.click(await screen.findByRole('button', { name: 'Следующая группа' }))
    expect(screen.getByText('Группа 2 / 2')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'wolf' }))
    await user.click(screen.getByRole('button', { name: 'волк' }))
    await user.click(await screen.findByRole('button', { name: 'Завершить занятие' }))
    const results = await screen.findByRole('region', { name: 'Первые ответы' })
    expect(results).toHaveTextContent('Верно3')
    expect(results).toHaveTextContent('Неверно0')
    expect(results).toHaveTextContent('С помощью1')
    expect(screen.queryByText(/Пропущено:/)).not.toBeInTheDocument()
    expect(api.answer).toHaveBeenCalledTimes(3)
  })

  it('блокирует действия при запросе и позволяет повторить после сетевой ошибки', async () => {
    const user = userEvent.setup()
    let rejectAnswer!: (error: Error) => void
    vi.mocked(api.answer)
      .mockImplementationOnce(() => new Promise((_, reject) => (rejectAnswer = reject)))
      .mockResolvedValueOnce({
        outcome: 'answered',
        correct: true,
        correct_option: 0,
        chosen_option: 0,
        delta: 4,
        progress: 4,
      })
    renderPage()
    const translations = await start(user)
    await user.click(screen.getByRole('button', { name: 'cat' }))
    await user.click(translations.getByRole('button', { name: 'кот' }))
    expect(screen.getByRole('status')).toHaveTextContent('Проверяем')
    expect(screen.getByRole('button', { name: 'dog' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Пропустить' })).toBeDisabled()
    await user.click(translations.getByRole('button', { name: 'кот' }))
    expect(api.answer).toHaveBeenCalledTimes(1)
    await act(async () => rejectAnswer(new Error('Сеть недоступна')))
    expect(await screen.findByRole('alert')).toHaveTextContent('Попробуйте ещё раз')
    await user.click(translations.getByRole('button', { name: 'кот' }))
    expect(await screen.findByRole('status')).toHaveTextContent('Верно')
    expect(api.answer).toHaveBeenCalledTimes(2)
  })

  it('работает с клавиатуры и учитывает недоступное задание', async () => {
    vi.mocked(api.trainingSummary).mockResolvedValue(
      summaryFixture(
        { answered: 1, unavailable: 1 },
        { correct: 1, not_attempted: 1, accuracy_percent: 100 },
      ),
    )
    const user = userEvent.setup()
    vi.mocked(api.answer)
      .mockResolvedValueOnce({
        outcome: 'unavailable',
        reason: 'training_state_changed',
        delta: 0,
        progress: 0,
      })
      .mockResolvedValueOnce({
        outcome: 'answered',
        correct: true,
        correct_option: 1,
        chosen_option: 1,
        delta: 4,
        progress: 4,
      })
    renderPage()
    await start(user)
    screen.getByRole('button', { name: 'cat' }).focus()
    await user.keyboard('{Enter}')
    screen.getByRole('button', { name: 'кот' }).focus()
    await user.keyboard(' ')
    expect(await screen.findByRole('status')).toHaveTextContent('Задание недоступно')
    screen.getByRole('button', { name: 'dog' }).focus()
    await user.keyboard('{Enter}')
    screen.getByRole('button', { name: 'собака' }).focus()
    await user.keyboard('{Enter}')
    const finish = await screen.findByRole('button', { name: 'Завершить занятие' })
    finish.focus()
    await user.keyboard('{Enter}')
    const results = await screen.findByRole('region', { name: 'Первые ответы' })
    expect(results).toHaveTextContent('Верно1')
    expect(results).toHaveTextContent('Неверно0')
    expect(screen.queryByText(/Недоступно:/)).not.toBeInTheDocument()
  })

  it('правит английское слово отдельной кнопкой и не раскрывает пару', async () => {
    const user = userEvent.setup()
    vi.mocked(api.getWord).mockResolvedValue({
      edit_revision: 1,
      id: 'w-cat',
      headword: 'cat',
      translations: ['кот'],
      transcription: null,
      example_en: null,
      example_ru: null,
      note: null,
      tags: [],
      progress: 0,
      is_excluded: false,
      is_learned: false,
      created_at: '',
      updated_at: '',
    })
    vi.mocked(api.startTraining).mockResolvedValue({
      ...twoItems,
      items: [
        { id: 'cat', word_id: 'w-cat', prompt: 'cat', options: ['кот', 'собака'] },
        { id: 'dog', word_id: 'w-dog', prompt: 'dog', options: ['кот', 'собака'] },
      ],
    })
    renderPage()
    await start(user)
    const edit = screen.getByRole('button', { name: 'Редактировать слово «cat»' })
    expect(screen.getByRole('button', { name: 'cat' }).contains(edit)).toBe(false)
    await user.click(edit)
    expect(await screen.findByRole('heading', { name: 'Редактировать слово' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Показать ответ' })).not.toBeInTheDocument()
    expect(api.revealAnswer).not.toHaveBeenCalled()
    expect(api.answer).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'Отмена' }))
    expect(screen.getByRole('button', { name: 'cat' })).toBeInTheDocument()
  })
})
