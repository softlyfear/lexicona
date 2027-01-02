import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiError, api, errorMessage, setCsrfToken, type AdminWord } from './api'

const stateSnapshot: AdminWord = {
  id: 'word/id',
  edit_token: '"word/id:4"',
  headword: 'ledger',
  translations: ['реестр'],
  transcription: null,
  example_en: null,
  example_ru: null,
  note: null,
  tags: [],
  progress: 13,
  is_learned: true,
  is_excluded: false,
  created_at: '2026-03-01T10:00:00',
  updated_at: '2026-03-01T10:00:00',
}
const newState = { is_learned: false, is_excluded: true }

function mockFetch(status: number, body?: unknown) {
  const fetchMock = vi.fn(async () =>
    body === undefined
      ? new Response(null, { status })
      : new Response(JSON.stringify(body), { status }),
  )
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

afterEach(() => {
  vi.unstubAllGlobals()
  setCsrfToken('')
})

describe('api', () => {
  it('updates both flags using the reviewed row, exact If-Match, and session CSRF', async () => {
    setCsrfToken('session-csrf')
    const fetchMock = mockFetch(200, { ...stateSnapshot, ...newState })
    await expect(api.updateAdminWordState('target/id', stateSnapshot, newState)).resolves.toEqual(
      newState,
    )
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
      '/api/admin/users/target%2Fid/words/word%2Fid/state',
      expect.objectContaining({
        method: 'PATCH',
        credentials: 'same-origin',
        redirect: 'error',
        headers: {
          'If-Match': stateSnapshot.edit_token,
          'Content-Type': 'application/json',
          'X-CSRF-Token': 'session-csrf',
        },
        body: JSON.stringify({
          expected: { is_learned: true, is_excluded: false },
          state: newState,
        }),
      }),
    )
  })

  it.each([202, 204])('does not confirm a word state update on HTTP %s', async (status) => {
    const fetchMock = mockFetch(
      status,
      status === 202 ? { ...stateSnapshot, ...newState } : undefined,
    )
    await expect(api.updateAdminWordState('target', stateSnapshot, newState)).rejects.toMatchObject(
      {
        status,
        message: 'word_state_unconfirmed',
      },
    )
    expect(fetchMock).toHaveBeenCalledOnce()
  })

  it.each([
    ['wrong word', { id: 'other' }],
    ['different edit token', { edit_token: '"word/id:5"' }],
    ['unchanged learned flag', { is_learned: true }],
    ['unchanged excluded flag', { is_excluded: false }],
    ['non-boolean flag', { is_learned: 0 }],
    ['missing flag', { is_excluded: undefined }],
  ])('does not confirm HTTP 200 with %s', async (_, override) => {
    const fetchMock = mockFetch(200, { ...stateSnapshot, ...newState, ...override })
    await expect(api.updateAdminWordState('target', stateSnapshot, newState)).rejects.toThrow(
      'word_state_unconfirmed',
    )
    expect(fetchMock).toHaveBeenCalledOnce()
  })

  it('reads and resets the scoped admin progress using the exact token and CSRF', async () => {
    setCsrfToken('session-csrf')
    const snapshot = { progress: 13, schedule: null, reset_token: 'read-token' }
    const reset = {
      progress: 0,
      reset_token: 'new-token',
      schedule: {
        stage: 0,
        has_review: false,
        due_at: null,
        last_review_at: null,
        success_streak: 0,
        review_count: 0,
        lapse_count: 0,
      },
    }
    const fetchMock = vi
      .fn<(url: string, init: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(Response.json(snapshot))
      .mockResolvedValueOnce(Response.json(reset))
    vi.stubGlobal('fetch', fetchMock)
    const { signal } = new AbortController()
    const path = '/api/admin/users/target%2Fid/words/word%2Fid/progress'

    await expect(api.getAdminWordProgress('target/id', 'word/id', signal)).resolves.toEqual(
      snapshot,
    )
    await expect(
      api.resetAdminWordProgress('target/id', 'word/id', snapshot.reset_token),
    ).resolves.toEqual(reset)
    expect(fetchMock.mock.calls).toEqual([
      [path, expect.objectContaining({ method: 'GET', credentials: 'same-origin', headers: {} })],
      [
        `${path}/reset`,
        expect.objectContaining({
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'X-CSRF-Token': 'session-csrf', 'Content-Type': 'application/json' },
          body: JSON.stringify({ reset_token: 'read-token', confirm: true }),
        }),
      ],
    ])
  })

  it.each([202, 204])('does not confirm a progress reset on HTTP %s', async (status) => {
    const fetchMock = mockFetch(
      status,
      status === 202
        ? {
            progress: 0,
            schedule: null,
            reset_token: 'not-confirmed',
          }
        : undefined,
    )
    await expect(api.resetAdminWordProgress('target', 'word', 'token')).rejects.toMatchObject({
      status,
      message: 'word_progress_unconfirmed',
    })
    expect(fetchMock).toHaveBeenCalledOnce()
  })

  it('does not confirm a progress reset with a malformed HTTP 200 projection', async () => {
    mockFetch(200, { progress: 0, reset_token: 'missing-schedule' })
    await expect(api.resetAdminWordProgress('target', 'word', 'token')).rejects.toThrow(
      'invalid_word_progress_response',
    )
  })

  it('updates the score by PATCH with the reviewed progress token and no reset', async () => {
    setCsrfToken('session-csrf')
    const snapshot = { progress: 13, schedule: null, reset_token: 'known-score' }
    const saved = { ...snapshot, progress: 100, reset_token: 'new-score' }
    const fetchMock = mockFetch(200, saved)
    await expect(
      api.updateAdminWordProgress('target/id', 'word/id', snapshot, 100),
    ).resolves.toEqual(saved)
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
      '/api/admin/users/target%2Fid/words/word%2Fid/progress',
      expect.objectContaining({
        method: 'PATCH',
        credentials: 'same-origin',
        redirect: 'error',
        headers: { 'X-CSRF-Token': 'session-csrf', 'Content-Type': 'application/json' },
        body: JSON.stringify({ progress: 100, reset_token: 'known-score' }),
      }),
    )
  })

  it('searches and changes an exact tag link without sending search terms or names in the URL', async () => {
    setCsrfToken('session-csrf')
    const tag = { id: 'tag/id', name: 'Тег' }
    const other = { id: 'second', name: 'Другой тег' }
    const word = { ...stateSnapshot, tags: [other] }
    const saved = { ...word, tags: [tag, other], edit_token: '"word/id:5"' }
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ items: [word], next_offset: null }))
      .mockResolvedValueOnce(Response.json(saved))
    vi.stubGlobal('fetch', fetchMock)
    const search = { q: 'реестр', offset: 50, tag: { id: tag.id, linked: false } }
    await api.searchAdminWords('target/id', search, new AbortController().signal)
    await api.updateAdminWordTag('target/id', word, tag, true)
    const base = '/api/admin/users/target%2Fid/words'
    const headers = { 'X-CSRF-Token': 'session-csrf', 'Content-Type': 'application/json' }
    expect(fetchMock.mock.calls).toEqual([
      [
        `${base}/search`,
        expect.objectContaining({ method: 'POST', headers, body: JSON.stringify(search) }),
      ],
      [
        `${base}/word%2Fid/tags/tag%2Fid`,
        expect.objectContaining({
          method: 'PATCH',
          credentials: 'same-origin',
          redirect: 'error',
          headers: { ...headers, 'If-Match': word.edit_token },
          body: JSON.stringify({ expected_name: tag.name, linked: true }),
        }),
      ],
    ])
  })

  it('sends admin tag names and exact preconditions only in CSRF-protected bodies', async () => {
    setCsrfToken('session-csrf')
    const snapshot = { id: 'tag/id', name: 'Исходный Тег' }
    const updated = { ...snapshot, name: 'новый тег' }
    const fetchMock = vi
      .fn<(url: string, init: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(new Response(JSON.stringify(snapshot), { status: 201 }))
      .mockResolvedValueOnce(new Response(JSON.stringify(updated), { status: 200 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
    vi.stubGlobal('fetch', fetchMock)

    await expect(api.createAdminTag('target/id', snapshot.name)).resolves.toEqual(snapshot)
    await expect(api.renameAdminTag('target/id', snapshot, updated.name)).resolves.toEqual(updated)
    await expect(api.deleteAdminTag('target/id', updated)).resolves.toBeUndefined()
    const base = '/api/admin/users/target%2Fid/tags'
    const headers = { 'X-CSRF-Token': 'session-csrf', 'Content-Type': 'application/json' }
    expect(fetchMock.mock.calls).toEqual([
      [
        base,
        expect.objectContaining({
          method: 'POST',
          credentials: 'same-origin',
          headers,
          body: JSON.stringify({ name: snapshot.name }),
        }),
      ],
      [
        `${base}/tag%2Fid`,
        expect.objectContaining({
          method: 'PUT',
          credentials: 'same-origin',
          headers,
          body: JSON.stringify({ name: updated.name, expected_name: snapshot.name }),
        }),
      ],
      [
        `${base}/tag%2Fid/delete`,
        expect.objectContaining({
          method: 'POST',
          credentials: 'same-origin',
          headers,
          body: JSON.stringify({ expected_name: updated.name }),
        }),
      ],
    ])
  })

  it('posts the exact bulk intent with the session CSRF and a fresh UUID', async () => {
    setCsrfToken('session-csrf')
    const fetchMock = vi
      .fn<(url: string, init: RequestInit) => Promise<Response>>()
      .mockImplementation(async () => new Response(null, { status: 204 }))
    vi.stubGlobal('fetch', fetchMock)
    await api.bulkWords(['word-1', 'word-2'], 'exclude')
    await api.bulkWords(['word-1', 'word-2'], 'exclude')

    expect(fetchMock).toHaveBeenCalledTimes(2)
    const keys = fetchMock.mock.calls.map(([url, init]) => {
      expect(url).toBe('/api/words/bulk')
      expect(init).toMatchObject({
        method: 'POST',
        credentials: 'same-origin',
        body: JSON.stringify({ ids: ['word-1', 'word-2'], action: 'exclude' }),
      })
      const headers = new Headers(init.headers)
      expect(headers.get('X-CSRF-Token')).toBe('session-csrf')
      expect(headers.get('Content-Type')).toBe('application/json')
      const key = headers.get('Idempotency-Key')
      expect(key).toMatch(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/)
      return key
    })
    expect(keys[0]).not.toBe(keys[1])
  })

  it('uses cryptographic randomness without randomUUID and rejects a non-204 success status', async () => {
    const getRandomValues = vi.fn((bytes: Uint8Array) => bytes.fill(255))
    vi.stubGlobal('crypto', { getRandomValues })
    const fetchMock = vi
      .fn<(url: string, init: RequestInit) => Promise<Response>>()
      .mockImplementation(async () => new Response('{}', { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)

    await expect(api.bulkWords(['word-1'], 'delete')).rejects.toMatchObject({
      status: 200,
      message: 'bulk_words_unconfirmed',
    })
    expect(getRandomValues).toHaveBeenCalledOnce()
    expect(new Headers(fetchMock.mock.calls[0][1].headers).get('Idempotency-Key')).toBe(
      'ffffffff-ffff-4fff-bfff-ffffffffffff',
    )
  })

  it('uses the owner-scoped admin wire paths, body-only search and exact snapshot preconditions', async () => {
    setCsrfToken('session-csrf')
    const snapshot = {
      id: 'word-id',
      headword: 'ledger',
      translations: ['реестр'],
      transcription: null,
      example_en: null,
      example_ru: null,
      note: null,
      tags: [],
      progress: 10,
      is_excluded: false,
      is_learned: false,
      created_at: '2026-01-01T10:00:00',
      updated_at: '2026-01-01T10:00:00',
      edit_token: '"word-id:42"',
    }
    const { headword, translations, transcription, example_en, example_ru, note } = snapshot
    const word = { headword, translations, transcription, example_en, example_ru, note }
    const fetchMock = vi
      .fn<(url: string, init: RequestInit) => Promise<Response>>()
      .mockImplementation(async (_url, init) =>
        init.method === 'DELETE'
          ? new Response(null, { status: 204 })
          : new Response(JSON.stringify(snapshot)),
      )
    vi.stubGlobal('fetch', fetchMock)
    const { signal } = new AbortController()
    const id = 'owner &/two'
    await api.searchAdminWords(id, { q: 'частный поиск', offset: 50 }, signal)
    await api.listAdminTags(id, signal)
    await api.getAdminWord(id, snapshot.id, signal)
    await api.createAdminWord(id, word)
    await api.updateAdminWord(id, snapshot, word)
    await api.deleteAdminWord(id, snapshot)

    const base = '/api/admin/users/owner%20%26%2Ftwo'
    expect(
      fetchMock.mock.calls.map(([url, { method, headers, body }]) => ({
        url,
        method,
        body: typeof body === 'string' ? JSON.parse(body) : undefined,
        csrf: new Headers(headers).get('X-CSRF-Token'),
        precondition: new Headers(headers).get('If-Match'),
      })),
    ).toEqual([
      {
        url: `${base}/words/search`,
        method: 'POST',
        body: { q: 'частный поиск', offset: 50 },
        csrf: 'session-csrf',
        precondition: null,
      },
      { url: `${base}/tags`, method: 'GET', body: undefined, csrf: null, precondition: null },
      {
        url: `${base}/words/word-id`,
        method: 'GET',
        body: undefined,
        csrf: null,
        precondition: null,
      },
      {
        url: `${base}/words`,
        method: 'POST',
        body: word,
        csrf: 'session-csrf',
        precondition: null,
      },
      {
        url: `${base}/words/word-id`,
        method: 'PUT',
        body: { word },
        csrf: 'session-csrf',
        precondition: snapshot.edit_token,
      },
      {
        url: `${base}/words/word-id`,
        method: 'DELETE',
        body: undefined,
        csrf: 'session-csrf',
        precondition: snapshot.edit_token,
      },
    ])
  })

  it('uses the registration challenge without replacing authenticated CSRF', async () => {
    setCsrfToken('session-csrf')
    const fetchMock = vi
      .fn<(url: string, init: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(new Response(JSON.stringify({ csrf_token: 'preauth' })))
      .mockResolvedValueOnce(new Response(null, { status: 201 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
    vi.stubGlobal('fetch', fetchMock)
    await api.register({ login: 'username', display_name: 'Username', password: 'a password here' })
    await api.logout()

    expect(fetchMock.mock.calls[0]?.[1].headers).not.toHaveProperty('X-CSRF-Token')
    expect(fetchMock.mock.calls[1]?.[1].headers).toHaveProperty('X-CSRF-Token', 'preauth')
    expect(fetchMock.mock.calls[2]?.[1].headers).toHaveProperty('X-CSRF-Token', 'session-csrf')
  })

  it('does not send credentials without a registration challenge', async () => {
    const fetchMock = mockFetch(200, { csrf_token: '' })
    await expect(
      api.register({ login: 'username', display_name: 'Username', password: 'a password here' }),
    ).rejects.toMatchObject({ status: 403, message: 'csrf_failed' })
    expect(fetchMock).toHaveBeenCalledOnce()
  })

  it('requests AI translation drafts explicitly through OpenRouter without lookup or word writes', async () => {
    setCsrfToken('secret')
    const result = { provider: 'openrouter', translations: ['книга', 'бронировать'] }
    const fetchMock = mockFetch(200, result)
    await expect(api.generateTranslations('book')).resolves.toEqual(result)
    expect(fetchMock).toHaveBeenCalledOnce()
    const [path, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(path).toBe('/api/dictionary/translations')
    expect(init.method).toBe('POST')
    expect(init.headers).toMatchObject({ 'X-CSRF-Token': 'secret' })
    expect(JSON.parse(init.body as string)).toEqual({ headword: 'book' })
  })

  it('accepts five bounded Unicode translations using character rather than UTF-16 length', async () => {
    const response = {
      provider: 'openrouter',
      translations: Array.from({ length: 5 }, (_, i) => `${i}${'😀'.repeat(199)}`),
    }
    mockFetch(200, response)
    await expect(api.generateTranslations('word')).resolves.toEqual(response)
  })

  it.each([
    null,
    { provider: 'deepl', translations: ['книга'] },
    { provider: 'openrouter', translations: [] },
    { provider: 'openrouter', translations: Array(6).fill('книга') },
    { provider: 'openrouter', translations: ['x'.repeat(201)] },
    { provider: 'openrouter', translations: ['one\ntwo'] },
    { provider: 'openrouter', translations: ['   '] },
    { provider: 'openrouter', translations: [null] },
  ])('rejects malformed or out-of-bounds AI draft output: %j', async (response) => {
    mockFetch(200, response)
    await expect(api.generateTranslations('book')).rejects.toMatchObject({
      status: 503,
      message: 'translations_unavailable',
    })
  })

  it.each([
    [503, 'translations_unavailable', 'Не удалось получить переводы ИИ'],
    [504, 'translations_timeout', 'слишком много времени'],
  ])('maps translation failure %s safely', async (status, detail, message) => {
    mockFetch(status as number, { detail })
    try {
      await api.generateTranslations('book')
      expect.unreachable()
    } catch (error) {
      expect(errorMessage(error)).toContain(message)
      expect(errorMessage(error)).toContain('вручную')
    }
  })
  it('requests only a transcription draft with CSRF without word mutations or translation lookup', async () => {
    setCsrfToken('secret')
    const fetchMock = mockFetch(200, { transcription: '/bʊk/' })
    await expect(api.generateTranscription('book')).resolves.toEqual({ transcription: '/bʊk/' })
    expect(fetchMock).toHaveBeenCalledOnce()
    const [path, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(path).toBe('/api/dictionary/transcription')
    expect(init.method).toBe('POST')
    expect(init.credentials).toBe('same-origin')
    expect(init.headers).toMatchObject({
      'X-CSRF-Token': 'secret',
      'Content-Type': 'application/json',
    })
    expect(JSON.parse(init.body as string)).toEqual({ headword: 'book' })
  })

  it.each([
    ['lookup', api.lookupDictionary],
    ['transcription', api.generateTranscription],
  ] as const)('sends an explicit UK pronunciation preference to %s', async (path, request) => {
    const fetchMock = mockFetch(200, {})
    await request('schedule', 'UK')
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe(`/api/dictionary/${path}`)
    expect(JSON.parse(init.body as string)).toEqual({ headword: 'schedule', dialect: 'UK' })
  })

  it.each([
    [503, 'transcription_unavailable', 'Не удалось получить транскрипцию'],
    [504, 'transcription_timeout', 'слишком много времени'],
  ])(
    'maps safe transcription failure %s to an actionable message',
    async (status, detail, message) => {
      mockFetch(status as number, { detail })
      try {
        await api.generateTranscription('book')
        expect.unreachable()
      } catch (error) {
        expect(error).toBeInstanceOf(ApiError)
        expect(errorMessage(error)).toContain(message)
        expect(errorMessage(error)).toContain('вручную')
      }
    },
  )
  it('saves automatic next as an independent scalar with CSRF without sending preference sections', async () => {
    setCsrfToken('secret')
    const fetchMock = mockFetch(200, {})
    await api.updateSettings({ training_auto_advance: true })
    const [path, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(path).toBe('/api/auth/settings')
    expect(init.method).toBe('PUT')
    expect(init.headers).toMatchObject({ 'X-CSRF-Token': 'secret' })
    expect(JSON.parse(init.body as string)).toEqual({ training_auto_advance: true })
  })
  it('requests session summary read-only through the shared request entry point', async () => {
    setCsrfToken('secret')
    const fetchMock = mockFetch(200, { id: 'session' })
    await api.trainingSummary('session')
    const [path, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(path).toBe('/api/training/sessions/session/summary')
    expect(init.method).toBe('GET')
    expect(init.headers).not.toHaveProperty('X-CSRF-Token')
    expect(init.credentials).toBe('same-origin')
  })
  it('sends speech synthesis with CSRF and abort signal and returns binary audio', async () => {
    setCsrfToken('secret')
    const fetchMock = vi.fn(async () => new Response('wav', { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    const controller = new AbortController()
    const blob = await api.synthesizeSpeech('hello', 'voice', 0.75, controller.signal)
    const [path, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(path).toBe('/api/speech/synthesize')
    expect(init.headers).toMatchObject({ 'X-CSRF-Token': 'secret' })
    expect(init.body).toBe(JSON.stringify({ text: 'hello', voice_id: 'voice', rate: 0.75 }))
    expect(init.signal).toBeInstanceOf(AbortSignal)
    controller.abort()
    expect(init.signal?.aborted).toBe(true)
    expect(blob.size).toBe(3)
  })
  it('sends the CSRF token only on mutations', async () => {
    setCsrfToken('secret')
    const fetchMock = mockFetch(200, [])
    await api.listWords('')
    await api.createWord({
      headword: 'cat',
      translations: ['кот'],
      transcription: null,
      example_en: null,
      example_ru: null,
      note: null,
    })
    const [, getInit] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    const [, postInit] = fetchMock.mock.calls[1] as unknown as [string, RequestInit]
    expect(getInit.headers).not.toHaveProperty('X-CSRF-Token')
    expect(postInit.headers).toMatchObject({
      'X-CSRF-Token': 'secret',
      'Content-Type': 'application/json',
    })
  })

  it('uses the account administration contract and authenticates the explicit state change', async () => {
    setCsrfToken('session-csrf')
    const user = {
      id: 'test/id',
      login: 'member',
      display_name: null,
      difficulty: 'medium',
      is_admin: false,
      is_blocked: false,
      ai_translation_enabled: false,
      ai_translation_override: null,
    }
    const blocked = { ...user, is_blocked: true }
    const fetchMock = vi
      .fn<(url: string, init: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(new Response(JSON.stringify([user])))
      .mockResolvedValueOnce(new Response(JSON.stringify(blocked)))
    vi.stubGlobal('fetch', fetchMock)
    const controller = new AbortController()

    await expect(api.listAdminUsers(controller.signal)).resolves.toEqual([user])
    await expect(api.setAdminUserBlocked(user.id, true)).resolves.toEqual(blocked)
    expect(fetchMock.mock.calls[0]).toEqual([
      '/api/admin/users',
      expect.objectContaining({ method: 'GET', credentials: 'same-origin', headers: {} }),
    ])
    expect(fetchMock.mock.calls[1]).toEqual([
      '/api/admin/users/test%2Fid',
      expect.objectContaining({
        method: 'PATCH',
        credentials: 'same-origin',
        body: JSON.stringify({ is_blocked: true }),
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': 'session-csrf' },
      }),
    ])
  })

  it('patches just the supplied profile field and sends passwords only in the POST body', async () => {
    setCsrfToken('session-csrf')
    const updated = {
      id: 'test/id',
      login: 'member',
      display_name: null,
      difficulty: 'hard',
      is_admin: false,
      is_blocked: false,
      ai_translation_enabled: false,
      ai_translation_override: null,
    }
    const fetchMock = vi
      .fn<(url: string, init: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(Response.json(updated))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(Response.json({}))
    vi.stubGlobal('fetch', fetchMock)

    await expect(api.updateAdminUserProfile(updated.id, { display_name: null })).resolves.toEqual(
      updated,
    )
    await expect(
      api.resetAdminUserPassword(updated.id, 'replacement-password'),
    ).resolves.toBeUndefined()
    await expect(
      api.resetAdminUserPassword(updated.id, 'replacement-password'),
    ).rejects.toMatchObject({ status: 200, message: 'password_reset_unconfirmed' })
    const headers = { 'Content-Type': 'application/json', 'X-CSRF-Token': 'session-csrf' }
    expect(fetchMock.mock.calls[0]).toEqual([
      '/api/admin/users/test%2Fid/profile',
      expect.objectContaining({
        method: 'PATCH',
        credentials: 'same-origin',
        headers,
        body: JSON.stringify({ display_name: null }),
      }),
    ])
    expect(fetchMock.mock.calls[1]).toEqual([
      '/api/admin/users/test%2Fid/password',
      expect.objectContaining({
        method: 'POST',
        credentials: 'same-origin',
        headers,
        body: JSON.stringify({ new_password: 'replacement-password' }),
      }),
    ])
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('reads an admin-viewable password with no-store GET and strict response validation', async () => {
    setCsrfToken('session-csrf')
    const fetchMock = vi
      .fn<(url: string, init: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(Response.json({ password: 'known password' }))
      .mockResolvedValueOnce(Response.json({ password: null }))
    vi.stubGlobal('fetch', fetchMock)
    const controller = new AbortController()

    await expect(api.getAdminUserPassword('test/id', controller.signal)).resolves.toBe(
      'known password',
    )
    await expect(api.getAdminUserPassword('test/id', controller.signal)).resolves.toBeNull()
    for (const call of fetchMock.mock.calls) {
      expect(call).toEqual([
        '/api/admin/users/test%2Fid/password',
        expect.objectContaining({
          method: 'GET',
          credentials: 'same-origin',
          headers: {},
        }),
      ])
      expect(call[1].body).toBeUndefined()
      expect(call[1].signal).toBeInstanceOf(AbortSignal)
    }
    expect(fetchMock.mock.calls[0][1].headers).not.toHaveProperty('X-CSRF-Token')
  })

  it.each([
    null,
    [],
    {},
    { password: 5 },
    { password: {} },
    { password: undefined },
    { other: null },
  ])('rejects a malformed admin password response: %j', async (body) => {
    mockFetch(200, body)
    await expect(api.getAdminUserPassword('target', new AbortController().signal)).rejects.toThrow(
      'invalid_admin_password_response',
    )
  })

  it('forwards the admin password abort signal and server errors', async () => {
    const controller = new AbortController()
    const fetchMock = mockFetch(404, { detail: 'user_not_found' })
    await expect(api.getAdminUserPassword('missing', controller.signal)).rejects.toMatchObject({
      status: 404,
      message: 'user_not_found',
    })
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    controller.abort()
    expect(init.signal?.aborted).toBe(true)
  })

  it('does not confirm a profile update when the response is missing account fields', async () => {
    mockFetch(200, { id: 'target', login: 'member' })
    await expect(api.updateAdminUserProfile('target', { difficulty: 'hard' })).rejects.toThrow(
      'invalid_admin_account_response',
    )
  })

  it('reads and patches the global AI default and sends a nullable account override separately', async () => {
    setCsrfToken('session-csrf')
    const account = {
      id: 'test/id',
      login: 'member',
      display_name: null,
      difficulty: 'medium',
      is_admin: false,
      is_blocked: false,
      ai_translation_enabled: true,
      ai_translation_override: null,
    }
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ ai_translation_enabled: false }))
      .mockResolvedValueOnce(Response.json({ ai_translation_enabled: true }))
      .mockResolvedValueOnce(Response.json(account))
      .mockResolvedValueOnce(Response.json(account))
    vi.stubGlobal('fetch', fetchMock)
    const signal = new AbortController().signal
    await expect(api.getAdminAiTranslationDefault(signal)).resolves.toEqual({
      ai_translation_enabled: false,
    })
    await expect(api.setAdminAiTranslationDefault(true)).resolves.toEqual({
      ai_translation_enabled: true,
    })
    await expect(api.setAdminUserAiTranslation(account.id, null)).resolves.toEqual(account)
    await expect(api.setAdminUserAiTranslation(account.id, false)).rejects.toThrow(
      'invalid_admin_account_response',
    )
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      '/api/admin/users/defaults/ai-translation',
      expect.objectContaining({ method: 'GET', headers: {} }),
    )
    const headers = { 'Content-Type': 'application/json', 'X-CSRF-Token': 'session-csrf' }
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      '/api/admin/users/defaults/ai-translation',
      expect.objectContaining({
        method: 'PATCH',
        headers,
        body: JSON.stringify({ ai_translation_enabled: true }),
      }),
    )
    expect(fetchMock).toHaveBeenNthCalledWith(
      3,
      '/api/admin/users/test%2Fid/ai-translation',
      expect.objectContaining({
        method: 'PATCH',
        headers,
        body: JSON.stringify({ ai_translation_override: null }),
      }),
    )
  })

  it('sends the personal snapshot revision as If-Match, leaving the legacy argument optional', async () => {
    setCsrfToken('session-csrf')
    const input = {
      headword: 'book',
      translations: ['книга'],
      transcription: null,
      example_en: null,
      example_ru: null,
      note: null,
    }
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ detail: 'word_changed' }, { status: 412 }))
      .mockResolvedValueOnce(Response.json({ edit_revision: 10 }))
    vi.stubGlobal('fetch', fetchMock)
    await expect(api.updateWord('w', input, 8)).rejects.toMatchObject({
      status: 412,
      message: 'word_changed',
    })
    await expect(api.updateWord('w', input)).resolves.toEqual({ edit_revision: 10 })
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      '/api/words/w',
      expect.objectContaining({
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          'X-CSRF-Token': 'session-csrf',
          'If-Match': '"w:8"',
        },
        body: JSON.stringify(input),
      }),
    )
    const headers = fetchMock.mock.calls[1][1]?.headers
    expect(headers).not.toHaveProperty('If-Match')
  })

  it('sends an offline pack retirement for the stated version and requires a 204 confirmation', async () => {
    setCsrfToken('session-csrf')
    const key = 'b'.repeat(32)
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(Response.json({}))
    vi.stubGlobal('fetch', fetchMock)
    await expect(api.retireOfflinePack(key, 1)).resolves.toBeUndefined()
    await expect(api.retireOfflinePack(key, 3)).rejects.toMatchObject({
      status: 200,
      message: 'offline_retire_unconfirmed',
    })
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      '/api/training/offline-pack/retire',
      expect.objectContaining({
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': 'session-csrf' },
        body: JSON.stringify({ key, version: 1 }),
      }),
    )
  })

  it('sends search and sort parameters to the dictionary endpoint', async () => {
    const fetchMock = mockFetch(200, [])
    await api.listWords('ёж cat', 'progress_desc', 'excluded', ['a', 'b'])
    const [path] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    const url = new URL(path, 'http://test')
    expect(url.pathname).toBe('/api/words')
    expect(url.searchParams.get('q')).toBe('ёж cat')
    expect(url.searchParams.get('sort')).toBe('progress_desc')
    expect(url.searchParams.get('training')).toBe('excluded')
    expect(url.searchParams.getAll('tag_id')).toEqual(['a', 'b'])
    await api.listWords('')
    const [defaultPath] = fetchMock.mock.calls[1] as unknown as [string, RequestInit]
    expect(new URL(defaultPath, 'http://test').searchParams.get('sort')).toBe('created_desc')
    expect(new URL(defaultPath, 'http://test').searchParams.get('training')).toBe('active')
  })

  it('sends dictionary lookup in the POST body with CSRF, and notices by GET', async () => {
    setCsrfToken('secret')
    const fetchMock = mockFetch(200, {})
    await api.lookupDictionary('private word')
    await api.dictionaryNotices()
    const [path, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(path).toBe('/api/dictionary/lookup')
    expect(init.method).toBe('POST')
    expect(init.headers).toMatchObject({ 'X-CSRF-Token': 'secret' })
    expect(init.body).toBe(JSON.stringify({ headword: 'private word' }))
    const [noticesPath, noticesInit] = fetchMock.mock.calls[1] as unknown as [string, RequestInit]
    expect(noticesPath).toBe('/api/dictionary/notices')
    expect(noticesInit.method).toBe('GET')
  })

  it('sends previous examples for diverse generation', async () => {
    setCsrfToken('secret')
    const fetchMock = mockFetch(200, {})
    await api.generateExample('sleep', ['I sleep early.'])
    const [path, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(path).toBe('/api/dictionary/example')
    expect(init.method).toBe('POST')
    expect(init.headers).toMatchObject({ 'X-CSRF-Token': 'secret' })
    expect(init.body).toBe(
      JSON.stringify({ headword: 'sleep', previous_examples: ['I sleep early.'] }),
    )
  })

  it('updates word training state with CSRF and strict boolean body', async () => {
    setCsrfToken('secret')
    const fetchMock = mockFetch(200, { id: 'word', is_excluded: true })
    await api.setWordTraining('word', true)
    const [path, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(path).toBe('/api/words/word/training')
    expect(init.method).toBe('PATCH')
    expect(init.headers).toMatchObject({
      'X-CSRF-Token': 'secret',
      'Content-Type': 'application/json',
    })
    expect(init.body).toBe(JSON.stringify({ is_excluded: true }))
  })

  it('marks a word learned with CSRF and a strict boolean body', async () => {
    setCsrfToken('secret')
    const fetchMock = mockFetch(200, { id: 'word', is_learned: true })
    await api.setWordLearned('word', true)
    const [path, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(path).toBe('/api/words/word/learned')
    expect(init.method).toBe('PATCH')
    expect(init.headers).toMatchObject({
      'X-CSRF-Token': 'secret',
      'Content-Type': 'application/json',
    })
    expect(init.body).toBe(JSON.stringify({ is_learned: true }))
  })

  it('combines review completion with learned and training state and supports the reviewed flag alone', async () => {
    setCsrfToken('secret')
    const expected = {
      edit_revision: 3,
      is_learned: false,
      is_excluded: false,
      is_reviewed: false,
      review_token: null,
    }
    const review = { expected, review_token: 'a'.repeat(32) }
    const learned = mockFetch(200, { id: 'word', is_learned: true, is_reviewed: true })
    await api.setWordLearned('word', true, true, review)
    let [path, init] = learned.mock.calls[0] as unknown as [string, RequestInit]
    expect(path).toBe('/api/words/word/learned')
    expect(init.body).toBe(JSON.stringify({ is_learned: true, is_reviewed: true, ...review }))

    const training = mockFetch(200, { id: 'word', is_excluded: false, is_reviewed: false })
    const undo = {
      expected: { ...expected, is_excluded: true, is_reviewed: true, review_token: 'b'.repeat(32) },
      review_token: 'c'.repeat(32),
    }
    await api.setWordTraining('word', false, false, undo)
    ;[path, init] = training.mock.calls[0] as unknown as [string, RequestInit]
    expect(path).toBe('/api/words/word/training')
    expect(init.body).toBe(
      JSON.stringify({
        is_excluded: false,
        is_reviewed: false,
        ...undo,
      }),
    )

    const reviewed = mockFetch(200, { id: 'word', is_reviewed: true })
    await api.setWordReviewed('word', true, review)
    ;[path, init] = reviewed.mock.calls[0] as unknown as [string, RequestInit]
    expect(path).toBe('/api/words/word/reviewed')
    expect(init.method).toBe('PATCH')
    expect(init.headers).toMatchObject({
      'X-CSRF-Token': 'secret',
      'Content-Type': 'application/json',
    })
    expect(init.body).toBe(JSON.stringify({ is_reviewed: true, ...review }))
  })

  it('turns error responses into ApiError with the server detail', async () => {
    mockFetch(401, { detail: 'invalid_credentials' })
    const error = await api.login('a', 'b').catch((e: unknown) => e)
    expect(error).toBeInstanceOf(ApiError)
    expect(errorMessage(error)).toBe('Неверный логин или пароль.')
    expect(errorMessage(new ApiError(409, 'word_exists'))).toBe(
      'Такое слово или выражение уже есть в словаре.',
    )
  })

  it('sends untrimmed passwords with CSRF and accepts a rotated session', async () => {
    setCsrfToken('old-csrf')
    const session = {
      user: {
        id: 'u',
        login: 'alice',
        is_admin: false,
        difficulty: 'medium',
        ai_translation_enabled: false,
      },
      csrf_token: 'new-csrf',
    }
    const fetchMock = mockFetch(200, session)
    await expect(api.changePassword(' old ', '😀😀😀😀😀😀😀😀😀😀😀😀')).resolves.toEqual(session)
    const [path, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(path).toBe('/api/auth/change-password')
    expect(init.headers).toMatchObject({ 'X-CSRF-Token': 'old-csrf' })
    expect(init.body).toBe(
      JSON.stringify({ current_password: ' old ', new_password: '😀😀😀😀😀😀😀😀😀😀😀😀' }),
    )
  })

  it('rejects a malformed session response after password change', async () => {
    mockFetch(200, { user: { id: 'u' } })
    await expect(api.changePassword('old', 'new password')).rejects.toThrow(
      'invalid_session_response',
    )
  })

  it('handles empty 204 responses', async () => {
    mockFetch(204)
    await expect(api.deleteWord('id')).resolves.toBeUndefined()
  })

  it('starts matching with the explicit en_ru direction and additive defaults', async () => {
    setCsrfToken('secret')
    const fetchMock = mockFetch(201, {
      id: 's',
      mode: 'matching',
      direction: 'en_ru',
      purpose: 'free',
      items: [],
    })
    await api.startTraining('en_ru', 10, 'matching')
    const [path, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(path).toBe('/api/training/sessions')
    expect(init.body).toBe(
      JSON.stringify({
        mode: 'matching',
        direction: 'en_ru',
        size: 10,
        purpose: 'free',
        include_new: true,
      }),
    )
    expect(init.headers).toMatchObject({ 'X-CSRF-Token': 'secret' })
  })

  it('sends all and training filters with the free purpose', async () => {
    const fetchMock = mockFetch(201, { id: 's', purpose: 'free', items: [] })
    await api.startTraining('en_ru', 'all', 'choice', {
      tag_ids: ['a', 'b'],
      progress_min: 100,
      progress_max: 158,
    })
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(JSON.parse(init.body as string)).toEqual({
      mode: 'choice',
      direction: 'en_ru',
      size: 'all',
      purpose: 'free',
      include_new: true,
      tag_ids: ['a', 'b'],
      progress_min: 100,
      progress_max: 158,
    })
  })

  it('sends scheduled options and returns the server session purpose', async () => {
    const session = {
      id: 's',
      mode: 'choice',
      direction: 'en_ru',
      purpose: 'scheduled',
      items: [],
    } as const
    const fetchMock = mockFetch(201, session)
    await expect(
      api.startTraining('en_ru', 10, 'choice', undefined, 'scheduled', false),
    ).resolves.toEqual(session)
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(JSON.parse(init.body as string)).toEqual({
      mode: 'choice',
      direction: 'en_ru',
      size: 10,
      purpose: 'scheduled',
      include_new: false,
    })
  })

  it('uses the preview endpoint with CSRF and sends its seed when starting', async () => {
    setCsrfToken('secret')
    const seed = '0123456789abcdef0123456789abcdef'
    const fetchMock = mockFetch(200, { count: 2, selection_seed: seed, unavailable_reason: null })
    const filters = {
      tag_ids: ['a'],
      progress_min: 10,
      order: 'progress_asc' as const,
      shuffle: true,
    }
    const preview = await api.previewTraining(
      'en_ru',
      'all',
      'matching',
      filters,
      'scheduled',
      false,
    )
    const [path, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(path).toBe('/api/training/sessions/preview')
    expect(init.method).toBe('POST')
    expect(init.headers).toMatchObject({ 'X-CSRF-Token': 'secret' })
    expect(JSON.parse(init.body as string)).toEqual({
      mode: 'matching',
      direction: 'en_ru',
      size: 'all',
      purpose: 'scheduled',
      include_new: false,
      ...filters,
    })
    await api.startTraining(
      'en_ru',
      'all',
      'matching',
      filters,
      'scheduled',
      false,
      preview.selection_seed,
    )
    const [, startInit] = fetchMock.mock.calls[1] as unknown as [string, RequestInit]
    expect(JSON.parse(startInit.body as string)).toMatchObject({ selection_seed: seed, ...filters })
  })

  it('sends reveal and skip mutations with CSRF and no payload', async () => {
    setCsrfToken('secret')
    const fetchMock = mockFetch(200, { outcome: 'skipped', delta: 0, progress: 5 })
    await api.revealAnswer('item')
    await api.skipItem('item')
    expect(fetchMock).toHaveBeenCalledTimes(2)
    for (const [path, init] of fetchMock.mock.calls as unknown as [string, RequestInit][]) {
      expect(path).toMatch(/^\/api\/training\/items\/item\/(reveal|skip)$/)
      expect(init.method).toBe('POST')
      expect(init.headers).toMatchObject({ 'X-CSRF-Token': 'secret' })
      expect(init.body).toBeUndefined()
    }
  })

  it('pins edits and subsequent actions to the displayed training revision', async () => {
    setCsrfToken('session-csrf')
    const fetchMock = mockFetch(200, {})
    const word = {
      headword: 'owl',
      translations: ['ночная сова'],
      transcription: null,
      example_en: null,
      example_ru: null,
      note: null,
    }
    await api.updateTrainingWord('item', { id: 'word-id', edit_revision: 3 }, word, 2)
    await api.answer('item', 1, 3)
    await api.answerText('item', 'ночная сова', 3)
    await api.answerVerbForms('item', 'went', 'gone', 3)
    await api.letterHint('item', '', 3)
    await api.revealAnswer('item', 3)
    await api.skipItem('item', 3)
    const [[path, edit], ...actions] = fetchMock.mock.calls as unknown as [string, RequestInit][]
    expect(path).toBe('/api/training/items/item/word')
    expect(edit.method).toBe('PATCH')
    expect(JSON.parse(edit.body as string)).toEqual(word)
    expect(edit.headers).toMatchObject({
      'If-Match': '"word-id:3"',
      'X-Training-Revision': '2',
      'X-CSRF-Token': 'session-csrf',
    })
    expect(actions.map(([url]) => url.split('/').at(-1))).toEqual([
      'answer',
      'answer',
      'answer',
      'hint',
      'reveal',
      'skip',
    ])
    for (const [, action] of actions) {
      expect(action.method).toBe('POST')
      expect(action.headers).toMatchObject({
        'X-Training-Revision': '3',
        'X-CSRF-Token': 'session-csrf',
      })
    }
  })

  it('reports network failures in plain words', () => {
    expect(errorMessage(new TypeError('Failed to fetch'))).toBe('Нет связи с сервером.')
  })

  it('bounds requests with a timeout signal and explains timeouts', async () => {
    const fetchMock = mockFetch(200, [])
    await api.listWords('', 'created_desc', 'active', [])
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(init.signal).toBeInstanceOf(AbortSignal)
    expect(errorMessage(new DOMException('late', 'TimeoutError'))).toContain('время ожидания')
  })

  it.each(['caller', 'timeout'])(
    'forwards %s abort while reading the body without AbortSignal.any',
    async (source) => {
      const caller = new AbortController()
      const timeout = new AbortController()
      vi.stubGlobal('AbortSignal', { timeout: () => timeout.signal })
      const reason = new DOMException(
        'cancelled',
        source === 'caller' ? 'AbortError' : 'TimeoutError',
      )
      vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => ({
        ok: true,
        status: 200,
        json() {
          const controller = source === 'caller' ? caller : timeout
          controller.abort(reason)
          init.signal?.throwIfAborted()
          return []
        },
      }))
      await expect(api.listAdminUsers(caller.signal)).rejects.toBe(reason)
    },
  )

  it('detaches fallback listeners after success and failure with a reused caller signal', async () => {
    const caller = new AbortController()
    const timeout = new AbortController()
    vi.stubGlobal('AbortSignal', { timeout: () => timeout.signal })
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json([]))
      .mockRejectedValueOnce(new Error('offline'))
    vi.stubGlobal('fetch', fetchMock)
    await expect(api.listAdminUsers(caller.signal)).resolves.toEqual([])
    await expect(api.listAdminUsers(caller.signal)).rejects.toThrow('offline')
    caller.abort()
    timeout.abort()
    for (const [, init] of fetchMock.mock.calls) expect(init?.signal?.aborted).toBe(false)
  })
})
