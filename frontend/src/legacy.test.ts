// Node built-ins are available at test runtime, but not in the app tsconfig.
// @ts-expect-error TS2591
import { readFileSync as readNodeFile } from 'node:fs'
// @ts-expect-error TS2591
import { runInNewContext as runNodeScript } from 'node:vm'
import { afterEach, expect, it, vi } from 'vitest'

const readText = (path: string) => readNodeFile(path, 'utf8') as string
const runScript = runNodeScript as (code: string, sandbox: object) => unknown
const legacyPath = 'public/legacy/'

afterEach(() => {
  document.body.textContent = ''
})

function node<T extends HTMLElement = HTMLElement>(id: string) {
  return document.getElementById(id) as T
}

function submit(id: string) {
  expect(node(id).dispatchEvent(new Event('submit', { cancelable: true }))).toBe(false)
}

function openLegacy(confirm = vi.fn<(message: string) => boolean>().mockReturnValue(true)) {
  const html = readText(legacyPath + 'index.html')
  document.body.innerHTML = new DOMParser().parseFromString(html, 'text/html').body.innerHTML
  const requests: FakeXhr[] = []
  class FakeXhr {
    method = ''
    path = ''
    body = ''
    status = 0
    responseText = ''
    headers: Record<string, string> = {}
    onload = () => {}
    ontimeout = () => {}

    open(method: string, path: string) {
      this.method = method
      this.path = path
    }

    setRequestHeader(name: string, value: string) {
      this.headers[name] = value
    }

    send(body: string) {
      this.body = body
      requests.push(this)
    }

    respond(status: number, data?: unknown) {
      this.status = status
      this.responseText = data === undefined ? '' : JSON.stringify(data)
      this.onload()
    }
  }
  runScript(readText(legacyPath + 'legacy.js'), {
    document,
    XMLHttpRequest: FakeXhr,
    window: { addEventListener: vi.fn(), confirm },
  })
  return function take(method: string, path: string) {
    const request = requests.shift()!
    expect([request?.method, request?.path]).toEqual([method, '/api' + path])
    return request
  }
}

const auth = { user: { login: 'student' }, csrf_token: 'csrf-test' }
const word = { headword: '<img src=x>', transcription: '/x/', translations: ['перевод'] }

it('routes only browsers without the module capability to the compatibility page', () => {
  const shell = readText('index.html')
  const parsed = new DOMParser().parseFromString(shell, 'text/html')
  const bootstrap = parsed.querySelector('script:not([src])')!.textContent!
  const replace = vi.fn()
  for (const scriptElement of [{}, { noModule: false }]) {
    runScript(bootstrap, {
      document: { createElement: () => scriptElement },
      location: { replace },
    })
  }
  expect(replace.mock.calls).toEqual([['/legacy/']])
  expect(parsed.querySelector('script[type="module"]')).not.toBeNull()
})

it('recovers session lookup, signs in, searches safely, pages and clears data on logout', () => {
  const take = openLegacy()
  take('GET', '/auth/me').ontimeout()
  expect(node('retry').hidden).toBe(false)
  node('retry').click()
  take('GET', '/auth/me').respond(401)
  expect(node('login').hidden).toBe(false)
  node<HTMLInputElement>('username').value = 'student'
  node<HTMLInputElement>('password').value = 'test-password'
  submit('login')
  const login = take('POST', '/auth/login')
  expect(JSON.parse(login.body)).toEqual({ login: 'student', password: 'test-password' })
  expect(node<HTMLInputElement>('password').value).toBe('')
  login.respond(200, auth)
  take('GET', '/words?training=all&q=').respond(200, Array(26).fill(word))
  expect(node('words').children).toHaveLength(25)
  expect(node('words').textContent).toContain('<img src=x> /x/ — перевод')
  expect(node('words').querySelector('img')).toBeNull()
  node('more').click()
  expect(node('words').children).toHaveLength(1)
  node('previous').click()
  expect(node('words').children).toHaveLength(25)
  node<HTMLInputElement>('query').value = 'мир & home'
  submit('search')
  take('GET', '/words?training=all&q=' + encodeURIComponent('мир & home')).respond(200, [word])
  node('logout').click()
  const logout = take('POST', '/auth/logout')
  expect(logout.headers['X-CSRF-Token']).toBe(auth.csrf_token)
  logout.respond(204)
  expect(node('login').hidden).toBe(false)
  expect(node('account').hidden).toBe(true)
  expect(node('words').children).toHaveLength(0)
})

