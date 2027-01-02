import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { api, type ResumedSession, type TextAnswerResult, type TrainingSession } from '../api'
import css from './pages.module.css'
import { Run } from './TrainingPage'
import { summaryFixture } from './trainingSummaryFixture'

vi.mock('../api', async (original) => {
  const actual = await original<typeof import('../api')>()
  return {
    ...actual,
    api: {
      ...actual.api,
      answer: vi.fn(),
      answerText: vi.fn(),
      letterHint: vi.fn(),
      revealAnswer: vi.fn(),
      skipItem: vi.fn(),
      trainingSummary: vi.fn(),
    },
  }
})

const session: TrainingSession = {
  id: 's',
  mode: 'input',
  direction: 'en_ru',
  purpose: 'free',
  items: [
    { id: 'cat', word_id: 'word-cat', prompt: 'cat', options: ['кот', 'пёс'] },
    { id: 'dog', word_id: 'word-dog', prompt: 'dog', options: ['кот', 'пёс'] },
  ],
}
const right: TextAnswerResult = {
  outcome: 'answered',
  correct: true,
  submitted_text: 'кот',
  expected_answers: ['кот', 'кошка'],
  delta: 4,
  progress: 5,
}

function run(current = session, automatic = false) {
  const client = new QueryClient()
  const finish = vi.fn()
  render(
    <QueryClientProvider client={client}>
      <Run
        session={current}
        requestedSize={current.items.length}
        onFinish={finish}
        autoAdvance={automatic}
        autoCheck={automatic}
        autoCheckSeconds={1}
      />
    </QueryClientProvider>,
  )
  return finish
}

const back = () => screen.getByRole('button', { name: 'Назад' })
const forward = () => screen.getByRole('button', { name: 'Вперёд' })
const next = () => screen.getByRole('button', { name: 'Далее' })
const input = () => screen.getByRole<HTMLInputElement>('textbox')

beforeEach(() => {
  vi.resetAllMocks()
  vi.mocked(api.answerText).mockResolvedValue(right)
  vi.mocked(api.trainingSummary).mockResolvedValue(
    summaryFixture({ answered: 2 }, { correct: 1, accuracy_percent: 50 }),
  )
})
afterEach(() => vi.useRealTimers())

it('reviews answers read-only and restores the current wrong result and unsubmitted draft', async () => {
  const finish = run()
  const user = userEvent.setup()
  expect(back()).toHaveAttribute('aria-disabled', 'true')
  expect(forward()).toHaveAttribute('aria-disabled', 'true')
  await user.type(input(), 'кот{Enter}')
  await user.click(await screen.findByRole('button', { name: 'Далее' }))
  vi.mocked(api.answerText).mockResolvedValueOnce({
    ...right,
    correct: false,
    submitted_text: 'лиса',
    expected_answers: ['пёс'],
    delta: -4,
  })
  await user.type(input(), 'лиса{Enter}')
  expect(await screen.findByRole('status')).toHaveTextContent('Неверно (-4)')
  await user.clear(input())
  await user.type(input(), 'черновик')
  back().focus()
  await user.keyboard('{Enter}')
  expect(screen.getByText('Просмотр · 1 / 2')).toBeVisible()
  expect(screen.getByRole('status')).toHaveTextContent('Ответ: кот, кошка')
  expect(screen.getByRole('status')).not.toHaveTextContent('прогресс')
  expect(screen.getByRole('group', { name: 'Ответ' })).toHaveTextContent('кот, кошка')
  expect(screen.getByRole('textbox', { name: 'Ваш ответ' })).toHaveValue('кот')
  expect(input()).toBeDisabled()
  for (const name of ['Далее', 'Проверить', 'Подсказка', 'Пропустить', /Редактировать/])
    expect(screen.queryByRole('button', { name })).not.toBeInTheDocument()
  await user.keyboard('{Enter}{Tab}')
  expect(forward()).toHaveFocus()
  await user.keyboard('{Enter}')
  expect(screen.getByText('2 / 2')).toBeVisible()
  expect(input()).toHaveValue('черновик')
  expect(screen.getByRole('status')).toHaveTextContent('Неверно (-4)')
  expect(next()).toBeEnabled()
  expect(api.answerText).toHaveBeenCalledTimes(2)
  expect(api.skipItem).not.toHaveBeenCalled()
  expect(api.letterHint).not.toHaveBeenCalled()
  expect(api.revealAnswer).not.toHaveBeenCalled()
  expect(api.trainingSummary).not.toHaveBeenCalled()
  expect(finish).not.toHaveBeenCalled()
})

