import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { api, type Word } from '../api'
import { WordsPage } from './WordsPage'

vi.mock('../api', async (original) => {
  const actual = await original<typeof import('../api')>()
  return {
    ...actual,
    api: {
      listWords: vi.fn(),
      listTags: vi.fn(),
      setWordTraining: vi.fn(),
      setWordLearned: vi.fn(),
      setWordReviewed: vi.fn(),
    },
  }
})

const word = (id: string, headword: string, extra: Partial<Word> = {}): Word => ({
  edit_revision: 1,
  id,
  headword,
  translations: [`перевод ${headword}`],
  progress: 0,
  is_excluded: false,
  is_learned: false,
  is_reviewed: false,
  transcription: null,
  example_en: null,
  example_ru: null,
  note: null,
  created_at: '',
  updated_at: '',
  tags: [],
  ...extra,
})

function renderPage({
  url = '/',
  reviewModeEnabled = true,
  userId = 'alice',
}: {
  url?: string
  reviewModeEnabled?: boolean
  userId?: string
} = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[url]}>
        <main>
          <WordsPage userId={userId} reviewModeEnabled={reviewModeEnabled} />
        </main>
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

async function openReview() {
  const button = screen.getByRole('button', { name: 'Режим разбора' })
  await waitFor(() => expect(button).toBeEnabled())
  await userEvent.click(button)
  expect(screen.getByRole('heading', { level: 1, name: 'Режим разбора' })).toBeVisible()
}

const card = (headword: string) => screen.getByRole('article', { name: `Слово «${headword}»` })

beforeEach(() => {
  localStorage.clear()
  vi.resetAllMocks()
  vi.mocked(api.listTags).mockResolvedValue([])
  vi.mocked(api.listWords).mockResolvedValue([word('1', 'cat'), word('2', 'dog')])
  vi.mocked(api.setWordLearned).mockImplementation(async (id, isLearned) => ({
    ...word(id, id === '1' ? 'cat' : 'dog'),
    is_learned: isLearned,
  }))
  vi.mocked(api.setWordTraining).mockImplementation(async (id, isExcluded) => ({
    ...word(id, id === '1' ? 'cat' : 'dog'),
    is_excluded: isExcluded,
  }))
  vi.mocked(api.setWordReviewed).mockImplementation(async (id, isReviewed) => ({
    ...word(id, id === '1' ? 'cat' : 'dog'),
    is_reviewed: isReviewed,
  }))
})