it('binds dictionary reads to the active session and clears stale account UI on mismatch', () => {
  const take = openLegacy()
  take('GET', '/auth/me').respond(200, auth)
  const words = take('GET', '/words?training=all&q=')
  expect(words.headers['X-CSRF-Token']).toBe(auth.csrf_token)
  words.respond(403, { detail: 'csrf_failed' })
  expect(node('account').hidden).toBe(true)
  expect(node('account-name').textContent).toBe('')
  expect(node('login').hidden).toBe(false)
  expect(node('status').textContent).toBe('Войдите снова.')
})

it('creates a personal word with multiple translations and reloads the full dictionary', () => {
  const take = openLegacy()
  take('GET', '/auth/me').respond(200, auth)
  take('GET', '/words?training=all&q=').respond(200, [])
  node<HTMLInputElement>('query').value = 'other'
  submit('search')
  take('GET', '/words?training=all&q=other').respond(200, [])

  node('add-word').click()
  expect(node('home').hidden).toBe(true)
  expect(node('word-editor').hidden).toBe(false)
  node<HTMLInputElement>('headword').value = ' apple '
  node<HTMLTextAreaElement>('translations').value = ' яблоко \n \n плод, а не дерево '
  node<HTMLInputElement>('transcription').value = ' /æpəl/ '
  submit('create-word')
  const create = take('POST', '/words')
  expect(create.headers['X-CSRF-Token']).toBe(auth.csrf_token)
  expect(create.headers['Content-Type']).toBe('application/json')
  const saved = {
    headword: 'apple',
    translations: ['яблоко', 'плод, а не дерево'],
    transcription: '/æpəl/',
  }
  expect(JSON.parse(create.body)).toEqual(saved)
  create.respond(201, saved)
  take('GET', '/words?training=all&q=').respond(200, [saved])
  expect(node('home').hidden).toBe(false)
  expect(node('word-editor').hidden).toBe(true)
  expect(node<HTMLInputElement>('headword').value).toBe('')
  expect(node('word-notice').textContent).toBe('Слово добавлено.')
  expect(node('words').textContent).toContain('apple /æpəl/ — яблоко')
})

it('keeps the draft on validation, duplicate or network errors and clears it on cancel', () => {
  const take = openLegacy()
  take('GET', '/auth/me').respond(200, auth)
  take('GET', '/words?training=all&q=').respond(200, [])
  node<HTMLInputElement>('query').value = 'saved filter'
  node('add-word').click()
  const headword = node<HTMLInputElement>('headword')
  const translations = node<HTMLTextAreaElement>('translations')
  headword.value = 'apple'
  translations.value = ' \n '
  submit('create-word')
  expect(node('status').textContent).toBe('Введите слово и хотя бы один перевод.')
  translations.value = 'яблоко'
  submit('create-word')
  take('POST', '/words').respond(409, { detail: 'word_exists' })
  expect(node('status').textContent).toBe('Такое слово уже есть в словаре.')
  submit('create-word')
  take('POST', '/words').respond(422, { detail: [] })
  expect(node('status').textContent).toContain('Проверьте слово и переводы')
  submit('create-word')
  take('POST', '/words').ontimeout()
  expect(node('status').textContent).toContain('Не удалось выполнить запрос')
  expect(node('word-editor').hidden).toBe(false)
  expect(headword.value).toBe('apple')
  expect(translations.value).toBe('яблоко')
  node('cancel-word').click()
  expect(node('word-editor').hidden).toBe(true)
  expect(headword.value).toBe('')
  expect(translations.value).toBe('')
  expect(node<HTMLInputElement>('query').value).toBe('saved filter')
})

it('clears a private word draft if its session is no longer valid', () => {
  const take = openLegacy()
  take('GET', '/auth/me').respond(200, auth)
  take('GET', '/words?training=all&q=').respond(200, [])
  node('add-word').click()
  node<HTMLInputElement>('headword').value = 'apple'
  node<HTMLTextAreaElement>('translations').value = 'яблоко'
  submit('create-word')
  take('POST', '/words').respond(403, { detail: 'csrf_failed' })
  expect(node('account').hidden).toBe(true)
  expect(node('login').hidden).toBe(false)
  expect(node('word-editor').hidden).toBe(true)
  expect(node<HTMLTextAreaElement>('translations').value).toBe('')
})