it('reviews server snapshots in order and returns to a mounted summary without a new request', async () => {
  const resumed: ResumedSession = {
    ...session,
    status: 'active',
    created_at: '',
    finished_at: null,
    requested_size: 2,
    items: [
      { ...session.items[0], state: 'done', result: right },
      {
        ...session.items[1],
        state: 'done',
        result: { outcome: 'assisted', expected_answers: ['пёс'], progress: 5, delta: 0 },
      },
    ],
  }
  run(resumed)
  const user = userEvent.setup()
  expect(await screen.findByText('Точность')).toBeVisible()
  await user.click(back())
  expect(screen.getByText('Просмотр · 2 / 2')).toBeVisible()
  expect(screen.getByRole('status')).toHaveTextContent('Ответ: пёс')
  expect(screen.getByRole('textbox', { name: 'Ответ' })).toHaveValue('пёс')
  expect(screen.getByText('Точность')).not.toBeVisible()
  await user.click(back())
  expect(screen.getByText('Просмотр · 1 / 2')).toBeVisible()
  expect(screen.getByRole('status')).toHaveTextContent('Ответ: кот, кошка')
  await user.click(forward())
  await user.click(forward())
  expect(screen.getByText('Точность')).toBeVisible()
  expect(forward()).toHaveAttribute('aria-disabled', 'true')
  expect(api.trainingSummary).toHaveBeenCalledExactlyOnceWith('s')
  expect(api.answerText).not.toHaveBeenCalled()
})

it.each(['retryable', 'done'] as const)(
  'reviews a skipped mistake after resuming from %s',
  async (state) => {
    const wrong: TextAnswerResult = {
      ...right,
      correct: false,
      submitted_text: 'пёс',
      delta: -4,
      progress: 1,
    }
    const skipped = { outcome: 'skipped', delta: 0, progress: 1, previous_answer: wrong } as const
    const resumed: ResumedSession = {
      ...session,
      status: 'active',
      created_at: '',
      finished_at: null,
      requested_size: 2,
      items: [
        {
          ...session.items[0],
          state,
          result:
            state === 'done'
              ? skipped
              : {
                  outcome: 'retryable',
                  correct: false,
                  submitted_text: 'пёс',
                  delta: -4,
                  progress: 1,
                },
        },
        { ...session.items[1], state: 'open', result: null },
      ],
    }
    vi.mocked(api.skipItem).mockResolvedValueOnce(skipped)
    run(resumed)
    const user = userEvent.setup()
    if (state === 'retryable') await user.click(next())
    await screen.findByText('2 / 2')
    await user.click(back())
    expect(screen.getByRole('status')).toHaveTextContent('Ответ: кот, кошка')
    expect(screen.getByRole('status')).not.toHaveTextContent('Пропущено')
    expect(screen.getByRole('status')).not.toHaveTextContent('прогресс')
    expect(screen.getByRole('group', { name: 'Ответ' })).toHaveTextContent('кот, кошка')
    expect(screen.getByRole('textbox', { name: 'Ваш ответ' })).toHaveValue('пёс')
    expect(api.answerText).not.toHaveBeenCalled()
    expect(api.skipItem).toHaveBeenCalledTimes(state === 'retryable' ? 1 : 0)
  },
)