describe('режим разбора', () => {
  it('is hidden while disabled and reviews only active rows from the current list', async () => {
    vi.mocked(api.listWords).mockResolvedValue([
      word('1', 'cat'),
      word('2', 'dog', { is_learned: true }),
      word('3', 'bird', { is_excluded: true }),
      word('4', 'fish', { is_reviewed: true }),
    ])
    const disabled = renderPage({ reviewModeEnabled: false })
    expect(await screen.findByText('cat')).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Режим разбора' })).not.toBeInTheDocument()
    disabled.unmount()

    renderPage({ reviewModeEnabled: true })
    const button = screen.getByRole('button', { name: 'Режим разбора' })
    await waitFor(() => expect(button).toBeEnabled())
    await userEvent.click(button)
    expect(screen.getByRole('article', { name: 'Слово «cat»' })).toBeVisible()
    expect(screen.getByText('перевод cat')).toBeVisible()
    expect(screen.getByText(/^Осталось:/)).toHaveTextContent('Осталось: 1')
    expect(screen.queryByRole('article', { name: 'Слово «dog»' })).not.toBeInTheDocument()
    expect(screen.queryByRole('article', { name: 'Слово «bird»' })).not.toBeInTheDocument()
    expect(screen.queryByRole('article', { name: 'Слово «fish»' })).not.toBeInTheDocument()
  })

  it('disables review when the filtered list has no active words and hides controls while reviewing', async () => {
    vi.mocked(api.listWords).mockResolvedValue([
      word('2', 'dog', { is_learned: true }),
      word('3', 'cat', { is_reviewed: true }),
    ])
    const user = userEvent.setup()
    renderPage()
    const button = screen.getByRole('button', { name: 'Режим разбора' })
    await waitFor(() => expect(screen.getByText('cat')).toBeVisible())
    expect(button).toBeDisabled()
    await user.click(button)
    expect(
      screen.queryByRole('heading', { level: 1, name: 'Режим разбора' }),
    ).not.toBeInTheDocument()
  })

  it('applies learned, exclude and skip decisions immediately and refreshes the dictionary on exit', async () => {
    vi.mocked(api.listWords).mockResolvedValue([
      word('1', 'cat'),
      word('2', 'dog'),
      word('3', 'bird'),
    ])
    const user = userEvent.setup()
    renderPage()
    await openReview()

    expect(screen.getByRole('button', { name: 'Отменить прошлое действие' })).toBeDisabled()
    expect(screen.getByText(/^Осталось:/)).toHaveTextContent('Осталось: 3')
    await user.click(screen.getByRole('button', { name: 'Знаю' }))
    expect(api.setWordLearned).toHaveBeenCalledExactlyOnceWith('1', true, true)
    expect(await screen.findByRole('article', { name: 'Слово «dog»' })).toBeVisible()
    expect(screen.getByText(/^Осталось:/)).toHaveTextContent('Осталось: 2')
    expect(screen.queryByRole('article', { name: 'Слово «cat»' })).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Скрыть' }))
    expect(api.setWordTraining).toHaveBeenCalledExactlyOnceWith('2', true, true)
    expect(await screen.findByRole('article', { name: 'Слово «bird»' })).toBeVisible()
    expect(screen.getByText(/^Осталось:/)).toHaveTextContent('Осталось: 1')

    await user.click(screen.getByRole('button', { name: 'Оставить' }))
    expect(api.setWordReviewed).toHaveBeenCalledExactlyOnceWith('3', true)
    expect(api.setWordTraining).toHaveBeenCalledOnce()
    expect(api.setWordLearned).toHaveBeenCalledOnce()
    expect(await screen.findByText('Слова разобраны.')).toBeVisible()
    expect(screen.getByText(/^Осталось:/)).toHaveTextContent('Осталось: 0')
    expect(screen.queryByRole('group', { name: 'Действия со словом' })).not.toBeInTheDocument()
    expect(api.listWords).toHaveBeenCalledOnce()

    await user.click(screen.getByRole('button', { name: 'Вернуться к словарю' }))
    expect(await screen.findByRole('heading', { level: 1, name: 'Словарь' })).toBeVisible()
    await waitFor(() => expect(api.listWords).toHaveBeenCalledTimes(2))
  })

  it('undoes learned, excluded and skipped decisions, including after the last word', async () => {
    const user = userEvent.setup()
    renderPage()
    await openReview()

    await user.click(screen.getByRole('button', { name: 'Знаю' }))
    expect(await screen.findByRole('article', { name: 'Слово «dog»' })).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'Отменить прошлое действие' }))
    expect(api.setWordLearned).toHaveBeenLastCalledWith('1', false, false)
    expect(await screen.findByRole('article', { name: 'Слово «cat»' })).toBeVisible()
    expect(screen.getByRole('button', { name: 'Отменить прошлое действие' })).toBeDisabled()

    await user.click(screen.getByRole('button', { name: 'Скрыть' }))
    expect(await screen.findByRole('article', { name: 'Слово «dog»' })).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'Отменить прошлое действие' }))
    expect(api.setWordTraining).toHaveBeenLastCalledWith('1', false, false)
    expect(await screen.findByRole('article', { name: 'Слово «cat»' })).toBeVisible()

    await user.click(screen.getByRole('button', { name: 'Оставить' }))
    expect(api.setWordReviewed).toHaveBeenLastCalledWith('1', true)
    expect(await screen.findByRole('article', { name: 'Слово «dog»' })).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'Оставить' }))
    expect(api.setWordReviewed).toHaveBeenLastCalledWith('2', true)
    expect(await screen.findByText('Слова разобраны.')).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'Отменить прошлое действие' }))
    expect(api.setWordReviewed).toHaveBeenLastCalledWith('2', false)
    expect(await screen.findByRole('article', { name: 'Слово «dog»' })).toBeVisible()
    expect(screen.getByText(/^Осталось:/)).toHaveTextContent('Осталось: 1')
  })

  it('keeps the current word on failure, allows retry, and blocks duplicate requests', async () => {
    let finish!: (value: Word) => void
    vi.mocked(api.setWordLearned)
      .mockRejectedValueOnce(new TypeError('offline'))
      .mockReturnValueOnce(new Promise((resolve) => (finish = resolve)))
    const user = userEvent.setup()
    renderPage()
    await openReview()

    await user.click(screen.getByRole('button', { name: 'Знаю' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Нет связи с сервером. Повторите действие.',
    )
    expect(card('cat')).toBeVisible()
    expect(screen.getByText(/^Осталось:/)).toHaveTextContent('Осталось: 2')
    expect(api.setWordLearned).toHaveBeenCalledOnce()

    fireEvent.click(screen.getByRole('button', { name: 'Знаю' }))
    fireEvent.click(screen.getByRole('button', { name: 'Знаю' }))
    expect(api.setWordLearned).toHaveBeenCalledTimes(2)
    expect(screen.getByRole('button', { name: 'Знаю' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Скрыть' })).toBeDisabled()
    await act(async () => finish({ ...word('1', 'cat'), is_learned: true }))
    expect(await screen.findByRole('article', { name: 'Слово «dog»' })).toBeVisible()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('supports keyboard shortcuts and touch swipes without triggering controls inside the card', async () => {
    vi.mocked(api.listWords).mockResolvedValue([
      word('1', 'cat'),
      word('2', 'dog'),
      word('3', 'bird'),
    ])
    renderPage()
    await openReview()

    fireEvent.keyDown(window, { key: '1' })
    expect(api.setWordLearned).toHaveBeenCalledExactlyOnceWith('1', true, true)
    expect(await screen.findByRole('article', { name: 'Слово «dog»' })).toBeVisible()

    fireEvent.pointerDown(card('dog'), {
      pointerId: 7,
      pointerType: 'touch',
      clientX: 100,
      clientY: 100,
    })
    fireEvent.pointerUp(card('dog'), {
      pointerId: 7,
      pointerType: 'touch',
      clientX: 40,
      clientY: 105,
    })
    expect(api.setWordTraining).toHaveBeenCalledExactlyOnceWith('2', true, true)
    expect(await screen.findByRole('article', { name: 'Слово «bird»' })).toBeVisible()

    fireEvent.keyDown(window, { key: '3' })
    expect(await screen.findByText('Слова разобраны.')).toBeVisible()
    fireEvent.keyDown(window, { key: 'Backspace' })
    expect(await screen.findByRole('article', { name: 'Слово «bird»' })).toBeVisible()
  })

  it('excludes words reviewed in an earlier pass when review mode is reopened', async () => {
    let reviewed = false
    vi.mocked(api.listWords).mockImplementation(async () => [
      { ...word('1', 'cat'), is_reviewed: reviewed },
      word('2', 'dog'),
    ])
    vi.mocked(api.setWordReviewed).mockImplementation(async (id, isReviewed) => {
      if (id === '1' && isReviewed) reviewed = true
      return { ...word(id, id === '1' ? 'cat' : 'dog'), is_reviewed: isReviewed }
    })
    const user = userEvent.setup()
    renderPage()
    await openReview()
    await user.click(screen.getByRole('button', { name: 'Оставить' }))
    expect(api.setWordReviewed).toHaveBeenCalledExactlyOnceWith('1', true)
    expect(await screen.findByRole('article', { name: 'Слово «dog»' })).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'К словарю' }))
    expect(await screen.findByRole('heading', { level: 1, name: 'Словарь' })).toBeVisible()
    await waitFor(() => expect(api.listWords).toHaveBeenCalledTimes(2))
    await openReview()
    expect(screen.getByRole('article', { name: 'Слово «dog»' })).toBeVisible()
    expect(screen.queryByRole('article', { name: 'Слово «cat»' })).not.toBeInTheDocument()
    expect(screen.getByText(/^Осталось:/)).toHaveTextContent('Осталось: 1')
  })

  it('returns to the dictionary without a refresh when nothing changed', async () => {
    const user = userEvent.setup()
    renderPage()
    await openReview()
    expect(screen.getByText(/^Осталось:/)).toHaveTextContent('Осталось: 2')
    const actions = screen.getByRole('group', { name: 'Действия со словом' })
    expect(
      within(actions)
        .getAllByRole('button')
        .map((button) => button.textContent),
    ).toEqual(['Знаю', 'Оставить', 'Скрыть'])
    await user.click(screen.getByRole('button', { name: 'К словарю' }))
    expect(await screen.findByRole('heading', { level: 1, name: 'Словарь' })).toBeVisible()
    expect(api.listWords).toHaveBeenCalledOnce()
  })
})
