// This entry point runs untransformed in iOS 9 Safari. Keep syntax and DOM APIs ES5-era.
;(function () {
  'use strict'

  function node(id) {
    return document.getElementById(id)
  }

  var status = node('status')
  var csrf = ''
  var busy = false
  var words = []
  var page = 0
  var pageSize = 25
  var session = null
  var position = 0
  var terminal = false

  function setBusy(value) {
    busy = value
    node('account-controls').disabled = value
    node('login-controls').disabled = value
    node('retry').disabled = value
  }

  function request(method, path, body, expected, done) {
    if (busy) return
    setBusy(true)
    status.textContent = 'Загрузка…'
    var xhr = new XMLHttpRequest()
    xhr.open(method, '/api' + path, true)
    xhr.timeout = 20000
    if (body !== null) xhr.setRequestHeader('Content-Type', 'application/json')
    if (csrf) xhr.setRequestHeader('X-CSRF-Token', csrf)
    xhr.onload = function () {
      var data = null
      var code = xhr.status
      if (code !== 204) {
        try {
          data = JSON.parse(xhr.responseText)
          // A binding is required by ES5.
          // oxlint-disable-next-line no-unused-vars
        } catch (_error) {
          if (code === expected) code = 0
        }
      }
      complete(code, data)
    }
    xhr.onerror = xhr.ontimeout = function () {
      complete(0, null)
    }
    xhr.send(body === null ? null : JSON.stringify(body))

    function complete(code, data) {
      setBusy(false)
      status.textContent = ''
      if (code === expected) {
        done(data)
      } else if (code === 401 || (code === 403 && csrf)) {
        showLogin()
        if (path === '/auth/login') status.textContent = 'Неверный логин или пароль.'
        else if (path !== '/auth/me') status.textContent = 'Войдите снова.'
      } else {
        var detail = data && data.detail
        if (path === '/auth/me') node('retry').hidden = false
        if (code === 429) status.textContent = 'Слишком много попыток. Попробуйте позже.'
        else if (detail === 'not_enough_words' || detail === 'no_matching_words')
          status.textContent = 'Недостаточно слов для этой тренировки.'
        else if (path === '/words' && method === 'POST' && detail === 'word_exists')
          status.textContent = 'Такое слово уже есть в словаре.'
        else if (path === '/words' && method === 'POST' && code === 422)
          status.textContent = 'Проверьте слово и переводы: до 10 разных переводов по 200 символов.'
        else if (detail === 'session_finished' && session) {
          goHome('Тренировка уже завершена.')
        } else status.textContent = 'Не удалось выполнить запрос. Попробуйте ещё раз.'
      }
    }
  }

  function showLogin() {
    csrf = ''
    session = null
    words = []
    page = 0
    node('account').hidden = true
    node('account-name').textContent = ''
    node('query').value = ''
    node('words').textContent = ''
    node('word-count').textContent = ''
    clearWordEditor()
    wordNotice('')
    trainingNotice('')
    clearExercise()
    node('retry').hidden = true
    node('login').hidden = false
  }

  function enter(data) {
    csrf = data.csrf_token
    node('login').hidden = true
    node('retry').hidden = true
    node('account-name').textContent = data.user.login
    node('account').hidden = false
    goHome()
  }

  function restore() {
    request('GET', '/auth/me', null, 200, enter)
  }

  function loadWords() {
    if (busy) return
    var query = node('query').value
    node('words').textContent = ''
    node('word-count').textContent = ''
    node('previous').hidden = true
    node('more').hidden = true
    request(
      'GET',
      '/words?training=all&q=' + encodeURIComponent(query),
      null,
      200,
      function (rows) {
        words = rows
        page = 0
        renderWords()
      }
    )
  }

  function renderWords() {
    var list = node('words')
    list.textContent = ''
    var start = page * pageSize
    var end = Math.min(start + pageSize, words.length)
    for (var i = start; i < end; i++) {
      var word = words[i]
      var row = document.createElement('li')
      var headword = document.createElement('strong')
      headword.textContent = word.headword
      row.appendChild(headword)
      if (word.transcription) row.appendChild(document.createTextNode(' ' + word.transcription))
      row.appendChild(document.createTextNode(' — ' + word.translations.join(', ')))
      list.appendChild(row)
    }
    node('word-count').textContent = end
      ? start + 1 + '–' + end + ' из ' + words.length
      : 'Слова не найдены.'
    node('previous').hidden = page === 0
    node('more').hidden = end === words.length
  }

  function wordNotice(message) {
    var notice = node('word-notice')
    notice.hidden = !message
    notice.textContent = message
  }

  function clearWordEditor() {
    node('create-word').reset()
    node('word-editor').hidden = true
  }

  function closeWordEditor() {
    clearWordEditor()
    node('home').hidden = false
    node('add-word').focus()
  }

  function createWord(event) {
    event.preventDefault()
    if (busy || !csrf || node('word-editor').hidden) return
    var headword = node('headword').value.trim()
    var translations = node('translations')
      .value.split(/\r?\n/)
      .map(function (line) {
        return line.trim()
      })
      .filter(Boolean)

    if (!headword || translations.length === 0) {
      status.textContent = 'Введите слово и хотя бы один перевод.'
      node(headword ? 'translations' : 'headword').focus()
      return
    }
    if (translations.length > 10) {
      status.textContent = 'Можно добавить не более 10 переводов.'
      node('translations').focus()
      return
    }
    request(
      'POST',
      '/words',
      {
        headword: headword,
        translations: translations,
        transcription: node('transcription').value.trim() || null,
      },
      201,
      function () {
        closeWordEditor()
        wordNotice('Слово добавлено.')
        node('query').value = ''
        loadWords()
      }
    )
  }

  function trainingNotice(message) {
    var notice = node('training-notice')
    notice.hidden = !message
    notice.textContent = message
  }

  function goHome(message) {
    session = null
    clearExercise()
    node('training').hidden = true
    node('home').hidden = false
    trainingNotice(message || '')
    if (message) node('training-notice').focus()
    loadWords()
  }

  function clearExercise() {
    node('prompt').textContent = ''
    node('feedback').textContent = ''
    node('options').textContent = ''
    node('answer').value = ''
  }

  function showItem() {
    clearExercise()
    terminal = false
    var item = session.items[position]
    var prompt = node('prompt')
    prompt.textContent = position + 1 + ' / ' + session.items.length + ': ' + item.prompt
    prompt.focus()
    node('skip').hidden = false
    node('next').hidden = true
    node('finish').hidden = false
    node('typed').hidden = session.mode !== 'input'
    for (var i = 0; i < item.options.length; i++) addOption(item.options[i], i)
  }

  function addOption(label, index) {
    var button = document.createElement('button')
    button.type = 'button'
    button.textContent = label
    button.onclick = function () {
      answer('answer', { option: index })
    }
    node('options').appendChild(button)
  }

  function answer(action, body) {
    if (!session || terminal) return
    var itemId = encodeURIComponent(session.items[position].id)
    request('POST', '/training/items/' + itemId + '/' + action, body, 200, function (result) {
      var feedback = node('feedback')
      if (result.outcome === 'answered' && result.correct === false) {
        feedback.textContent = 'Неверно. Попробуйте ещё раз.'
        return
      }
      terminal = true
      feedback.textContent =
        result.outcome === 'unavailable'
          ? 'Слово больше недоступно.'
          : result.outcome === 'answered' && result.correct
            ? 'Верно.'
            : 'Задание пропущено.'
      node('options').textContent = ''
      node('typed').hidden = true
      node('skip').hidden = true
      node('next').hidden = false
      var last = position + 1 === session.items.length
      node('finish').hidden = last
      node('next').textContent = last ? 'Завершить тренировку' : 'Далее'
      node('next').focus()
    })
  }

  function finish() {
    if (!session || busy) return
    var id = session.id
    request(
      'POST',
      '/training/sessions/' + encodeURIComponent(id) + '/finish',
      null,
      200,
      function (result) {
        if (result && result.id === id && result.status === 'finished')
          goHome('Тренировка завершена.')
        else status.textContent = 'Не удалось подтвердить завершение. Попробуйте ещё раз.'
      }
    )
  }

  node('login').onsubmit = function (event) {
    event.preventDefault()
    if (busy) return
    var password = node('password')
    var body = { login: node('username').value, password: password.value }
    password.value = ''
    request('POST', '/auth/login', body, 200, enter)
  }
  node('retry').onclick = restore
  node('logout').onclick = function () {
    request('POST', '/auth/logout', null, 204, showLogin)
  }
  node('add-word').onclick = function () {
    if (busy || !csrf) return
    wordNotice('')
    status.textContent = ''
    node('home').hidden = true
    node('word-editor').hidden = false
    node('headword').focus()
  }
  node('cancel-word').onclick = function () {
    if (busy) return
    status.textContent = ''
    closeWordEditor()
  }
  node('create-word').onsubmit = createWord
  node('search').onsubmit = function (event) {
    event.preventDefault()
    wordNotice('')
    loadWords()
  }
  node('previous').onclick = function () {
    if (busy || page === 0) return
    page--
    renderWords()
  }
  node('more').onclick = function () {
    if (busy || (page + 1) * pageSize >= words.length) return
    page++
    renderWords()
  }
  node('start').onsubmit = function (event) {
    event.preventDefault()
    if (busy) return
    trainingNotice('')
    var exercise = node('exercise').value.split(':')
    request(
      'POST',
      '/training/sessions',
      { mode: exercise[0], direction: exercise[1] },
      201,
      function (data) {
        session = data
        position = 0
        node('home').hidden = true
        node('training').hidden = false
        showItem()
      }
    )
  }
  node('typed').onsubmit = function (event) {
    event.preventDefault()
    var text = node('answer').value.trim()
    if (text) answer('answer', { text: text })
  }
  node('skip').onclick = function () {
    answer('skip', null)
  }
  node('next').onclick = function () {
    if (busy || !session || !terminal) return
    if (position + 1 === session.items.length) finish()
    else {
      position++
      showItem()
    }
  }
  node('finish').onclick = function () {
    if (busy || !session || node('finish').hidden) return
    if (window.confirm('Завершить тренировку досрочно? Оставшиеся задания останутся без ответа.'))
      finish()
  }
  window.addEventListener('pageshow', function (event) {
    if (event.persisted) window.location.reload()
  })
  restore()
})()