it.each([false, true])(
  'preserves a skipped mistake in review (explicit skip: %s)',
  async (skip) => {
    run({ ...session, mode: 'choice' })
    vi.mocked(api.answer).mockResolvedValueOnce({
      outcome: 'answered',
      correct: false,
      chosen_option: 1,
      correct_option: 0,
      delta: -4,
      progress: 1,
    })
    const wrong = {
      outcome: 'answered' as const,
      correct: false,
      chosen_option: 1,
      correct_option: 0,
      delta: -4,
      progress: 1,
    }
    vi.mocked(api.skipItem).mockResolvedValueOnce({
      outcome: 'skipped',
      delta: 0,
      progress: 1,
      previous_answer: wrong,
    })
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: 'пёс' }))
    if (skip) {
      await user.click(screen.getByRole('button', { name: 'Пропустить' }))
      await waitFor(() => expect(screen.queryByRole('status')).not.toBeInTheDocument())
      const liveOptions = within(screen.getByRole('group', { name: 'Варианты ответа' }))
      expect(liveOptions.getByRole('button', { name: 'пёс' }).parentElement).toHaveClass(css.wrong)
      expect(liveOptions.getByRole('button', { name: 'кот' }).parentElement).toHaveClass(css.right)
    }
    await user.click(await screen.findByRole('button', { name: 'Далее' }))
    await screen.findByText('2 / 2')
    await user.click(back())
    const options = within(screen.getByRole('group', { name: 'Варианты ответа' }))
    expect(options.getByRole('button', { name: 'пёс' })).toBeDisabled()
    expect(options.getByRole('button', { name: 'пёс' }).parentElement).toHaveClass(css.wrong)
    expect(options.getByRole('button', { name: 'кот' }).parentElement).toHaveClass(css.right)
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
    expect(screen.queryByText(/Ваш ответ/)).not.toBeInTheDocument()
    fireEvent.keyDown(window, { key: '1' })
    fireEvent.keyDown(window, { key: 'Enter' })
    expect(api.answer).toHaveBeenCalledExactlyOnceWith('cat', 1)
    expect(api.skipItem).toHaveBeenCalledExactlyOnceWith('cat')
    expect(screen.getByText('Просмотр · 1 / 2')).toBeVisible()
  },
)

it('shows the correct answer in review when a written item was skipped without input', async () => {
  vi.mocked(api.skipItem).mockResolvedValueOnce({
    outcome: 'skipped',
    delta: 0,
    progress: 1,
    expected_answers: ['кот'],
  })
  run()
  const user = userEvent.setup()
  await user.click(await screen.findByRole('button', { name: 'Пропустить' }))
  expect(await screen.findByRole('group', { name: 'Ответ' })).toHaveTextContent('Ответ: кот')
  expect(screen.queryByText(/прогресс/)).not.toBeInTheDocument()
  await user.click(await screen.findByRole('button', { name: 'Далее' }))
  await screen.findByText('2 / 2')
  await user.click(back())
  expect(screen.getByText('Просмотр · 1 / 2')).toBeVisible()
  expect(screen.getByRole('textbox', { name: 'Ответ' })).toHaveValue('кот')
  expect(screen.getByRole('group', { name: 'Ответ' })).toHaveTextContent('Ответ: кот')
  expect(screen.queryByText(/Пропущено/)).not.toBeInTheDocument()
  expect(screen.queryByText(/прогресс/)).not.toBeInTheDocument()
})

it('shows the answer and submitted text after skipping a wrong written attempt', async () => {
  const wrong: TextAnswerResult = {
    ...right,
    correct: false,
    submitted_text: 'пёс',
    expected_answers: ['кот'],
    delta: -4,
    progress: 1,
  }
  vi.mocked(api.answerText).mockResolvedValueOnce(wrong)
  vi.mocked(api.skipItem).mockResolvedValueOnce({
    outcome: 'skipped',
    delta: 0,
    progress: 1,
    previous_answer: wrong,
  })
  run()
  const user = userEvent.setup()
  await user.type(input(), 'пёс{Enter}')
  expect(await screen.findByRole('status')).toHaveTextContent('Неверно (-4)')
  await user.click(screen.getByRole('button', { name: 'Пропустить' }))
  expect(await screen.findByRole('group', { name: 'Ответ' })).toHaveTextContent('Ответ: кот')
  expect(screen.getByRole('status')).not.toHaveTextContent('Пропущено')
  expect(screen.getByRole('status')).not.toHaveTextContent('прогресс')
  expect(input()).toHaveValue('пёс')
  expect(input()).toBeDisabled()
  await user.click(await screen.findByRole('button', { name: 'Далее' }))
  await screen.findByText('2 / 2')
  await user.click(back())
  expect(screen.getByRole('textbox', { name: 'Ваш ответ' })).toHaveValue('пёс')
  expect(screen.getByRole('group', { name: 'Ответ' })).toHaveTextContent('Ответ: кот')
})

