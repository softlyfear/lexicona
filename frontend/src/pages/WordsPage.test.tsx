import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Profiler, type ProfilerProps } from 'react'
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError, api, type Word } from '../api'
import { ConfirmDialogHost } from '../components/ConfirmDialog'
import { Layout } from '../components/Layout'
import { acceptDialog, cancelDialog, dialog } from '../testDialogs'
import { WordsPage } from './WordsPage'

vi.mock('../api', async (original) => {
  const actual = await original<typeof import('../api')>()
  return {
    ...actual,
    api: {
      listWords: vi.fn(),
      listTags: vi.fn(),
      createWord: vi.fn(),
      updateWord: vi.fn(),
      deleteWord: vi.fn(),
      bulkWords: vi.fn(),
      setWordTraining: vi.fn(),
      setWordLearned: vi.fn(),
      lookupDictionary: vi.fn(),
      lookupVerbForms: vi.fn(),
      resetWordProgress: vi.fn(),
    },
  }
})

const word = (id: string, headword: string): Word => ({
  edit_revision: 1,
  id,
  headword,
  translations: ['перевод'],
  progress: 10,
  is_excluded: false,
  is_learned: false,
  transcription: null,
  example_en: null,
  example_ru: null,
  note: null,
  created_at: '',
  updated_at: '',
  tags: [],
})

const lookupSource = {
  id: 'freedict-wikdict-eng-rus-2025.11.23' as const,
  title: 'Dictionary',
  edition: '',
  license: '',
  license_url: '',
  source_url: '',
  credits: '',
}

function Navigation() {
  const navigate = useNavigate()
  const location = useLocation()
  return (
    <>
      <button onClick={() => navigate(-1)}>Назад</button>
      <button onClick={() => navigate(1)}>Вперёд</button>
      <span data-testid="url">{location.search}</span>
    </>
  )
}

function renderPage(url = '/', userId = 'alice', onRender: ProfilerProps['onRender'] = () => {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const tree = (ownerId: string) => (
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[url]}>
        <Navigation />
        <main>
          <Profiler id="dictionary" onRender={onRender}>
            <WordsPage userId={ownerId} />
          </Profiler>
        </main>
      </MemoryRouter>
      <ConfirmDialogHost />
    </QueryClientProvider>
  )
  const view = render(tree(userId))
  return { ...view, client, switchUser: (ownerId: string) => view.rerender(tree(ownerId)) }
}

function params() {
  return new URLSearchParams(screen.getByTestId('url').textContent ?? '')
}

function optionalWordSection(label: string | RegExp) {
  return within(screen.getByRole('form', { name: 'Слово' })).getByText(label, {
    selector: 'summary',
  })
}

function renderDictionary(url = '/') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[url]}>
        <Navigation />
        <Routes>
          <Route
            element={
              <Layout
                user={{
                  id: 'alice',
                  login: 'alice',
                  is_admin: false,
                  difficulty: 'medium',
                  ai_translation_enabled: false,
                }}
              />
            }
          >
            <Route index element={<WordsPage userId="alice" />} />
            <Route path="training" element={<h1>Тренировка</h1>} />
          </Route>
        </Routes>
      </MemoryRouter>
      <ConfirmDialogHost />
    </QueryClientProvider>,
  )
}

describe('массовые действия словаря', () => {
  const mode = () => screen.getByRole('button', { name: 'Выбор слов' })
  const checkbox = (headword: string) =>
    screen.getByRole('checkbox', { name: `Выбрать «${headword}»` })
  const bulkButton = (name: string) =>
    within(screen.getByRole('group', { name: 'Действия с выбранными словами' })).getByRole(
      'button',
      { name },
    )

  beforeEach(() => {
    localStorage.clear()
    vi.resetAllMocks()
    vi.mocked(api.listTags).mockResolvedValue([])
    vi.mocked(api.listWords).mockResolvedValue([word('1', 'cat'), word('2', 'dog')])
    vi.mocked(api.bulkWords).mockResolvedValue()
  })

  async function enterSelection() {
    await waitFor(() => expect(mode()).toBeEnabled())
    await userEvent.click(mode())
  }

  it('uses native keyboard selection and label clicks, clears and exits without touching words', async () => {
    const user = userEvent.setup()
    renderPage()
    await waitFor(() => expect(mode()).toBeEnabled())
    const toolbarActions = within(screen.getByRole('group', { name: 'Действия со словарём' }))
    expect(toolbarActions.getByRole('button', { name: 'Выбор слов' })).toBe(mode())
    const search = screen.getByRole('searchbox', { name: 'Поиск' })
    expect(
      within(search.parentElement!).getByRole('button', { name: 'Добавить слово' }),
    ).toBeEnabled()
    expect(
      screen.queryByRole('group', { name: 'Действия с выбранными словами' }),
    ).not.toBeInTheDocument()
    mode().focus()
    await user.keyboard('{Enter}')
    expect(mode()).toHaveFocus()
    expect(mode()).toHaveAttribute('aria-pressed', 'true')

    await user.tab()
    expect(screen.getByRole('searchbox', { name: 'Поиск' })).toHaveFocus()
    await user.tab()
    expect(screen.getByText('Фильтры').closest('summary')).toHaveFocus()
    // jsdom includes closed details descendants in the simulated tab order.
    expect(checkbox('cat').tabIndex).toBe(0)
    checkbox('cat').focus()
    expect(checkbox('cat')).toHaveFocus()
    await user.keyboard(' ')
    await user.click(checkbox('dog').closest('label')!)
    expect(checkbox('cat')).toBeChecked()
    expect(checkbox('dog')).toBeChecked()
    expect(screen.getByText('Выбрано:')).toHaveTextContent('Выбрано: 2')
    await user.click(screen.getByRole('button', { name: 'Очистить выбор' }))
    expect(mode()).toHaveFocus()
    expect(screen.getByText('Выбрано:')).toHaveTextContent('Выбрано: 0')
    expect(bulkButton('Удалить')).toBeDisabled()

    await user.click(checkbox('dog'))
    await user.click(mode())
    expect(mode()).toHaveFocus()
    expect(mode()).toHaveAttribute('aria-pressed', 'false')
    expect(screen.queryByRole('checkbox', { name: /Выбрать/ })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Изменить «dog»' })).toBeEnabled()
    await user.click(mode())
    expect(checkbox('dog')).not.toBeChecked()
    expect(api.bulkWords).not.toHaveBeenCalled()
  })

  it('confirms deletion with the count, keeps canceled selections and blocks same-tick duplicates', async () => {
    let finish!: () => void
    vi.mocked(api.bulkWords).mockReturnValue(new Promise((resolve) => (finish = resolve)))
    renderPage()
    await enterSelection()
    fireEvent.click(checkbox('cat'))
    fireEvent.click(checkbox('dog'))
    const remove = bulkButton('Удалить')
    fireEvent.click(remove)
    expect(within(dialog()).getByRole('heading', { name: 'Удалить навсегда?' })).toBeVisible()
    expect(dialog()).toHaveTextContent('Слов: 2.')
    expect(api.bulkWords).not.toHaveBeenCalled()
    expect(checkbox('cat')).toBeChecked()
    expect(checkbox('dog')).toBeChecked()
    await cancelDialog()
    expect(checkbox('cat')).toBeChecked()
    expect(checkbox('dog')).toBeChecked()

    act(() => {
      fireEvent.click(remove)
      fireEvent.click(remove)
      fireEvent.click(bulkButton('В выученные'))
    })
    expect(screen.getAllByRole('dialog')).toHaveLength(1)
    expect(dialog()).toHaveTextContent('Слов: 2.')
    await acceptDialog('Удалить')
    await waitFor(() => expect(api.bulkWords).toHaveBeenCalledExactlyOnceWith(['1', '2'], 'delete'))
    expect(mode()).toHaveFocus()
    expect(checkbox('cat')).toBeDisabled()
    expect(bulkButton('Исключить из обучения')).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Добавить слово' })).toBeDisabled()
    vi.mocked(api.listWords).mockResolvedValue([])
    await act(async () => finish())
    expect(await screen.findByText('Обработано слов: 2.')).toBeInTheDocument()
    expect(screen.queryByText('cat')).not.toBeInTheDocument()
    expect(api.listWords).toHaveBeenCalledTimes(2)
  })

  it.each([
    ['Исключить из обучения', 'exclude'],
    ['В выученные', 'learned'],
  ] as const)('sends only the selected ID for %s without confirmation', async (label, action) => {
    renderPage()
    await enterSelection()
    fireEvent.click(checkbox('dog'))
    fireEvent.click(bulkButton(label))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(await screen.findByText('Обработано слов: 1.')).toBeInTheDocument()
    expect(api.bulkWords).toHaveBeenCalledExactlyOnceWith(['2'], action)
  })

  it('clears selection on search and cannot act on deferred or placeholder rows', async () => {
    let resolve!: (rows: Word[]) => void
    vi.mocked(api.listWords).mockImplementation((q) =>
      q
        ? new Promise((done) => (resolve = done))
        : Promise.resolve([word('1', 'cat'), word('2', 'dog')]),
    )
    const frames: { pressed: string | null; editDisabled: boolean }[] = []
    renderPage('/', 'alice', () => {
      const input = document.querySelector<HTMLInputElement>('input[type=search]')
      const toggle = [...document.querySelectorAll('button')].find(
        (button) => button.textContent === 'Выбор слов',
      )
      const edit = document.querySelector<HTMLButtonElement>('[aria-label="Изменить «cat»"]')
      if (input?.value === 'new' && toggle && edit)
        frames.push({ pressed: toggle.getAttribute('aria-pressed'), editDisabled: edit.disabled })
    })
    await enterSelection()
    fireEvent.click(checkbox('cat'))
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'new' } })
    expect(frames[0]).toEqual({ pressed: 'false', editDisabled: true })
    expect(screen.getByText('cat')).toBeInTheDocument()
    expect(mode()).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: 'Исключить из обучения «cat»' }))
    expect(api.bulkWords).not.toHaveBeenCalled()
    expect(api.setWordTraining).not.toHaveBeenCalled()

    await act(async () => resolve([word('3', 'new')]))
    await enterSelection()
    expect(checkbox('new')).not.toBeChecked()
  })

  it('reconciles an unconfirmed action without retries and keeps failed refetch rows inert', async () => {
    renderPage()
    await enterSelection()
    fireEvent.click(checkbox('cat'))
    vi.mocked(api.bulkWords).mockRejectedValue(new TypeError('network lost after write'))
    vi.mocked(api.listWords).mockRejectedValue(new TypeError('network unavailable'))
    fireEvent.click(bulkButton('В выученные'))
    expect(await screen.findByText(/Не удалось подтвердить действие/)).toBeInTheDocument()
    expect(api.bulkWords).toHaveBeenCalledExactlyOnceWith(['1'], 'learned')
    expect(api.listWords).toHaveBeenCalledTimes(2)
    expect(screen.queryByText(/Обработано слов/)).not.toBeInTheDocument()
    expect(checkbox('cat')).toBeDisabled()
    expect(bulkButton('В выученные')).toBeDisabled()

    vi.mocked(api.listWords).mockResolvedValue([word('2', 'dog')])
    await userEvent.click(screen.getByRole('button', { name: 'Обновить список' }))
    expect(await screen.findByRole('checkbox', { name: 'Выбрать «dog»' })).toBeEnabled()
    expect(checkbox('dog')).not.toBeChecked()
    expect(api.bulkWords).toHaveBeenCalledOnce()
  })

  it('drops the result from a previous visit and reconciles a new filter after its earlier read', async () => {
    let finish!: () => void
    vi.mocked(api.bulkWords).mockReturnValue(new Promise((resolve) => (finish = resolve)))
    const reads: ((rows: Word[]) => void)[] = []
    vi.mocked(api.listWords).mockImplementation((q) =>
      q
        ? new Promise((resolve) => reads.push(resolve))
        : Promise.resolve([word('1', 'cat'), word('2', 'dog')]),
    )
    renderPage()
    await enterSelection()
    fireEvent.click(checkbox('cat'))
    fireEvent.click(bulkButton('Исключить из обучения'))
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'cat' } })
    await waitFor(() => expect(reads).toHaveLength(1))
    expect(mode()).toBeDisabled()

    await act(async () => finish())
    await waitFor(() => expect(reads).toHaveLength(2))
    await act(async () => reads[1]([word('3', 'catfish')]))
    await enterSelection()
    expect(checkbox('catfish')).not.toBeChecked()
    await act(async () => reads[0]([word('1', 'cat')]))
    expect(screen.queryByRole('checkbox', { name: 'Выбрать «cat»' })).not.toBeInTheDocument()
    expect(screen.queryByText(/Обработано слов/)).not.toBeInTheDocument()
  })

  it('does not expose the prior owner selection or apply its late outcome to a different account', async () => {
    let finish!: () => void
    vi.mocked(api.bulkWords).mockReturnValue(new Promise((resolve) => (finish = resolve)))
    const { switchUser } = renderPage()
    await enterSelection()
    fireEvent.click(checkbox('cat'))
    fireEvent.click(bulkButton('В выученные'))
    await waitFor(() => expect(api.bulkWords).toHaveBeenCalledOnce())

    let resolve!: (rows: Word[]) => void
    vi.mocked(api.listWords).mockReturnValue(new Promise((done) => (resolve = done)))
    switchUser('bob')
    expect(screen.queryByText('cat')).not.toBeInTheDocument()
    expect(mode()).toHaveAttribute('aria-pressed', 'false')
    await act(async () => resolve([word('3', 'bird')]))
    await enterSelection()
    fireEvent.click(checkbox('bird'))
    await act(async () => finish())
    expect(checkbox('bird')).toBeChecked()
    expect(screen.queryByText(/Обработано слов/)).not.toBeInTheDocument()
    expect(api.listWords).toHaveBeenCalledTimes(2)
  })

  it('clears selection on filter changes and on a same-URL dictionary visit', async () => {
    renderDictionary('/?q=cat')
    await enterSelection()
    fireEvent.click(checkbox('cat'))
    fireEvent.change(screen.getByRole('combobox', { name: 'Обучение' }), {
      target: { value: 'all' },
    })
    expect(mode()).toHaveAttribute('aria-pressed', 'false')
    await enterSelection()
    expect(checkbox('cat')).not.toBeChecked()
    fireEvent.click(checkbox('cat'))
    await userEvent.click(screen.getByRole('link', { name: 'Словарь' }))
    expect(mode()).toHaveAttribute('aria-pressed', 'false')
    expect(params().get('training')).toBe('all')
    await enterSelection()
    expect(checkbox('cat')).not.toBeChecked()
  })
})

