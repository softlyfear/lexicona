import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { api } from '../api'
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
      answerText: vi.fn(),
      answerCard: vi.fn(),
      revealCard: vi.fn(),
      revealAnswer: vi.fn(),
      skipItem: vi.fn(),
    },
  }
})

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  client.setQueryData(['training', 'latest'], null)
  return render(
    <QueryClientProvider client={client}>
      <TrainingPage />
    </QueryClientProvider>,
  )
}

function renderLegacyCard(direction: 'en_ru' | 'ru_en' = 'en_ru') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  client.setQueryData(['training', 'latest'], null)
  return render(
    <QueryClientProvider client={client}>
      <Run
        session={{
          id: 's',
          purpose: 'free',
          mode: 'cards',
          direction,
          items: [{ id: 'i', prompt: 'cat', options: [] }],
        }}
        requestedSize={10}
        onFinish={() => {}}
      />
    </QueryClientProvider>,
  )
}

describe('недоступное задание', () => {
  beforeEach(() => vi.resetAllMocks())

  it.each([
    ['choice', 'en_ru', 'Поиск перевода: EN → RU'],
    ['input', 'ru_en', 'Написание слова: RU → EN'],
  ] as const)(
    '%s не засчитывает unavailable как ответ или пропуск',
    async (mode, direction, label) => {
      vi.mocked(api.trainingSummary).mockResolvedValue(
        summaryFixture({ unavailable: 1 }, { not_attempted: 1 }),
      )
      vi.mocked(api.startTraining).mockResolvedValue({
        id: 's',
        purpose: 'free',
        mode,
        direction,
        items: [
          { id: 'i', prompt: 'The ____', options: mode === 'choice' ? ['a', 'b', 'c', 'd'] : [] },
        ],
      })
      vi.mocked(api.skipItem).mockResolvedValue({
        outcome: 'unavailable',
        reason: 'training_state_changed',
        delta: 0,
        progress: 158,
      })
      const user = userEvent.setup()
      renderPage()
      await user.click(screen.getByLabelText(label))
      await user.click(screen.getByRole('button', { name: 'Начать' }))
      expect(await screen.findByText('The ____')).toBeInTheDocument()
      await user.click(screen.getByRole('button', { name: 'Пропустить' }))
      const status = await screen.findByRole('status')
      expect(status).toHaveTextContent('Задание недоступно: слово больше не в обучении (0)')
      expect(status).not.toHaveTextContent('прогресс')
      expect(status).not.toHaveTextContent('Ответ:')
      expect(screen.getByRole('button', { name: 'Пропустить' })).toBeDisabled()
      await user.click(screen.getByRole('button', { name: 'Далее' }))
      const results = await screen.findByRole('region', { name: 'Первые ответы' })
      expect(results).toHaveTextContent('Верно0')
      expect(results).toHaveTextContent('Неверно0')
      expect(screen.queryByText(/Недоступно:|Пропущено:/)).not.toBeInTheDocument()
      {
        expect(results).toHaveTextContent('С помощью0')
        expect(results).toHaveTextContent('Верно0')
        expect(screen.queryByText('0 из 0')).not.toBeInTheDocument()
      }
    },
  )

  it('закрывает ранее раскрытую карточку без повторного показа ответа после исключения', async () => {
    vi.mocked(api.startTraining).mockResolvedValue({
      id: 's',
      purpose: 'free',
      mode: 'cards',
      direction: 'en_ru',
      items: [{ id: 'i', prompt: 'cat', options: [] }],
    })
    vi.mocked(api.revealCard).mockResolvedValue({ outcome: 'revealed', expected_answers: ['кот'] })
    vi.mocked(api.answerCard).mockResolvedValue({
      outcome: 'unavailable',
      reason: 'training_state_changed',
      delta: 0,
      progress: 50,
    })
    const user = userEvent.setup()
    renderLegacyCard()
    await screen.findByText('cat')
    await user.click(screen.getByRole('button', { name: 'Показать ответ' }))
    expect(await screen.findByRole('group', { name: 'Ответ карточки' })).toHaveTextContent('кот')
    await user.click(screen.getByRole('button', { name: 'Хорошо' }))
    expect(await screen.findByRole('status')).toHaveTextContent('Задание недоступно')
    expect(screen.queryByRole('group', { name: 'Ответ карточки' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Хорошо' })).not.toBeInTheDocument()
  })
})