it('shows verb forms skipped without input in the review fields', async () => {
  vi.mocked(api.skipItem).mockResolvedValueOnce({
    outcome: 'skipped',
    delta: 0,
    progress: 1,
    expected_answers: ['forgot', 'forgotten'],
  })
  run({
    id: 's',
    mode: 'input',
    direction: 'ru_en',
    purpose: 'free',
    items: [
      { id: 'i1', prompt: 'забывать', options: [], asks_verb_forms: true },
      { id: 'i2', prompt: 'кот', options: [] },
    ],
  })
  const user = userEvent.setup()
  await user.click(await screen.findByRole('button', { name: 'Пропустить' }))
  expect(await screen.findByRole('group', { name: 'Ответ' })).toHaveTextContent(
    'Past Simple: forgot · Past Participle: forgotten',
  )
  await user.click(await screen.findByRole('button', { name: 'Далее' }))
  await screen.findByText('2 / 2')
  await user.click(back())
  expect(screen.getByRole('textbox', { name: 'Past Simple' })).toHaveValue('forgot')
  expect(screen.getByRole('textbox', { name: 'Past Participle' })).toHaveValue('forgotten')
  expect(screen.getByRole('group', { name: 'Ответ' })).toHaveTextContent(
    'Past Simple: forgot · Past Participle: forgotten',
  )
  expect(screen.getByRole('status')).not.toHaveTextContent('Пропущено')
  expect(screen.getByRole('status')).not.toHaveTextContent('прогресс')
})

it('does not auto-check a preserved draft when going back and forward', async () => {
  vi.useFakeTimers()
  run(session, true)
  const tick = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms))
  fireEvent.change(input(), { target: { value: 'кот' } })
  fireEvent.submit(input().form!)
  await tick()
  await tick(1500)
  expect(screen.getByText('2 / 2')).toBeVisible()
  fireEvent.change(input(), { target: { value: 'пёс' } })
  fireEvent.click(back())
  await tick(3000)
  fireEvent.click(forward())
  await tick(3000)
  expect(input()).toHaveValue('пёс')
  expect(api.answerText).toHaveBeenCalledExactlyOnceWith('cat', 'кот')
})

it('cancels auto-advance when reviewing and restores the current accepted result', async () => {
  vi.useFakeTimers()
  run(session, true)
  const tick = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms))
  fireEvent.change(input(), { target: { value: 'кот' } })
  fireEvent.submit(input().form!)
  await tick()
  await tick(1500)
  expect(screen.getByText('2 / 2')).toBeVisible()
  vi.mocked(api.answerText).mockResolvedValueOnce({
    ...right,
    submitted_text: 'пёс',
    expected_answers: ['пёс'],
  })
  fireEvent.change(input(), { target: { value: 'пёс' } })
  fireEvent.submit(input().form!)
  await tick()
  expect(screen.queryByRole('button', { name: 'Далее' })).not.toBeInTheDocument()
  fireEvent.click(back())
  await tick(3000)
  expect(screen.getByText('Просмотр · 1 / 2')).toBeVisible()
  fireEvent.click(forward())
  await tick(3000)
  expect(screen.getByText('2 / 2')).toBeVisible()
  expect(screen.getByRole('status')).toHaveTextContent('Ответ: пёс')
  expect(screen.getByRole('status')).not.toHaveTextContent('прогресс')
  expect(input()).toHaveValue('пёс')
  expect(next()).toBeEnabled()
  expect(api.trainingSummary).not.toHaveBeenCalled()
})