it('uses server grading, lets a wrong choice be corrected and shows one final action after a skip', () => {
  const confirm = vi.fn<(message: string) => boolean>()
  const take = openLegacy(confirm)
  take('GET', '/auth/me').respond(200, auth)
  take('GET', '/words?training=all&q=').respond(200, [])
  submit('start')
  const start = take('POST', '/training/sessions')
  expect(JSON.parse(start.body)).toEqual({ mode: 'choice', direction: 'en_ru' })
  expect(start.headers['X-CSRF-Token']).toBe(auth.csrf_token)
  start.respond(201, {
    id: 'session',
    mode: 'choice',
    items: [
      { id: 'first', prompt: 'apple', options: ['яблоко', 'груша'] },
      { id: 'second', prompt: 'pear', options: ['груша', 'яблоко'] },
    ],
  })
  const options = () => node('options').querySelectorAll('button')
  options()[1].click()
  const wrong = take('POST', '/training/items/first/answer')
  expect(JSON.parse(wrong.body)).toEqual({ option: 1 })
  wrong.respond(200, { outcome: 'answered', correct: false, correct_option: 0 })
  expect(node('feedback').textContent).toBe('Неверно. Попробуйте ещё раз.')
  expect(node('next').hidden).toBe(true)
  expect(node('finish').hidden).toBe(false)
  options()[0].click()
  take('POST', '/training/items/first/answer').respond(200, { outcome: 'answered', correct: true })
  node('next').click()
  expect(node('prompt').textContent).toContain('pear')
  node('skip').click()
  take('POST', '/training/items/second/skip').respond(200, { outcome: 'skipped' })
  expect(node('finish').hidden).toBe(true)
  expect(node('next').hidden).toBe(false)
  expect(node('next').textContent).toBe('Завершить тренировку')
  expect(node('next')).toHaveFocus()
  node('next').click()
  const finish = take('POST', '/training/sessions/session/finish')
  node('next').click()
  expect(confirm).not.toHaveBeenCalled()
  finish.respond(200, { id: 'session', status: 'finished' })
  expect(node('training').hidden).toBe(true)
  expect(node('home').hidden).toBe(false)
  expect(node('training-notice')).toHaveFocus()
  expect(node('training-notice')).toBeVisible()
  expect(node('training-notice').textContent).toBe('Тренировка завершена.')
  take('GET', '/words?training=all&q=').respond(200, [])
  expect(node('training-notice').textContent).toBe('Тренировка завершена.')
})

it('confirms early finish separately and does not show success without a matching response', () => {
  const confirm = vi
    .fn<(message: string) => boolean>()
    .mockReturnValueOnce(false)
    .mockReturnValue(true)
  const take = openLegacy(confirm)
  take('GET', '/auth/me').respond(200, auth)
  take('GET', '/words?training=all&q=').respond(200, [])
  node<HTMLSelectElement>('exercise').value = 'input:ru_en'
  submit('start')
  take('POST', '/training/sessions').respond(201, {
    id: 'early',
    mode: 'input',
    items: [{ id: 'typed', prompt: 'яблоко', options: [] }],
  })
  node<HTMLInputElement>('answer').value = 'apple'
  const early = node('finish')
  expect(early.textContent).toBe('Завершить досрочно')
  early.click()
  expect(confirm).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('досрочно'))
  expect(node('training').hidden).toBe(false)
  expect(node<HTMLInputElement>('answer').value).toBe('apple')
  submit('typed')
  take('POST', '/training/items/typed/answer').respond(200, { outcome: 'answered', correct: false })

  early.click()
  take('POST', '/training/sessions/early/finish').respond(200, { id: 'other', status: 'finished' })
  expect(node('status').textContent).toContain('Не удалось подтвердить завершение.')
  expect(node('training-notice').hidden).toBe(true)
  expect(early).toBeVisible()

  early.click()
  take('POST', '/training/sessions/early/finish').respond(200, { id: 'early', status: 'finished' })
  take('GET', '/words?training=all&q=').ontimeout()
  expect(confirm).toHaveBeenCalledTimes(3)
  expect(node('training').hidden).toBe(true)
  expect(node('training-notice')).toHaveTextContent('Тренировка завершена.')
})

it('sends a typed answer and hides private data if the session expires', () => {
  const take = openLegacy()
  take('GET', '/auth/me').respond(200, auth)
  take('GET', '/words?training=all&q=').respond(200, [word])
  node<HTMLSelectElement>('exercise').value = 'input:ru_en'
  submit('start')
  const start = take('POST', '/training/sessions')
  expect(JSON.parse(start.body)).toEqual({ mode: 'input', direction: 'ru_en' })
  start.respond(201, {
    id: 'session',
    mode: 'input',
    items: [{ id: 'typed', prompt: 'яблоко', options: [] }],
  })
  expect(node('typed').hidden).toBe(false)
  node<HTMLInputElement>('answer').value = ' apple '
  submit('typed')
  const answer = take('POST', '/training/items/typed/answer')
  expect(JSON.parse(answer.body)).toEqual({ text: 'apple' })
  answer.respond(401)
  expect(node('login').hidden).toBe(false)
  expect(node('account').hidden).toBe(true)
  expect(node('prompt').textContent).toBe('')
  expect(node('words').textContent).toBe('')
})