describe('сортировка словаря', () => {
  beforeEach(() => {
    localStorage.clear()
    vi.resetAllMocks()
    vi.mocked(api.listTags).mockResolvedValue([])
    vi.mocked(api.listWords).mockResolvedValue([word('1', 'cat'), word('2', 'dog')])
  })

  it('подставляет сохранённую фразу в обе внешние ссылки произношения', async () => {
    const phrase = "don't / café & #?"
    vi.mocked(api.listWords).mockResolvedValue([word('1', phrase)])
    renderPage('/?q=caf')

    await userEvent.click(await screen.findByLabelText(`Действия со словом «${phrase}»`))
    const external = within(screen.getByRole('group', { name: 'Произношение на сайтах' }))
    const cambridge = external.getByRole<HTMLAnchorElement>('link', {
      name: /Cambridge Dictionary/,
    })
    const youglish = external.getByRole<HTMLAnchorElement>('link', { name: /YouGlish/ })
    expect(external.queryByRole('button')).not.toBeInTheDocument()
    const edit = screen.getByRole('button', { name: `Изменить «${phrase}»` })
    expect(edit.compareDocumentPosition(cambridge) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    const cambridgeUrl = new URL(cambridge.href)
    const youglishUrl = new URL(youglish.href)
    expect(cambridgeUrl.origin + cambridgeUrl.pathname).toBe(
      'https://dictionary.cambridge.org/search/english/',
    )
    expect([...cambridgeUrl.searchParams]).toEqual([['q', phrase]])
    expect(youglishUrl.origin).toBe('https://youglish.com')
    const [, action, search, language, extra] = youglishUrl.pathname.split('/')
    expect([action, decodeURIComponent(search), language, extra]).toEqual([
      'pronounce',
      phrase,
      'english',
      undefined,
    ])
    for (const link of [cambridge, youglish]) {
      expect(link.target).toBe('_blank')
      expect(link.relList.contains('noopener')).toBe(true)
      expect(link.relList.contains('noreferrer')).toBe(true)
    }
    expect(youglishUrl.search + youglishUrl.hash).toBe('')
    expect(params().get('q')).toBe('caf')
  })

  it('показывает метку US только в редакторе и сохраняет её при правке заметки', async () => {
    const saved: Word = {
      ...word('1', 'book'),
      transcription: '/bʊk/',
      transcription_dialect: 'US',
    }
    const legacy: Word = { ...word('2', 'books'), transcription: '/bʊks/' }
    vi.mocked(api.listWords).mockResolvedValue([saved, legacy])
    vi.mocked(api.updateWord).mockResolvedValue({ ...saved, note: 'Новая заметка' })
    const user = userEvent.setup()
    renderPage()
    expect(await screen.findByText('/bʊk/')).toBeInTheDocument()
    expect(screen.queryByText(/US ·/)).not.toBeInTheDocument()
    expect(screen.getByText('/bʊks/')).toBeInTheDocument()
    await user.click(screen.getByLabelText('Действия со словом «book»'))
    await user.click(screen.getByRole('button', { name: 'Изменить «book»' }))
    expect(screen.getByTitle('американская транскрипция')).toHaveTextContent('US')
    await user.click(optionalWordSection('Заметка'))
    await user.type(screen.getByLabelText('Заметка'), 'Новая заметка')
    await user.click(screen.getByRole('button', { name: 'Сохранить' }))
    expect(api.updateWord).toHaveBeenCalledWith(
      '1',
      expect.objectContaining({
        transcription: '/bʊk/',
        transcription_dialect: 'US',
        note: 'Новая заметка',
      }),
      saved.edit_revision,
    )
    expect(await screen.findByText('/bʊk/')).toBeInTheDocument()
    expect(screen.queryByText(/US ·/)).not.toBeInTheDocument()
  })

  it('показывает сохранённые формы глагола и не сбрасывает прогресс при перестановке вариантов', async () => {
    const saved: Word = {
      ...word('1', 'be'),
      verb_forms: { past_simple: ['was', 'were'], past_participle: ['been'] },
    }
    const reordered = { past_simple: ['were', 'was'], past_participle: ['been'] }
    vi.mocked(api.listWords).mockResolvedValue([saved])
    vi.mocked(api.updateWord).mockResolvedValue({ ...saved, verb_forms: reordered })
    const user = userEvent.setup()
    renderPage()

    expect(await screen.findByText('be → was / were → been')).toBeVisible()
    await user.click(screen.getByLabelText('Действия со словом «be»'))
    await user.click(screen.getByRole('button', { name: 'Изменить «be»' }))
    const simple = screen.getByRole('textbox', { name: 'Past Simple' })
    expect(simple).toHaveValue('was\nwere')
    await user.clear(simple)
    await user.type(simple, 'were{Enter}was')
    await user.click(screen.getByRole('button', { name: 'Сохранить' }))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(api.updateWord).toHaveBeenCalledExactlyOnceWith(
      '1',
      expect.objectContaining({ verb_forms: reordered }),
      saved.edit_revision,
    )
  })

  it('uses the original dictionary revision after a list refresh and preserves the rejected draft', async () => {
    const user = userEvent.setup()
    const original = { ...word('1', 'book'), edit_revision: 7 }
    const current = {
      ...original,
      edit_revision: 8,
      tags: [{ id: 'new-tag', name: 'Новый тег' }],
    }
    vi.mocked(api.listWords).mockResolvedValue([original])
    vi.mocked(api.updateWord).mockRejectedValue(new ApiError(412, 'word_changed'))
    const { client } = renderPage()
    await user.click(await screen.findByLabelText('Действия со словом «book»'))
    await user.click(screen.getByRole('button', { name: 'Изменить «book»' }))
    await user.click(optionalWordSection('Заметка'))
    await user.type(screen.getByLabelText('Заметка'), 'Несохранённая заметка')
    vi.mocked(api.listWords).mockResolvedValue([current])
    await act(async () => client.invalidateQueries({ queryKey: ['words'] }))

    await user.click(screen.getByRole('button', { name: 'Сохранить' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Слово изменилось')
    expect(screen.getByLabelText('Заметка')).toHaveValue('Несохранённая заметка')
    expect(screen.getByLabelText('Заметка')).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Сохранить' })).toBeDisabled()
    fireEvent.submit(screen.getByRole('form', { name: 'Слово' }))
    expect(api.updateWord).toHaveBeenCalledExactlyOnceWith(
      '1',
      expect.objectContaining({ tags: [], note: 'Несохранённая заметка' }),
      7,
    )
    await user.click(screen.getByRole('button', { name: 'Отмена' }))
    expect(await screen.findByText('Новый тег')).toBeVisible()
  })

  it.each(['active', 'excluded', 'learned', 'all'] as const)(
    'counts the full server scope/OR-tag result for %s including words with both tags only once',
    async (training) => {
      vi.mocked(api.listTags).mockResolvedValue([
        { id: 'home', name: 'Дом' },
        { id: 'work', name: 'Работа' },
      ])
      const rows = [word('1', 'cat'), word('2', 'cats'), word('3', 'catfish')]
      rows[0].tags = [{ id: 'home', name: 'Дом' }]
      rows[1].tags = [{ id: 'work', name: 'Работа' }]
      rows[2].tags = [...rows[0].tags, ...rows[1].tags]
      vi.mocked(api.listWords).mockResolvedValue(rows)
      renderPage(`/?training=${training}&tag_id=work&tag_id=home`)
      await waitFor(() =>
        expect(screen.getByLabelText('Количество слов')).toHaveTextContent('Слов: 3'),
      )
      expect(api.listWords).toHaveBeenCalledWith('', 'created_desc', training, ['home', 'work'])
      const summary = screen.getByText('Фильтры').closest('summary')!
      expect(summary).not.toContainElement(screen.getByLabelText('Количество слов'))
      expect(summary.parentElement).not.toHaveAttribute('open')
      expect(screen.getAllByRole('listitem')).toHaveLength(3)
    },
  )

  it('shows zero and keeps the native summary focusable and keyboard-operable with long tags', async () => {
    const user = userEvent.setup()
    const longTag = 'ОченьДлинныйТег'.repeat(5)
    vi.mocked(api.listTags).mockResolvedValue([{ id: 'home', name: longTag }])
    vi.mocked(api.listWords).mockResolvedValue([])
    renderPage('/?q=nothing&tag_id=home')
    await waitFor(() =>
      expect(screen.getByLabelText('Количество слов')).toHaveTextContent('Слов: 0'),
    )
    const summary = screen.getByText('Фильтры').closest('summary')!
    expect(summary).toHaveTextContent('Фильтры')
    expect(summary).not.toHaveTextContent(longTag)
    expect(summary).not.toHaveAttribute('role')
    summary.focus()
    expect(summary).toHaveFocus()
    // jsdom does not implement summary's native keyboard activation.
    expect(fireEvent.keyDown(summary, { key: 'Enter' })).toBe(true)
    expect(fireEvent.keyDown(summary, { key: ' ' })).toBe(true)
    await user.click(summary)
    expect(summary.parentElement).toHaveAttribute('open')
    await user.click(summary)
    expect(summary.parentElement).not.toHaveAttribute('open')
  })

  it('hides the count on the urgent search commit and placeholder results, ignoring late responses', async () => {
    const pending = new Map<string, (rows: Word[]) => void>()
    vi.mocked(api.listWords).mockImplementation((q) =>
      q
        ? new Promise((resolve) => {
            pending.set(q, resolve)
          })
        : Promise.resolve([word('1', 'cat'), word('2', 'dog')]),
    )
    const frames: { search: string; count: string; calls: number }[] = []
    renderPage('/', 'alice', () => {
      const input = document.querySelector<HTMLInputElement>('input[type="search"]')
      const count = document.querySelector('[aria-label="Количество слов"]')
      if (input && count)
        frames.push({
          search: input.value,
          count: count.textContent ?? '',
          calls: vi.mocked(api.listWords).mock.calls.length,
        })
    })
    await waitFor(() =>
      expect(screen.getByLabelText('Количество слов')).toHaveTextContent('Слов: 2'),
    )
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'cat' } })
    expect(frames.find((frame) => frame.search === 'cat')).toMatchObject({
      count: 'Слов: …',
      calls: 1,
    })
    expect(screen.getByText('dog')).toBeInTheDocument()
    expect(screen.getByLabelText('Количество слов')).toHaveTextContent('Слов: …')
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'nothing' } })
    await act(async () => pending.get('nothing')!([]))
    await waitFor(() =>
      expect(screen.getByLabelText('Количество слов')).toHaveTextContent('Слов: 0'),
    )
    await act(async () => pending.get('cat')!([word('1', 'cat')]))
    expect(screen.getByLabelText('Количество слов')).toHaveTextContent('Слов: 0')
  })

  it('does not invent zero during initial loading or error', async () => {
    let reject!: (error: Error) => void
    vi.mocked(api.listWords).mockReturnValue(
      new Promise((_, fail) => {
        reject = fail
      }),
    )
    renderPage()
    expect(screen.getByLabelText('Количество слов')).toHaveTextContent('Слов: …')
    await act(async () => reject(new TypeError('offline')))
    await waitFor(() =>
      expect(screen.getByLabelText('Количество слов')).toHaveTextContent('Слов: —'),
    )
    expect(screen.getByRole('alert')).toHaveTextContent('Нет связи')
  })

  it('updates the count when training scope changes while keeping OR tags', async () => {
    const user = userEvent.setup()
    const rows = [word('1', 'cat'), word('2', 'cats'), word('3', 'catfish')]
    vi.mocked(api.listWords).mockImplementation(async (_q, _sort, training) =>
      training === 'all' ? rows : training === 'learned' ? rows.slice(0, 1) : [],
    )
    renderPage('/?training=all&tag_id=home&tag_id=work')
    await waitFor(() =>
      expect(screen.getByLabelText('Количество слов')).toHaveTextContent('Слов: 3'),
    )
    await user.selectOptions(screen.getByRole('combobox', { name: 'Обучение' }), 'learned')
    await waitFor(() =>
      expect(screen.getByLabelText('Количество слов')).toHaveTextContent('Слов: 1'),
    )
    await user.selectOptions(screen.getByRole('combobox', { name: 'Обучение' }), 'excluded')
    await waitFor(() =>
      expect(screen.getByLabelText('Количество слов')).toHaveTextContent('Слов: 0'),
    )
    expect(api.listWords).toHaveBeenLastCalledWith('', 'created_desc', 'excluded', ['home', 'work'])
  })

  it('hides cached count during a same-key refetch and after its failure, then restores on recovery', async () => {
    const { client } = renderPage()
    await waitFor(() =>
      expect(screen.getByLabelText('Количество слов')).toHaveTextContent('Слов: 2'),
    )
    let reject!: (error: Error) => void
    vi.mocked(api.listWords).mockReturnValue(
      new Promise((_, fail) => {
        reject = fail
      }),
    )
    act(() => {
      void client.invalidateQueries({ queryKey: ['words'] })
    })
    await waitFor(() =>
      expect(screen.getByLabelText('Количество слов')).toHaveTextContent('Слов: …'),
    )
    expect(screen.getByText('cat')).toBeInTheDocument()
    await act(async () => reject(new TypeError('offline')))
    expect(screen.getByText('cat')).toBeInTheDocument()
    await waitFor(() =>
      expect(screen.getByLabelText('Количество слов')).toHaveTextContent('Слов: —'),
    )
    vi.mocked(api.listWords).mockResolvedValue([word('1', 'cat')])
    await act(async () => {
      await client.invalidateQueries({ queryKey: ['words'] })
    })
    await waitFor(() =>
      expect(screen.getByLabelText('Количество слов')).toHaveTextContent('Слов: 1'),
    )
  })

  it.each(['create', 'edit', 'delete', 'learned', 'exclude'] as const)(
    'refreshes the filtered count after %s and hides it while the invalidated list loads',
    async (action) => {
      const user = userEvent.setup()
      const tagged = { ...word('1', 'cat'), tags: [{ id: 'home', name: 'Дом' }] }
      vi.mocked(api.listTags).mockResolvedValue(tagged.tags)
      let changed = false
      let resolve!: (rows: Word[]) => void
      vi.mocked(api.listWords).mockImplementation((_q, _sort, _training, ids) => {
        if (!ids?.length) return Promise.resolve([])
        return changed
          ? new Promise((done) => {
              resolve = done
            })
          : Promise.resolve([tagged])
      })
      const change = async () => {
        changed = true
        return tagged
      }
      vi.mocked(api.createWord).mockImplementation(change)
      vi.mocked(api.updateWord).mockImplementation(change)
      vi.mocked(api.deleteWord).mockImplementation(async () => {
        changed = true
      })
      vi.mocked(api.setWordLearned).mockImplementation(change)
      vi.mocked(api.setWordTraining).mockImplementation(change)
      renderPage('/?training=active&tag_id=home')
      await waitFor(() =>
        expect(screen.getByLabelText('Количество слов')).toHaveTextContent('Слов: 1'),
      )
      if (action === 'create') {
        await user.click(screen.getByRole('button', { name: 'Добавить слово' }))
        await user.type(screen.getByLabelText('Слово или выражение (EN)'), 'cats')
        await user.type(screen.getByLabelText('Переводы — по одному в строке'), 'кошки')
        await user.click(optionalWordSection(/^Теги/))
        await user.selectOptions(
          screen.getByRole('combobox', { name: 'Выбрать существующий тег' }),
          'Дом',
        )
        await user.click(screen.getByRole('button', { name: 'Сохранить слово' }))
      } else if (action === 'edit') {
        await user.click(screen.getByRole('button', { name: 'Изменить «cat»' }))
        await user.click(optionalWordSection(/^Теги/))
        await user.click(screen.getByRole('button', { name: 'Снять тег «Дом»' }))
        await user.click(screen.getByRole('button', { name: 'Сохранить' }))
      } else {
        const names = {
          delete: 'Удалить «cat»',
          learned: 'Отметить «cat» как выученное',
          exclude: 'Исключить из обучения «cat»',
        }
        await user.click(screen.getByRole('button', { name: names[action] }))
        if (action === 'delete') await acceptDialog('Удалить')
      }
      await waitFor(() =>
        expect(screen.getByLabelText('Количество слов')).toHaveTextContent('Слов: …'),
      )
      expect(api.listWords).toHaveBeenLastCalledWith('', 'created_desc', 'active', ['home'])
      await act(async () => resolve(action === 'create' ? [tagged, word('2', 'cats')] : []))
      await waitFor(() =>
        expect(screen.getByLabelText('Количество слов')).toHaveTextContent(
          action === 'create' ? 'Слов: 2' : 'Слов: 0',
        ),
      )
    },
  )

  it('keeps a paused offline edit from becoming a new word after cancel', async () => {
    vi.mocked(api.listWords).mockResolvedValue([word('1', 'cat')])
    vi.mocked(api.updateWord).mockResolvedValue(word('1', 'cat'))
    const user = userEvent.setup()
    renderPage()
    await user.click(await screen.findByLabelText('Действия со словом «cat»'))
    await user.click(screen.getByRole('button', { name: 'Изменить «cat»' }))
    try {
      act(() => onlineManager.setOnline(false))
      await user.click(screen.getByRole('button', { name: 'Сохранить' }))
      await user.click(screen.getByRole('button', { name: 'Отмена' }))
      expect(screen.getByRole('heading', { name: 'Словарь' })).toBeInTheDocument()
      await act(async () => {
        onlineManager.setOnline(true)
      })
      await waitFor(() => expect(api.updateWord).toHaveBeenCalledWith('1', expect.any(Object), 1))
      expect(api.createWord).not.toHaveBeenCalled()
    } finally {
      act(() => onlineManager.setOnline(true))
    }
  })

  it('does not present a cached count as current while an offline refetch is paused', async () => {
    const { client } = renderPage()
    await waitFor(() =>
      expect(screen.getByLabelText('Количество слов')).toHaveTextContent('Слов: 2'),
    )
    try {
      act(() => onlineManager.setOnline(false))
      act(() => {
        void client.invalidateQueries({ queryKey: ['words'] })
      })
      await waitFor(() =>
        expect(screen.getByLabelText('Количество слов')).toHaveTextContent('Слов: …'),
      )
      expect(api.listWords).toHaveBeenCalledOnce()
    } finally {
      act(() => onlineManager.setOnline(true))
    }
    await waitFor(() =>
      expect(screen.getByLabelText('Количество слов')).toHaveTextContent('Слов: 2'),
    )
  })

  it.each([
    ['Lexicona', 'new', '/'],
    ['Lexicona', 'edit', '/?q=cat&sort=progress_desc&training=all&tag_id=home&tag_id=work'],
    ['Словарь', 'new', '/?q=cat&sort=progress_desc&training=all&tag_id=home&tag_id=work'],
    ['Словарь', 'edit', '/'],
  ])('%s возвращает из формы %s на список по тому же URL %s', async (link, kind, url) => {
    vi.mocked(api.listTags).mockResolvedValue([
      { id: 'home', name: 'Дом' },
      { id: 'work', name: 'Работа' },
    ])
    const user = userEvent.setup()
    renderDictionary(url)
    await screen.findByText('cat')
    if (kind === 'edit') {
      await user.click(screen.getByLabelText('Действия со словом «cat»'))
      await user.click(screen.getByRole('button', { name: 'Изменить «cat»' }))
    } else {
      await user.click(screen.getByRole('button', { name: 'Добавить слово' }))
    }
    const headword = screen.getByRole('textbox', { name: /Слово или выражение/ })
    await user.clear(headword)
    await user.type(headword, 'unsaved draft')
    const returnLink = screen.getByRole('link', { name: link })
    expect(returnLink).toHaveAttribute('href', url)
    await user.click(returnLink)
    expect(dialog()).toHaveTextContent('Несохранённые изменения будут потеряны.')
    await acceptDialog('Продолжить')
    expect(await screen.findByRole('heading', { name: 'Словарь' })).toBeInTheDocument()
    expect(screen.queryByRole('textbox', { name: /Слово или выражение/ })).not.toBeInTheDocument()
    expect(params().toString()).toBe(url.split('?')[1] ?? '')
    expect(api.createWord).not.toHaveBeenCalled()
    expect(api.updateWord).not.toHaveBeenCalled()
    if (url !== '/') {
      expect(screen.getByRole('searchbox', { name: 'Поиск' })).toHaveValue('cat')
      expect(screen.getByRole('combobox', { name: 'Сортировка' })).toHaveValue('progress_desc')
      expect(screen.getByRole('combobox', { name: 'Обучение' })).toHaveValue('all')
      expect(screen.getByRole('checkbox', { name: 'Дом' })).toBeChecked()
      expect(screen.getByRole('checkbox', { name: 'Работа' })).toBeChecked()
    }
    // Repeated visits must not resurrect or retain the abandoned draft.
    await user.click(screen.getByRole('button', { name: 'Добавить слово' }))
    expect(screen.getByRole('textbox', { name: /Слово или выражение/ })).toHaveValue('')
    await user.click(screen.getByRole('link', { name: link }))
    expect(screen.getByRole('heading', { name: 'Словарь' })).toBeInTheDocument()
  })

  it.each(['Lexicona', 'Словарь'])('%s возвращает на список клавишей Enter', async (name) => {
    const user = userEvent.setup()
    renderDictionary()
    await user.click(screen.getByRole('button', { name: 'Добавить слово' }))
    const link = screen.getByRole('link', { name })
    link.focus()
    expect(link).toHaveFocus()
    await user.keyboard('{Enter}')
    expect(screen.getByRole('heading', { name: 'Словарь' })).toBeInTheDocument()
    expect(api.createWord).not.toHaveBeenCalled()
  })

  it.each(['Lexicona', 'Словарь'])('%s сохраняет нативные modified clicks', async (name) => {
    const user = userEvent.setup()
    renderDictionary('/?q=cat')
    await user.click(screen.getByRole('button', { name: 'Добавить слово' }))
    const link = screen.getByRole('link', { name })
    expect(link).toHaveAttribute('href', '/?q=cat')
    // Observe the router's decision, then suppress jsdom's unsupported document navigation.
    const nativeClick = vi.fn((event: MouseEvent) => {
      expect(event.defaultPrevented).toBe(false)
      event.preventDefault()
    })
    document.addEventListener('click', nativeClick)
    try {
      for (const modifier of ['ctrlKey', 'metaKey', 'shiftKey', 'altKey']) {
        fireEvent.click(link, { [modifier]: true })
        expect(screen.getByRole('heading', { name: 'Добавить слово' })).toBeInTheDocument()
      }
      fireEvent.click(link, { button: 1 })
      expect(nativeClick).toHaveBeenCalledTimes(5)
      expect(screen.getByRole('heading', { name: 'Добавить слово' })).toBeInTheDocument()
    } finally {
      document.removeEventListener('click', nativeClick)
    }
    expect(api.createWord).not.toHaveBeenCalled()
    expect(api.updateWord).not.toHaveBeenCalled()
  })

  it.each(['Lexicona', 'Словарь'])('%s открывает словарь из другого раздела', async (name) => {
    const user = userEvent.setup()
    renderDictionary('/training?unrelated=value')
    expect(screen.getByRole('heading', { name: 'Тренировка' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name })).toHaveAttribute('href', '/')
    await user.click(screen.getByRole('link', { name }))
    expect(await screen.findByText('cat')).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Словарь' })).toBeInTheDocument()
    expect(params().toString()).toBe('')
    await user.click(screen.getByRole('link', { name: 'Тренировка' }))
    expect(screen.getByRole('heading', { name: 'Тренировка' })).toBeInTheDocument()
  })

  it.each(['loading', 'error'])(
    'возврат из формы не зависит от загрузки слов: %s',
    async (state) => {
      if (state === 'loading') vi.mocked(api.listWords).mockReturnValue(new Promise(() => {}))
      else vi.mocked(api.listWords).mockRejectedValue(new Error('Список недоступен'))
      const user = userEvent.setup()
      renderDictionary()
      if (state === 'error') await screen.findByRole('alert')
      await user.click(screen.getByRole('button', { name: 'Добавить слово' }))
      await user.click(screen.getByRole('link', { name: 'Lexicona' }))
      expect(screen.getByRole('heading', { name: 'Словарь' })).toBeInTheDocument()
      expect(screen.getByRole(state === 'loading' ? 'status' : 'alert')).toBeInTheDocument()
      expect(api.createWord).not.toHaveBeenCalled()
    },
  )

  it('раскрывает фильтры и действия, сохраняя видимую сводку', async () => {
    vi.mocked(api.listTags).mockResolvedValue([{ id: 'home', name: 'Дом' }])
    const user = userEvent.setup()
    renderPage('/?sort=progress_desc&training=all&tag_id=home')
    await screen.findByText('cat')
    const filters = screen.getByText('Фильтры').closest('summary')!
    const filterDetails = filters.parentElement!
    expect(filterDetails).not.toHaveAttribute('open')
    expect(filters).toHaveTextContent('Фильтры')
    expect(filters).not.toHaveTextContent('Прогресс ↓')
    expect(filters).not.toHaveTextContent('Все слова')
    expect(filters).not.toHaveTextContent('Дом')
    await user.click(filters)
    expect(filterDetails).toHaveAttribute('open')
    await user.selectOptions(screen.getByRole('combobox', { name: 'Обучение' }), 'excluded')
    await user.click(filters)
    expect(filterDetails).not.toHaveAttribute('open')
    expect(filters).not.toHaveTextContent('Исключённые')
    expect(params().get('training')).toBe('excluded')

    const actions = screen.getByLabelText('Действия со словом «cat»')
    expect(actions.parentElement).not.toHaveAttribute('open')
    await user.click(actions)
    expect(actions.parentElement).toHaveAttribute('open')
    expect(screen.getByRole('button', { name: 'Изменить «cat»' })).toHaveTextContent('Изменить')
  })

  it('читает начальные q и sort из URL и меняет только выбранный параметр', async () => {
    const user = userEvent.setup()
    renderPage('/?q=cat&sort=progress_asc')
    expect(await screen.findByText('cat')).toBeInTheDocument()
    expect(screen.getByRole('searchbox', { name: 'Поиск' })).toHaveValue('cat')
    const select = screen.getByRole('combobox', { name: 'Сортировка' })
    expect(select).toHaveValue('progress_asc')
    expect(api.listWords).toHaveBeenCalledWith('cat', 'progress_asc', 'all', [])
    await user.selectOptions(select, 'headword_desc')
    expect(params().get('q')).toBe('cat')
    expect(params().get('sort')).toBe('headword_desc')
    await waitFor(() =>
      expect(api.listWords).toHaveBeenCalledWith('cat', 'headword_desc', 'all', []),
    )
    await user.clear(screen.getByRole('searchbox', { name: 'Поиск' }))
    await user.type(screen.getByRole('searchbox', { name: 'Поиск' }), 'dog')
    expect(params().get('q')).toBe('dog')
    expect(params().get('sort')).toBe('headword_desc')
    await waitFor(() =>
      expect(api.listWords).toHaveBeenCalledWith('dog', 'headword_desc', 'all', []),
    )
  })

  it('восстанавливает поиск и сортировку при переходах назад и вперёд', async () => {
    const user = userEvent.setup()
    renderPage('/?q=cat&sort=progress_asc')
    await screen.findByText('cat')
    const select = screen.getByRole('combobox', { name: 'Сортировка' })
    await user.selectOptions(select, 'created_asc')
    await user.selectOptions(select, 'headword_asc')
    expect(params().get('q')).toBe('cat')
    await user.click(screen.getByRole('button', { name: 'Назад' }))
    expect(select).toHaveValue('created_asc')
    expect(screen.getByRole('searchbox', { name: 'Поиск' })).toHaveValue('cat')
    await waitFor(() => expect(api.listWords).toHaveBeenCalledWith('cat', 'created_asc', 'all', []))
    await user.click(screen.getByRole('button', { name: 'Вперёд' }))
    expect(select).toHaveValue('headword_asc')
    expect(params().get('q')).toBe('cat')
  })

  it('восстанавливает изменённый поиск в истории, не теряя сортировку', async () => {
    const user = userEvent.setup()
    renderPage('/?q=cat&sort=progress_asc')
    await screen.findByText('cat')
    const input = screen.getByRole('searchbox', { name: 'Поиск' })
    await user.type(input, 's')
    expect(input).toHaveValue('cats')
    await user.click(screen.getByRole('button', { name: 'Назад' }))
    expect(input).toHaveValue('cat')
    expect(screen.getByRole('combobox', { name: 'Сортировка' })).toHaveValue('progress_asc')
    await user.click(screen.getByRole('button', { name: 'Вперёд' }))
    expect(input).toHaveValue('cats')
    expect(params().get('sort')).toBe('progress_asc')
  })

  it('сохраняет сортировку, обучение и теги этого аккаунта после выхода', async () => {
    vi.mocked(api.listTags).mockResolvedValue([
      { id: 'home', name: 'Дом' },
      { id: 'work', name: 'Работа' },
    ])
    const user = userEvent.setup()
    const first = renderPage('/?q=cat')
    await screen.findByText('cat')
    await user.selectOptions(screen.getByRole('combobox', { name: 'Сортировка' }), 'progress_desc')
    await user.selectOptions(screen.getByRole('combobox', { name: 'Обучение' }), 'excluded')
    await user.click(await screen.findByRole('checkbox', { name: 'Дом' }))
    expect(params().get('q')).toBe('cat')
    first.unmount()

    const restored = renderPage('/')
    expect(screen.getByRole('searchbox', { name: 'Поиск' })).toHaveValue('')
    expect(screen.getByRole('combobox', { name: 'Сортировка' })).toHaveValue('progress_desc')
    expect(screen.getByRole('combobox', { name: 'Обучение' })).toHaveValue('excluded')
    expect(await screen.findByRole('checkbox', { name: 'Дом' })).toBeChecked()
    await waitFor(() => expect(params().get('sort')).toBe('progress_desc'))
    expect(params().get('training')).toBe('excluded')
    expect(params().getAll('tag_id')).toEqual(['home'])
    expect(params().has('q')).toBe(false)
    expect(JSON.parse(localStorage.getItem('lexicona:words:v1:alice')!).tagIds).toEqual(['home'])
    restored.unmount()

    renderPage('/', 'bob')
    expect(screen.getByRole('combobox', { name: 'Сортировка' })).toHaveValue('created_desc')
    expect(screen.getByRole('combobox', { name: 'Обучение' })).toHaveValue('active')
    expect(await screen.findByRole('checkbox', { name: 'Дом' })).not.toBeChecked()
  })

  it('испорченное сохранение фильтров не подменяет адрес', async () => {
    localStorage.setItem('lexicona:words:v1:alice', '{broken')
    renderPage('/?q=cat')
    expect(await screen.findByText('cat')).toBeInTheDocument()
    expect(screen.getByRole('combobox', { name: 'Сортировка' })).toHaveValue('created_desc')
    expect(screen.getByRole('combobox', { name: 'Обучение' })).toHaveValue('active')
    expect(params().toString()).toBe('q=cat')
  })

  it('выбор значений по умолчанию не возвращает прежнее сохранение', async () => {
    localStorage.setItem(
      'lexicona:words:v1:alice',
      JSON.stringify({
        version: 1,
        sort: 'progress_desc',
        training: 'excluded',
        tagIds: ['home'],
      }),
    )
    vi.mocked(api.listTags).mockResolvedValue([{ id: 'home', name: 'Дом' }])
    const user = userEvent.setup()
    const first = renderPage('/')
    expect(await screen.findByRole('checkbox', { name: 'Дом' })).toBeChecked()
    await user.selectOptions(screen.getByRole('combobox', { name: 'Сортировка' }), 'created_desc')
    await user.selectOptions(screen.getByRole('combobox', { name: 'Обучение' }), 'active')
    await user.click(screen.getByRole('button', { name: 'Снять фильтр тегов' }))
    await waitFor(() => expect(params().toString()).toBe(''))
    first.unmount()

    renderPage('/')
    expect(screen.getByRole('combobox', { name: 'Сортировка' })).toHaveValue('created_desc')
    expect(screen.getByRole('combobox', { name: 'Обучение' })).toHaveValue('active')
    expect(await screen.findByRole('checkbox', { name: 'Дом' })).not.toBeChecked()
    expect(params().toString()).toBe('')
  })

  it('шаг назад показывает прежний вид и запоминает его', async () => {
    const user = userEvent.setup()
    renderPage('/')
    await user.selectOptions(screen.getByRole('combobox', { name: 'Сортировка' }), 'progress_desc')
    await waitFor(() => expect(params().get('sort')).toBe('progress_desc'))
    await user.click(screen.getByRole('button', { name: 'Назад' }))
    expect(screen.getByRole('combobox', { name: 'Сортировка' })).toHaveValue('created_desc')
    await waitFor(() => expect(params().has('sort')).toBe(false))
    expect(JSON.parse(localStorage.getItem('lexicona:words:v1:alice')!).sort).toBe('created_desc')
  })

  it('при неизвестной сортировке использует безопасный default и позволяет выбрать все шесть', async () => {
    const user = userEvent.setup()
    renderPage('/?q=cat&sort=malicious')
    expect(await screen.findByText('cat')).toBeInTheDocument()
    const select = screen.getByRole('combobox', { name: 'Сортировка' })
    expect(select).toHaveValue('created_desc')
    expect(api.listWords).toHaveBeenCalledWith('cat', 'created_desc', 'all', [])
    expect(within(select).getAllByRole('option')).toHaveLength(6)
    for (const value of [
      'created_asc',
      'headword_asc',
      'headword_desc',
      'progress_asc',
      'progress_desc',
      'created_desc',
    ]) {
      await user.selectOptions(select, value)
      await waitFor(() => expect(api.listWords).toHaveBeenCalledWith('cat', value, 'all', []))
      expect(params().get('q')).toBe('cat')
    }
    expect(params().has('sort')).toBe(false)
  })

  it('показывает прежний список до завершения обновления сортировки', async () => {
    let resolve!: (words: Word[]) => void
    vi.mocked(api.listWords).mockImplementation((_q, sort) =>
      sort === 'created_asc'
        ? new Promise((r) => {
            resolve = r
          })
        : Promise.resolve([word('1', 'cat'), word('2', 'dog')]),
    )
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('cat')
    await user.selectOptions(screen.getByRole('combobox', { name: 'Сортировка' }), 'created_asc')
    expect(await screen.findByRole('status')).toHaveTextContent('Обновляем список')
    expect(screen.getByText('cat')).toBeInTheDocument()
    expect(screen.getByLabelText('Количество слов')).toHaveTextContent('Слов: …')
    await act(async () => resolve([word('2', 'dog'), word('1', 'cat')]))
    await waitFor(() => expect(screen.queryByRole('status')).not.toBeInTheDocument())
    expect(
      screen.getAllByRole('listitem').map((item) => within(item).getByRole('strong').textContent),
    ).toEqual(['dog', 'cat'])
    expect(screen.getByLabelText('Количество слов')).toHaveTextContent('Слов: 2')
  })

  it('поздний ответ прежней сортировки не заменяет новый список', async () => {
    let resolveOld!: (words: Word[]) => void
    vi.mocked(api.listWords).mockImplementation((_q, sort) =>
      sort === 'created_desc'
        ? new Promise((resolve) => {
            resolveOld = resolve
          })
        : Promise.resolve([word('2', 'dog')]),
    )
    const user = userEvent.setup()
    renderPage('/?q=pet')
    await waitFor(() =>
      expect(api.listWords).toHaveBeenCalledWith('pet', 'created_desc', 'all', []),
    )
    await user.selectOptions(screen.getByRole('combobox', { name: 'Сортировка' }), 'created_asc')
    expect(await screen.findByText('dog')).toBeInTheDocument()
    await act(async () => resolveOld([word('1', 'cat')]))
    expect(screen.getByText('dog')).toBeInTheDocument()
    expect(screen.queryByText('cat')).not.toBeInTheDocument()
    expect(screen.getByRole('combobox', { name: 'Сортировка' })).toHaveValue('created_asc')
  })

  it('сохраняет сообщения для пустой выдачи и ошибки загрузки', async () => {
    vi.mocked(api.listWords)
      .mockRejectedValueOnce(new TypeError('offline'))
      .mockResolvedValueOnce([])
    const user = userEvent.setup()
    renderPage('/?q=cat')
    expect(await screen.findByRole('alert')).toHaveTextContent('Нет связи с сервером')
    await user.selectOptions(screen.getByRole('combobox', { name: 'Сортировка' }), 'progress_desc')
    expect(await screen.findByText('Ничего не найдено.')).toBeInTheDocument()
  })

  it('фильтрует active/excluded/all, сохраняет sort и восстанавливает URL', async () => {
    const user = userEvent.setup()
    renderPage('/?sort=progress_desc&training=invalid')
    await screen.findByText('cat')
    const filter = screen.getByRole('combobox', { name: 'Обучение' })
    expect(filter).toHaveValue('active')
    expect(api.listWords).toHaveBeenCalledWith('', 'progress_desc', 'active', [])
    await user.selectOptions(filter, 'excluded')
    expect(params().get('sort')).toBe('progress_desc')
    expect(params().get('training')).toBe('excluded')
    await waitFor(() =>
      expect(api.listWords).toHaveBeenCalledWith('', 'progress_desc', 'excluded', []),
    )
    await user.selectOptions(filter, 'all')
    await waitFor(() => expect(api.listWords).toHaveBeenCalledWith('', 'progress_desc', 'all', []))
    await user.click(screen.getByRole('button', { name: 'Назад' }))
    expect(filter).toHaveValue('excluded')
    await user.click(screen.getByRole('button', { name: 'Вперёд' }))
    expect(filter).toHaveValue('all')
    await user.selectOptions(filter, 'active')
    expect(params().has('training')).toBe(false)
  })

  it('ищет по всему словарю при закрытых фильтрах и возвращает фильтрацию после очистки', async () => {
    const tag = { id: 'home', name: 'Дом' }
    const excluded = { ...word('2', 'dog'), is_excluded: true }
    const learned = { ...word('3', 'dogs'), is_learned: true }
    vi.mocked(api.listTags).mockResolvedValue([tag])
    vi.mocked(api.listWords)
      .mockResolvedValueOnce([{ ...word('1', 'cat'), tags: [tag] }])
      .mockResolvedValueOnce([excluded, learned])
    renderPage('/?sort=headword_asc&training=active&tag_id=home')
    expect(await screen.findByText('cat')).toBeVisible()
    const filters = screen.getByText('Фильтры').closest('details')
    expect(filters).not.toHaveAttribute('open')
    const search = screen.getByRole('searchbox')
    fireEvent.change(search, { target: { value: ' dog ' } })
    expect(await screen.findByText('dog')).toBeVisible()
    expect(screen.getByText('dogs')).toBeVisible()
    expect(screen.queryByText('cat')).not.toBeInTheDocument()
    expect(api.listWords).toHaveBeenLastCalledWith('dog', 'headword_asc', 'all', [])
    expect(filters).not.toHaveAttribute('open')
    expect(params().get('training')).toBe('active')
    expect(params().getAll('tag_id')).toEqual(['home'])

    vi.mocked(api.listWords).mockResolvedValueOnce([{ ...word('1', 'cat'), tags: [tag] }])
    fireEvent.change(search, { target: { value: '   ' } })
    await waitFor(() =>
      expect(api.listWords).toHaveBeenLastCalledWith('', 'headword_asc', 'active', ['home']),
    )
    expect(await screen.findByText('cat')).toBeVisible()
    expect(screen.queryByText('dog')).not.toBeInTheDocument()
  })

  it('показывает и запоминает слова, отмеченные как выученные', async () => {
    vi.mocked(api.listWords).mockResolvedValue([])
    const user = userEvent.setup()
    const first = renderPage('/')
    await user.selectOptions(screen.getByRole('combobox', { name: 'Обучение' }), 'learned')
    expect(await screen.findByText('Нет выученных слов.')).toBeInTheDocument()
    await waitFor(() =>
      expect(api.listWords).toHaveBeenCalledWith('', 'created_desc', 'learned', []),
    )
    expect(params().get('training')).toBe('learned')
    first.unmount()

    renderPage('/')
    expect(screen.getByRole('combobox', { name: 'Обучение' })).toHaveValue('learned')
  })

  it('игнорирует неизвестный фильтр обучения в сохранении', async () => {
    localStorage.setItem(
      'lexicona:words:v1:alice',
      JSON.stringify({ version: 1, sort: 'created_desc', training: 'mastered', tagIds: [] }),
    )
    renderPage('/')
    expect(await screen.findByText('cat')).toBeInTheDocument()
    expect(screen.getByRole('combobox', { name: 'Обучение' })).toHaveValue('active')
    expect(params().has('training')).toBe(false)
  })

  it('прячет выученное слово из списка «В обучении» и снимает отметку', async () => {
    let learned = false
    vi.mocked(api.listWords).mockImplementation(async (_q, _sort, training = 'active') => {
      const row = { ...word('1', 'cat'), progress: 36, is_learned: learned }
      if (training === 'active' && learned) return []
      if (training === 'learned' && !learned) return []
      return [row]
    })
    vi.mocked(api.setWordLearned).mockImplementation(async (_id, isLearned) => {
      learned = isLearned
      return { ...word('1', 'cat'), progress: 36, is_learned: isLearned }
    })
    const user = userEvent.setup()
    renderPage('/')
    await screen.findByText('cat')
    expect(screen.getByText('36%')).toBeInTheDocument()
    const mark = screen.getByRole('button', { name: 'Отметить «cat» как выученное' })
    expect(mark).toHaveAttribute('aria-pressed', 'false')
    expect(mark).toHaveTextContent('✓')
    expect(mark.parentElement).toContainElement(
      screen.getByRole('button', { name: 'Исключить из обучения «cat»' }),
    )
    await user.click(mark)
    await waitFor(() => expect(screen.queryByText('cat')).not.toBeInTheDocument())
    expect(
      screen.getByText('Нет слов в обучении. Добавьте слово или верните исключённые.'),
    ).toBeInTheDocument()
    expect(api.setWordLearned).toHaveBeenCalledWith('1', true)

    await user.selectOptions(screen.getByRole('combobox', { name: 'Обучение' }), 'learned')
    const clear = await screen.findByRole('button', { name: 'Снять отметку «выучено» с «cat»' })
    expect(clear).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByText('36%')).toBeInTheDocument()
    await user.click(clear)
    await waitFor(() => expect(screen.queryByText('cat')).not.toBeInTheDocument())
    expect(api.setWordLearned).toHaveBeenLastCalledWith('1', false)
    expect(screen.getByText('Нет выученных слов.')).toBeInTheDocument()
  })

  it('исключает и возвращает слово без сброса прогресса; ошибка допускает повтор', async () => {
    let excluded = false
    let finish!: (value: Word) => void
    vi.mocked(api.listWords).mockImplementation(async () => [
      { ...word('1', 'cat'), progress: 158, is_excluded: excluded },
    ])
    vi.mocked(api.setWordTraining)
      .mockRejectedValueOnce(new TypeError('offline'))
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve
          }),
      )
      .mockImplementationOnce(async () => {
        excluded = false
        return { ...word('1', 'cat'), progress: 158, is_excluded: false }
      })
    const user = userEvent.setup()
    renderPage('/?training=all')
    await screen.findByText('cat')
    const row = screen.getByText('cat').closest('li')!
    expect(within(row).queryByText('В обучении')).not.toBeInTheDocument()
    const action = within(row).getByRole('button', { name: 'Исключить из обучения «cat»' })
    expect(action.parentElement).toContainElement(
      within(row).getByRole('button', { name: 'Изменить «cat»' }),
    )
    expect(action.parentElement).toContainElement(
      within(row).getByRole('button', { name: 'Удалить «cat»' }),
    )
    expect(action).toHaveAttribute('title', 'Исключить из обучения')
    expect(within(row).getByRole('button', { name: 'Изменить «cat»' })).toHaveAttribute(
      'title',
      'Изменить',
    )
    expect(within(row).getByRole('button', { name: 'Удалить «cat»' })).toHaveAttribute(
      'title',
      'Удалить',
    )
    expect(within(row).getByText('Отметить выученным')).toBeInTheDocument()
    expect(within(row).getByText('Исключить')).toBeInTheDocument()
    expect(within(row).getByText('Изменить')).toBeInTheDocument()
    expect(within(row).getByText('Удалить')).toBeInTheDocument()
    expect(screen.getByText('100%')).toBeInTheDocument()
    const bar = screen.getByRole('progressbar', { name: 'Прогресс' })
    expect(bar).toHaveAttribute('aria-valuenow', '100')
    expect(bar).toHaveAttribute('aria-valuetext', '158%')
    expect(bar.firstElementChild).toHaveStyle({ width: '100%' })
    await user.click(action)
    expect(await screen.findByRole('alert')).toHaveTextContent('Нет связи с сервером')
    await user.click(screen.getByRole('button', { name: 'Исключить из обучения «cat»' }))
    expect(screen.getByRole('button', { name: 'Исключить из обучения «cat»' })).toBeDisabled()
    excluded = true
    await act(async () => finish({ ...word('1', 'cat'), progress: 158, is_excluded: true }))
    const restore = await screen.findByRole('button', { name: 'Вернуть в обучение «cat»' })
    expect(restore).toHaveAttribute('title', 'Вернуть в обучение')
    expect(screen.getByText('Исключено из обучения')).toBeInTheDocument()
    expect(screen.getByText('100%')).toBeInTheDocument()
    await user.click(restore)
    expect(
      await screen.findByRole('button', { name: 'Исключить из обучения «cat»' }),
    ).toBeInTheDocument()
    expect(api.setWordTraining).toHaveBeenNthCalledWith(2, '1', true)
    expect(api.setWordTraining).toHaveBeenNthCalledWith(3, '1', false)
  })

  it('возвращает прокрутку к началу при открытии и закрытии редактора', async () => {
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('cat')
    const main = screen.getByRole('main')
    main.scrollTop = 500
    await user.click(screen.getByRole('button', { name: 'Добавить слово' }))
    expect(main.scrollTop).toBe(0)
    main.scrollTop = 300
    await user.click(screen.getByRole('button', { name: 'Отмена' }))
    expect(main.scrollTop).toBe(0)
  })

  it('изолирует новый редактор и возвращает прежние параметры после отмены', async () => {
    vi.mocked(api.listWords).mockRejectedValue(new TypeError('offline'))
    const user = userEvent.setup()
    renderPage('/?q=cat&sort=progress_desc&training=excluded')
    expect(await screen.findByRole('alert')).toHaveTextContent('Нет связи с сервером')
    await user.click(screen.getByRole('button', { name: 'Добавить слово' }))
    expect(screen.getByRole('heading', { name: 'Добавить слово' })).toBeInTheDocument()
    expect(screen.queryByRole('searchbox')).not.toBeInTheDocument()
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument()
    expect(screen.queryByRole('list')).not.toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Добавить слово' })).not.toBeInTheDocument()
    expect(screen.getByLabelText('Слово или выражение (EN)')).toHaveFocus()
    await user.click(screen.getByRole('button', { name: 'Отмена' }))
    expect(screen.getByRole('searchbox', { name: 'Поиск' })).toHaveValue('cat')
    expect(screen.getByRole('combobox', { name: 'Сортировка' })).toHaveValue('progress_desc')
    expect(screen.getByRole('combobox', { name: 'Обучение' })).toHaveValue('excluded')
    expect(params().toString()).toBe('q=cat&sort=progress_desc&training=excluded')
  })

  it('изолирует редактирование слова от поиска, фильтра тегов и списка', async () => {
    const user = userEvent.setup()
    renderPage('/?q=cat&sort=progress_desc&training=all')
    await user.click(await screen.findByRole('button', { name: 'Изменить «cat»' }))
    expect(screen.getByRole('heading', { name: 'Редактировать слово' })).toBeInTheDocument()
    expect(screen.getByLabelText('Слово или выражение (EN)')).toHaveValue('cat')
    expect(screen.queryByRole('searchbox')).not.toBeInTheDocument()
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument()
    expect(screen.queryByRole('group', { name: 'Теги: все выбранные' })).not.toBeInTheDocument()
    expect(screen.queryByRole('list')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Отмена' }))
    expect(screen.getByRole('searchbox', { name: 'Поиск' })).toHaveValue('cat')
    expect(params().toString()).toBe('q=cat&sort=progress_desc&training=all')
  })

  it('отменяет подтверждение удаления при возврате назад из редактора', async () => {
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('cat')
    await user.type(screen.getByRole('searchbox', { name: 'Поиск' }), 'c')
    await user.click(await screen.findByRole('button', { name: 'Изменить «cat»' }))
    await user.click(screen.getByText('Прогресс и действия'))
    await user.click(screen.getByRole('button', { name: 'Удалить слово' }))
    expect(dialog()).toHaveTextContent('Удалить «cat»?')
    fireEvent.click(screen.getByRole('button', { name: 'Назад' }))
    await screen.findByRole('heading', { name: 'Словарь' })
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(api.deleteWord).not.toHaveBeenCalled()
  })

  it('не закрывает новый черновик поздним ответом удаления из редактора', async () => {
    let finish!: () => void
    vi.mocked(api.deleteWord).mockReturnValueOnce(new Promise((resolve) => (finish = resolve)))
    const user = userEvent.setup()
    renderPage()
    await user.click(await screen.findByRole('button', { name: 'Изменить «cat»' }))
    await user.click(screen.getByText('Прогресс и действия'))
    await user.click(screen.getByRole('button', { name: 'Удалить слово' }))
    await acceptDialog('Удалить')
    expect(screen.getByRole('button', { name: 'Сохранить' })).toBeDisabled()
    await user.click(screen.getByRole('button', { name: 'Отмена' }))
    await user.click(screen.getByRole('button', { name: 'Добавить слово' }))
    await user.type(screen.getByLabelText('Слово или выражение (EN)'), 'fox')
    await act(async () => finish())
    expect(screen.getByLabelText('Слово или выражение (EN)')).toHaveValue('fox')
  })

  it('открывает существующее слово из предупреждения о дубле', async () => {
    const existing = word('1', 'cat')
    vi.mocked(api.listWords).mockResolvedValue([existing])
    vi.mocked(api.lookupDictionary).mockResolvedValue({
      source: {
        id: 'freedict-wikdict-eng-rus-2025.11.23',
        title: 'Dictionary',
        edition: '',
        license: '',
        license_url: '',
        source_url: '',
        credits: '',
      },
      matches: [],
    })
    vi.mocked(api.lookupVerbForms).mockResolvedValue({ verb_forms: null, verb_base: null })
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('cat')
    await user.click(screen.getByRole('button', { name: 'Добавить слово' }))
    await user.type(screen.getByLabelText('Слово или выражение (EN)'), 'cat')
    await user.click(screen.getByRole('button', { name: /Подобрать перевод/ }))
    expect(
      await screen.findByText('Такое слово или выражение уже есть в словаре.'),
    ).toBeInTheDocument()
    await user.type(screen.getByLabelText('Переводы — по одному в строке'), 'кот')
    await user.click(screen.getByRole('button', { name: 'Редактировать слово' }))
    await cancelDialog()
    expect(screen.getByLabelText('Переводы — по одному в строке')).toHaveValue('кот')
    await user.click(screen.getByRole('button', { name: 'Редактировать слово' }))
    await acceptDialog('Продолжить')
    expect(screen.getByRole('heading', { name: 'Редактировать слово' })).toBeInTheDocument()
    expect(screen.getByLabelText('Слово или выражение (EN)')).toHaveValue('cat')
    expect(screen.getByLabelText('Переводы — по одному в строке')).toHaveValue('перевод')
  })

  it('сбрасывает прогресс существующего дубля до 50% из редактора', async () => {
    const existing = { ...word('1', 'cat'), progress: 90 }
    vi.mocked(api.listWords).mockResolvedValue([existing])
    vi.mocked(api.lookupDictionary).mockResolvedValue({
      source: {
        id: 'freedict-wikdict-eng-rus-2025.11.23',
        title: 'Dictionary',
        edition: '',
        license: '',
        license_url: '',
        source_url: '',
        credits: '',
      },
      matches: [],
    })
    vi.mocked(api.lookupVerbForms).mockResolvedValue({ verb_forms: null, verb_base: null })
    vi.mocked(api.resetWordProgress).mockResolvedValue({ ...existing, progress: 50 })
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('cat')
    await user.click(screen.getByRole('button', { name: 'Добавить слово' }))
    await user.type(screen.getByLabelText('Слово или выражение (EN)'), 'cat')
    await user.click(screen.getByRole('button', { name: /Подобрать перевод/ }))
    await screen.findByText('Такое слово или выражение уже есть в словаре.')
    await user.click(screen.getByRole('button', { name: 'Редактировать слово' }))
    await acceptDialog('Продолжить')
    await user.click(screen.getByText('Прогресс и действия'))
    await user.click(screen.getByRole('button', { name: 'Сбросить прогресс до 50%' }))
    expect(
      within(dialog()).getByRole('heading', { name: 'Сбросить прогресс слова «cat»?' }),
    ).toBeVisible()
    expect(dialog()).toHaveTextContent('Прогресс станет 50%.')
    await acceptDialog('Сбросить')
    expect(api.resetWordProgress).toHaveBeenCalledWith('1', 50)
    expect(await screen.findByText('Прогресс сброшен до 50%.')).toBeInTheDocument()
  })

  it('показывает существующий дубль в общем списке словаря', async () => {
    const existing = word('1', 'cat')
    vi.mocked(api.listTags).mockResolvedValue([{ id: 'home', name: 'Дом' }])
    vi.mocked(api.listWords).mockResolvedValue([existing])
    vi.mocked(api.lookupDictionary).mockResolvedValue({ source: lookupSource, matches: [] })
    vi.mocked(api.lookupVerbForms).mockResolvedValue({ verb_forms: null, verb_base: null })
    const user = userEvent.setup()
    renderPage('/?tag_id=home&training=learned')
    await screen.findByText('cat')
    await user.click(screen.getByRole('button', { name: 'Добавить слово' }))
    await user.type(screen.getByLabelText('Слово или выражение (EN)'), 'cat')
    await user.click(screen.getByRole('button', { name: /Подобрать перевод/ }))
    await screen.findByText('Такое слово или выражение уже есть в словаре.')
    await user.click(screen.getByRole('button', { name: 'Редактировать слово' }))
    await acceptDialog('Продолжить')
    await user.click(screen.getByText('Прогресс и действия'))
    await user.type(screen.getByLabelText('Переводы — по одному в строке'), 'ы')
    await user.click(screen.getByRole('button', { name: 'Показать в словаре' }))
    await cancelDialog()
    expect(screen.getByLabelText('Переводы — по одному в строке')).toHaveValue('переводы')
    await user.click(screen.getByRole('button', { name: 'Показать в словаре' }))
    await acceptDialog('Продолжить')
    expect(await screen.findByRole('heading', { name: 'Словарь' })).toBeVisible()
    expect(screen.getByRole('searchbox', { name: 'Поиск' })).toHaveValue('cat')
    expect(screen.getByRole('combobox', { name: 'Обучение' })).toHaveValue('all')
    expect(params().get('q')).toBe('cat')
    expect(params().get('training')).toBe('all')
    expect(params().has('tag_id')).toBe(false)
  })

  it('меняет отметки и удаляет существующий дубль из редактора', async () => {
    const existing = {
      ...word('1', 'cat'),
      progress: 70,
      is_learned: true,
      is_excluded: true,
    }
    vi.mocked(api.listWords).mockResolvedValue([existing])
    vi.mocked(api.lookupDictionary).mockResolvedValue({ source: lookupSource, matches: [] })
    vi.mocked(api.lookupVerbForms).mockResolvedValue({ verb_forms: null, verb_base: null })
    vi.mocked(api.setWordLearned).mockResolvedValue({ ...existing, is_learned: false })
    vi.mocked(api.setWordTraining).mockResolvedValue({
      ...existing,
      is_learned: false,
      is_excluded: false,
    })
    vi.mocked(api.deleteWord).mockResolvedValue()
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('cat')
    await user.click(screen.getByRole('button', { name: 'Добавить слово' }))
    await user.type(screen.getByLabelText('Слово или выражение (EN)'), 'cat')
    await user.click(screen.getByRole('button', { name: /Подобрать перевод/ }))
    await screen.findByText('Такое слово или выражение уже есть в словаре.')
    await user.click(screen.getByRole('button', { name: 'Редактировать слово' }))
    await acceptDialog('Продолжить')
    await user.click(screen.getByText('Прогресс и действия'))
    await user.click(screen.getByRole('button', { name: 'Снять отметку «выучено»' }))
    expect(api.setWordLearned).toHaveBeenCalledWith('1', false)
    expect(await screen.findByRole('button', { name: 'Отметить выученным' })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Вернуть в обучение' }))
    expect(api.setWordTraining).toHaveBeenCalledWith('1', false)
    expect(await screen.findByRole('button', { name: 'Исключить из обучения' })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Удалить слово' }))
    await acceptDialog('Удалить')
    expect(api.deleteWord).toHaveBeenCalledWith('1')
    expect(screen.getByRole('heading', { name: 'Словарь' })).toBeInTheDocument()
  })

  it('сохраняет черновик при ошибке создания и возвращает обновлённый список при успехе', async () => {
    vi.mocked(api.createWord)
      .mockRejectedValueOnce(new TypeError('offline'))
      .mockResolvedValueOnce(word('3', 'cats'))
    const user = userEvent.setup()
    renderPage('/?q=cat&sort=progress_desc&training=all')
    await screen.findByText('cat')
    await user.click(screen.getByRole('button', { name: 'Добавить слово' }))
    await user.type(screen.getByLabelText('Слово или выражение (EN)'), 'cats')
    await user.type(screen.getByLabelText('Переводы — по одному в строке'), 'кошки')
    await user.click(screen.getByRole('button', { name: 'Сохранить слово' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Нет связи с сервером')
    expect(screen.getByLabelText('Слово или выражение (EN)')).toHaveValue('cats')
    expect(screen.getByLabelText('Переводы — по одному в строке')).toHaveValue('кошки')
    vi.mocked(api.listWords).mockImplementation(async (q) =>
      q === 'cats' ? [] : [word('3', 'cats')],
    )
    await user.click(screen.getByRole('button', { name: 'Сохранить слово' }))
    expect(await screen.findByText('cats')).toBeInTheDocument()
    expect(params().toString()).toBe('q=cat&sort=progress_desc&training=all')
    expect(api.listWords).toHaveBeenLastCalledWith('cat', 'progress_desc', 'all', [])
  })

  it('подтверждает быстрое сохранение и открывает слово, скрытое фильтром', async () => {
    const tag = { id: 'work', name: 'Работа' }
    const saved = { ...word('3', 'tension'), translations: ['напряжение'], edit_revision: 4 }
    vi.mocked(api.listTags).mockResolvedValue([tag])
    vi.mocked(api.listWords).mockResolvedValue([])
    vi.mocked(api.createWord).mockResolvedValue(saved)
    const user = userEvent.setup()
    renderPage('/?tag_id=work')
    const filter = await screen.findByRole('button', { name: 'Снять фильтр «Работа»' })
    expect(filter).toBeVisible()
    expect(screen.getByText('Фильтры').closest('summary')).toHaveTextContent('Активные фильтры: 1')

    await user.click(screen.getByRole('button', { name: 'Добавить слово' }))
    for (const label of ['Теги', 'Примеры', 'Заметка']) {
      expect(optionalWordSection(label).closest('details')).not.toHaveAttribute('open')
    }
    const headword = screen.getByLabelText('Слово или выражение (EN)')
    const translation = screen.getByLabelText('Переводы — по одному в строке')
    await user.type(headword, 'tension')
    await user.type(translation, 'напряжение')
    await user.click(screen.getByRole('button', { name: 'Сохранить слово' }))
    expect(await screen.findByText('Слово добавлено.')).toHaveAttribute('role', 'status')
    expect(params().getAll('tag_id')).toEqual(['work'])
    expect(screen.queryByText('tension')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Открыть' }))
    expect(screen.getByRole('heading', { name: 'Редактировать слово' })).toBeVisible()
    expect(screen.getByLabelText('Слово или выражение (EN)')).toHaveValue('tension')
    expect(screen.getByLabelText('Переводы — по одному в строке')).toHaveValue('напряжение')
    await user.click(screen.getByRole('button', { name: 'Отмена' }))
    await user.click(screen.getByRole('button', { name: 'Снять фильтр «Работа»' }))
    expect(params().getAll('tag_id')).toEqual([])
    expect(screen.getByText('Фильтры').closest('summary')).toHaveFocus()
  })

  it('убирает уведомление о сохранённой правке вместе с кнопкой через 3 секунды', async () => {
    vi.mocked(api.listWords).mockResolvedValue([word('1', 'cat')])
    vi.mocked(api.updateWord).mockResolvedValue(word('1', 'cat'))
    const user = userEvent.setup()
    renderPage()
    await user.click(await screen.findByRole('button', { name: 'Изменить «cat»' }))
    await user.click(optionalWordSection('Заметка'))
    await user.type(screen.getByLabelText('Заметка'), 'Заметка к слову')

    vi.useFakeTimers()
    try {
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }))
        await vi.advanceTimersByTimeAsync(1)
      })
      expect(screen.getByText('Изменения сохранены.')).toBeVisible()
      expect(screen.getByRole('button', { name: 'Открыть' })).toBeVisible()

      act(() => vi.advanceTimersByTime(2998))
      expect(screen.getByText('Изменения сохранены.')).toBeVisible()
      act(() => vi.advanceTimersByTime(1))
      expect(screen.queryByText('Изменения сохранены.')).not.toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Открыть' })).not.toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })

  it('убирает уведомление о добавлении слова вместе с кнопкой через 3 секунды', async () => {
    vi.mocked(api.createWord).mockResolvedValue(word('3', 'tension'))
    const user = userEvent.setup()
    renderPage()
    await user.click(screen.getByRole('button', { name: 'Добавить слово' }))
    await user.type(screen.getByLabelText('Слово или выражение (EN)'), 'tension')
    await user.type(screen.getByLabelText('Переводы — по одному в строке'), 'напряжение')

    vi.useFakeTimers()
    try {
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Сохранить слово' }))
        await vi.advanceTimersByTimeAsync(1)
      })
      expect(screen.getByText('Слово добавлено.')).toBeVisible()
      expect(screen.getByRole('button', { name: 'Открыть' })).toBeVisible()

      act(() => vi.advanceTimersByTime(2998))
      expect(screen.getByText('Слово добавлено.')).toBeVisible()
      act(() => vi.advanceTimersByTime(1))
      expect(screen.queryByText('Слово добавлено.')).not.toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Открыть' })).not.toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })

  it('совмещает фильтр любого тега с URL и историей и позволяет снять пустой результат', async () => {
    vi.mocked(api.listTags).mockResolvedValue([
      { id: 'b', name: 'Работа' },
      { id: 'a', name: 'Дом' },
    ])
    vi.mocked(api.listWords).mockImplementation(async (_q, _sort, _training, ids) =>
      ids?.length ? [] : [word('1', 'cat')],
    )
    const user = userEvent.setup()
    renderPage('/?sort=progress_desc&training=all')
    expect(screen.getByText('Теги: любой выбранный')).toBeInTheDocument()
    await screen.findByText('cat')
    expect(screen.getByLabelText('Количество слов')).toHaveTextContent('Слов: 1')
    await user.click(await screen.findByRole('checkbox', { name: 'Работа' }))
    await user.click(screen.getByRole('checkbox', { name: 'Дом' }))
    expect(params().getAll('tag_id')).toEqual(['a', 'b'])
    await waitFor(() =>
      expect(api.listWords).toHaveBeenCalledWith('', 'progress_desc', 'all', ['a', 'b']),
    )
    expect(await screen.findByText('Ничего не найдено.')).toBeInTheDocument()
    expect(screen.getByLabelText('Количество слов')).toHaveTextContent('Слов: 0')
    await user.click(screen.getByRole('button', { name: 'Назад' }))
    expect(screen.getByRole('checkbox', { name: 'Дом' })).not.toBeChecked()
    expect(screen.getByRole('checkbox', { name: 'Работа' })).toBeChecked()
    await user.click(screen.getByRole('button', { name: 'Вперёд' }))
    expect(screen.getByRole('checkbox', { name: 'Дом' })).toBeChecked()
    await user.click(screen.getByRole('button', { name: 'Снять фильтр тегов' }))
    expect(params().getAll('tag_id')).toEqual([])
    expect(params().get('sort')).toBe('progress_desc')
    expect(params().get('training')).toBe('all')
    await waitFor(() =>
      expect(screen.getByLabelText('Количество слов')).toHaveTextContent('Слов: 1'),
    )
  })

  it('выбирает, создаёт и снимает теги слова без дубликатов и обновляет справочник', async () => {
    vi.mocked(api.listTags).mockResolvedValue([{ id: '1', name: 'Работа' }])
    vi.mocked(api.createWord).mockResolvedValue(word('3', 'cats'))
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('cat')
    await user.click(screen.getByRole('button', { name: 'Добавить слово' }))
    await user.type(screen.getByLabelText('Слово или выражение (EN)'), 'cats')
    await user.type(screen.getByLabelText('Переводы — по одному в строке'), 'кошки')
    await user.click(optionalWordSection(/^Теги/))
    await user.selectOptions(
      screen.getByRole('combobox', { name: 'Выбрать существующий тег' }),
      'Работа',
    )
    const input = screen.getByRole('textbox', { name: 'Новый тег' })
    await user.type(input, '  работа  ')
    await user.click(screen.getByRole('button', { name: 'Добавить тег' }))
    expect(screen.getByRole('alert')).toHaveTextContent('уже выбран')
    await user.clear(input)
    await user.type(input, ' Дом{Enter}')
    await user.click(screen.getByRole('button', { name: 'Снять тег «Работа»' }))
    await user.click(screen.getByRole('button', { name: 'Сохранить слово' }))
    await waitFor(() =>
      expect(api.createWord).toHaveBeenCalledWith(expect.objectContaining({ tags: ['Дом'] })),
    )
    await waitFor(() => expect(api.listTags).toHaveBeenCalledTimes(2))
  })

  it('разрешает ручной тег при ошибке справочника и сохраняет его в черновике при ошибке', async () => {
    vi.mocked(api.listTags).mockRejectedValue(new TypeError('offline'))
    vi.mocked(api.createWord).mockRejectedValue(new TypeError('offline'))
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('cat')
    await user.click(screen.getByRole('button', { name: 'Добавить слово' }))
    await user.click(optionalWordSection(/^Теги/))
    expect(await screen.findByText(/Можно ввести тег вручную/)).toBeInTheDocument()
    await user.type(screen.getByLabelText('Слово или выражение (EN)'), 'cats')
    await user.type(screen.getByLabelText('Переводы — по одному в строке'), 'кошки')
    await user.type(screen.getByRole('textbox', { name: 'Новый тег' }), 'Работа{Enter}')
    await user.click(screen.getByRole('button', { name: 'Сохранить слово' }))
    await waitFor(() =>
      expect(api.createWord).toHaveBeenCalledWith(expect.objectContaining({ tags: ['Работа'] })),
    )
    expect(screen.getByRole('button', { name: 'Снять тег «Работа»' })).toBeInTheDocument()
    expect(screen.getByLabelText('Слово или выражение (EN)')).toHaveValue('cats')
  })

  it('показывает теги слова и сохраняет снятие всех тегов при редактировании', async () => {
    const tagged = { ...word('1', 'cat'), tags: [{ id: 't', name: 'Дом' }] }
    vi.mocked(api.listTags).mockResolvedValue(tagged.tags)
    vi.mocked(api.listWords).mockResolvedValue([tagged])
    vi.mocked(api.updateWord).mockResolvedValue({ ...tagged, tags: [] })
    const user = userEvent.setup()
    renderPage()
    const row = (await screen.findByText('cat')).closest('li')!
    expect(within(row).getByText('Дом')).toBeInTheDocument()
    await user.click(within(row).getByRole('button', { name: 'Изменить «cat»' }))
    await user.click(optionalWordSection(/^Теги/))
    await user.click(screen.getByRole('button', { name: 'Снять тег «Дом»' }))
    await user.click(screen.getByRole('button', { name: 'Сохранить' }))
    await waitFor(() =>
      expect(api.updateWord).toHaveBeenCalledWith('1', expect.objectContaining({ tags: [] }), 1),
    )
  })

  it('объясняет ограничения длины и количества тегов', async () => {
    const tagged = {
      ...word('1', 'cat'),
      tags: Array.from({ length: 20 }, (_, i) => ({ id: String(i), name: `tag${i}` })),
    }
    vi.mocked(api.listWords).mockResolvedValue([tagged])
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('cat')
    await user.click(screen.getByRole('button', { name: 'Изменить «cat»' }))
    await user.click(optionalWordSection(/^Теги/))
    const input = screen.getByRole('textbox', { name: 'Новый тег' })
    await user.type(input, 'x'.repeat(81))
    await user.click(screen.getByRole('button', { name: 'Добавить тег' }))
    expect(screen.getByRole('alert')).toHaveTextContent('от 1 до 80')
    await user.clear(input)
    await user.type(input, 'новый')
    await user.click(screen.getByRole('button', { name: 'Добавить тег' }))
    expect(screen.getByRole('alert')).toHaveTextContent('не больше 20')
  })

  it('не закрывает новый редактор поздним ответом сохранения', async () => {
    let resolve!: (value: Word) => void
    vi.mocked(api.listWords).mockResolvedValue([word('1', 'cat')])
    vi.mocked(api.updateWord).mockReturnValue(
      new Promise((done) => {
        resolve = done
      }),
    )
    const user = userEvent.setup()
    renderPage('/')
    await user.click(await screen.findByRole('button', { name: 'Изменить «cat»' }))
    await user.click(screen.getByRole('button', { name: 'Сохранить' }))
    await user.click(screen.getByRole('button', { name: 'Отмена' }))
    await user.click(screen.getByRole('button', { name: 'Добавить слово' }))
    await act(async () => resolve(word('1', 'cat')))
    expect(screen.getByRole('heading', { name: 'Добавить слово' })).toBeInTheDocument()
  })

  it('предупреждает о несохранённом черновике при уходе со страницы', async () => {
    vi.mocked(api.listWords).mockResolvedValue([])
    const user = userEvent.setup()
    renderDictionary('/')
    await user.click(screen.getByRole('button', { name: 'Добавить слово' }))
    await user.type(screen.getByLabelText('Слово или выражение (EN)'), 'cat')
    await user.click(screen.getByRole('link', { name: 'Lexicona' }))
    expect(dialog()).toHaveTextContent('Несохранённые изменения будут потеряны.')
    await cancelDialog()
    expect(screen.getByLabelText('Слово или выражение (EN)')).toHaveValue('cat')
    await user.click(screen.getByRole('link', { name: 'Тренировка' }))
    expect(dialog()).toHaveTextContent('Несохранённые изменения будут потеряны.')
    await cancelDialog()
    expect(screen.getByRole('heading', { name: 'Добавить слово' })).toBeInTheDocument()
  })
})
