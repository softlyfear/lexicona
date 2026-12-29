# Архитектура Lexicona

Источник продуктовых требований — приватная `.local/spec.md` и утверждённые требования
в `.local/requirements/`. Этот файл содержит только инженерную карту.

- Backend: FastAPI → routers/deps → доменные функции и SQLAlchemy async → SQLite WAL.
- Миграции Alembic; одна БД, naive UTC. Авторизация cookie, CSRF на мутациях.
- Изоляция по owner_id; чужой объект возвращает 404. API всегда no-store.
- React SPA: TanStack Query, react-router, CSS Modules; сеть только через api.ts.
- Словарь сортируется сервером по allowlist: дата добавления, normalized_headword или
  progress в обе стороны; равенства — id ASC. Поиск q и sort хранятся в URL,
  фильтр training выбирает active/excluded/all; теги фильтруются по OR через повторяемые
  tag_id в API/URL; query key ['words', userId, sessionGeneration, q, sort, training,
  tagIds] с sorted/unique ID
  разделяет выдачи, invalidation ['words'] обновляет все порядки и области.
- Формы известных неправильных глаголов берутся из локального списка, без AI
  и словарного провайдера. `POST /api/dictionary/verb-forms` даёт предпросмотр.
  При добавлении или смене нормализованного headword отсутствующее поле `verb_forms`
  включает автоподстановку; `null` сохраняет слово без форм. При правке без смены
  headword пропуск поля сохраняет прежнее значение. Для распознанной формы настоящего
  времени `verb_base` показывает инфинитив, не меняя сохранённый headword.
- Один процесс отдаёт API и собранный frontend. Docker + Caddy — целевая поставка.
- Браузер без `HTMLScriptElement.noModule` получает `/legacy/`: статический
  ES5/XHR-клиент для входа, чтения и добавления слов и базовых онлайн-занятий
  choice/input. Он использует штатные cookie, CSRF и серверную проверку ответов,
  не сохраняет данные между загрузками и не входит в офлайн-кэш. Необязательный
  `X-CSRF-Token` на `GET /api/words` привязывает чтение к ожидаемой сессии, в том
  числе при смене аккаунта в другой вкладке.
- PWA: manifest, standalone, any/maskable PNG и apple-touch icon; install.ts сохраняет
  browser install prompt до открытия настроек. Settings вызывает системную установку
  либо показывает инструкции Android/iOS. Vite выпускает service worker со списком
  публичных файлов сборки; версия включает содержимое закэшированных public-файлов.
  API не попадает в Cache Storage. Установка и service worker требуют HTTPS за
  пределами localhost. Открытые клиенты проверяют обновление при возврате видимости,
  `online`, `pageshow`, `focus` и раз в 30 минут, но не чаще раза в 5 минут. Новый
  worker ставится через `skipWaiting`, активируется, удаляет старый кэш, забирает
  клиентов и перезагружает их на новую сборку. Первая установка страницу не
  перезагружает; принудительная перезагрузка может потерять несохранённый ввод.
- Офлайн: переключатель в настройках включает подготовку пакета на этом устройстве
  для текущего аккаунта. По умолчанию режим выключен. Готовность показана там же.
  `POST /training/offline-pack` с `version: 3` распределяет подходящие активные слова
  без отметки «выучено» по письменным заданиям RU→EN, выбору ответа EN→RU и RU→EN
  и списку повторения. Сохранённый размер обычной тренировки ограничивает каждый
  тип упражнения. Остальные слова с переводами входят в список повторения. При
  «Все» ограничения на число заданий по типу нет. Упражнения используют разные
  слова, имеют стабильные ID сессий и заданий, и не содержат ключей правильных ответов.
  Запрос без версии и версия 2 сохраняют прежнее направление письменных заданий.
  Изменение размера или версии обновляет неначатый пакет. В карточках для повторения
  используется список слов с переводами без записи попыток.
  IndexedDB хранит отдельный пакет, срок локального доступа и очередь для каждого
  аккаунта. Единственная запись старой версии мигрирует при первой записи её владельцем.
  Вход в другой аккаунт не читает и не удаляет очередь предыдущего. Явный выход
  удаляет только очередь выходящего аккаунта после подтверждения несинхронизированных попыток.
  Офлайн-сессии не подменяют обычную последнюю тренировку. Один терминальный ответ
  или пропуск на задание повторно отправляется по ID задания. Сервер проверяет
  ответ, версии слова и прогресса. После восстановления связи клиент отправляет
  очередь и при включённом режиме обновляет пакет. После атомарной локальной замены
  или удаления ненужного пакета клиент отмечает точные старые треки через
  `POST /training/offline-pack/retire`. Это идемпотентная метка админки, а не
  закрытие сессии: отложенные ответы по-прежнему проверяются, история не очищается.
  Выключение закрывает доступ к
  упражнениям и очищает пакет после отправки накопленных ответов. В офлайне озвучка
  использует локальные браузерные голоса, сохранённый выбор применяется при подключении.
  Без сети офлайн-экран открывается до ответа API. При проверке соединения после
  сбоя экран остаётся доступным до получения результата проверки сессии.
- Прогресс — целое 0..100, 100 — максимум; content_version защищает от устаревших
  вопросов, повторный ответ
  не должен повторно начислять прогресс. Правильный ответ решает сервер.
  Запись прогресса ограничена сверху 100; миграция 7a6666654fbe приводит старые
  значения выше 100 к 100.
  Публичный item (старт и продолжение) содержит word_id слова владельца либо null,
  если слово удалено. Этого достаточно, чтобы открыть существующий редактор.
  Ответ до проверки не отдаётся. Правка значения не подменяет уже выданное задание.
  Запрос занятия принимает include_learned, по умолчанию false. Включённый флаг добавляет слова
  с отметкой «выучено» в ту же выборку: теги, границы прогресса, порядок, размер, назначение и
  перемешивание сохраняются. Исключённые слова не входят ни как вопросы, ни как варианты.
  Флаг пишется в training_sessions.include_learned и в preferences.training; старый документ без
  поля остаётся действительным и читается как false. Только такое занятие принимает ответ по
  отмеченному слову и меняет его прогресс. Ответ не снимает отметку. Статистика «Выучено»
  по-прежнему считает прогресс не ниже 100.

Один speech.ts controller с useSyncExternalStore использует voiceschanged/ожидание2с,
language-only fallback, generation token отмены и length/rate watchdog (20с..10мин).
Сложность остаётся колонкой users.difficulty. Режим тренировки, направление, тип,
размер, порядок, теги, границы прогресса и включение выученных слов, а также озвучивание,
хранятся в nullable JSON
users.preferences (миграция b7d4e1a83c90) и приходят в UserOut.preferences. PUT
/api/auth/settings принимает difficulty и/или полный training и/или полный speech:
меняется только переданный раздел. Перекрывающиеся записи сверяют preferences_revision
и повторяют чтение, чтобы снимок одного запроса не затирал другой раздел и не
возвращал сложность, которую этот запрос не менял. Пустое тело
и невалидный раздел дают 422, null раздела очищает его. Повреждённый сохранённый раздел не попадает в ответ и не роняет /me.
Клиент дополнительно держит lexicona:training:v1:<user.id> и lexicona:speech:v1:<user.id>.
Если серверный раздел валиден, он побеждает. Если его нет, локальная копия один раз
заполняет аккаунт; ошибка записи оставляет выбор на этом устройстве. Следующее открытие
на другом устройстве читает аккаунт. Установка PWA и фильтры словаря не синхронизируются.
Источники и голоса для US, UK и RU выбираются раздельно. Старый общий `engine_en` заполняет
отсутствующие `engine_en_us` и `engine_en_gb` и остаётся источником для других английских
вариантов. Старый URI браузера используется для исходного en_locale, если отдельное значение
для этого региона ещё отсутствует.
При недоступном URI сначала выбирается голос нужного акцента, затем другой голос того же
языка. EN-US default,
rate 0.5/0.75/1/1.25/1.5, autoPrompt default on; недоступность и фактическая замена явно
показаны. Отдельные независимые флаги training_auto_advance и training_auto_check
по умолчанию выключены и пишутся тем же PUT отдельным скалярным полем.
Отдельный флаг `training_auto_mark_learned` по умолчанию выключен. При записи
положительного прогресса за упражнение переход с менее 100 на 100 сохраняет
`words.is_learned` в той же транзакции. Для офлайн-ответов применяется настройка
аккаунта на момент серверной обработки. Уже достигшие 100 слова не помечаются
задним числом; ручное снятие отметки при 100 не отменяется следующим ответом.
Отдельный флаг `word_review_mode` по умолчанию выключен и пишется тем же PUT
скалярным полем. Включённый флаг показывает в словаре «Режим разбора»: карточка
активного слова из текущей выборки с «Знаю» (`is_learned`), «Скрыть» (`is_excluded`)
и «Оставить». Решение применяется сразу через существующий PATCH; отмена возвращает
предыдущее состояние, а список обновляется после выхода из режима. При решении и отмене
API сверяет состояние карточки (ревизию редактора, флаги и `review_token`) в транзакции.
Токен сменяется при изменениях флагов; после потери ответа доступен повтор того же
действия с тем же токеном, пока пользователь остаётся в разборе. Он подтверждает решение,
если оно всё ещё последнее для этой карточки. Удалённые или изменившиеся
карточки пропускаются до обновления списка. `words.is_reviewed`
запоминает разобранные слова и не даёт повторному входу показать их снова; ручное
снятие выученности или возврат из исключённых эту отметку не сбрасывает.
Start/Next озвучивают только публичный prompt текущего item, RU→EN — русский,
cloze — masked EN. Ошибка/отказ не меняет обучение; route/hidden/logout/user switch
отменяет pending/active речь; открытие new/edit редактора тоже отменяет речь, сохраняя
изолированный new-редактор. В словаре EN-кнопка читает либо headword, либо
базовую форму глагола и все сохранённые варианты Past Simple и Past Participle
по порядку, без удаления повторов.
Backend/схема прежние; voice localService и ограничения
слышимости объясняются, fake/browser проверки отделяются от физических устройств.

Вкладка `/sounds`: UK 12 гласных + 8 дифтонгов + 24 согласных, US 12 + 5 + 24.
На телефоне четыре колонки квадратных карточек; от 720 px таблица занимает всю
ширину страницы, шесть колонок. На карточке символ IPA шрифтом Gentium (OFL,
`src/assets/fonts`) и обычное написание короткого слова с выделенными целевыми буквами.
Вся карточка — кнопка с видимым клавиатурным фокусом.
Локальный переключатель начинается
с `preferences.enLocale`, не меняет настройки и останавливает прежнюю речь.
Sound cards read a short word using only browser speech for the accent selected
on the page, including Android `en_GB`. They ignore saved voice IDs and prefer
the device's default local voice, another local voice, then another browser
voice for that accent. If no such voice is available, the page shows a message.
Other playback uses the saved speech preferences. There are no phoneme recordings.
service worker включает `/sounds`.

Подсказки RU/IPA используют отдельный read-only SQLite индекс pinned FreeDict+WikDict
eng-rus2025.11.23 (CC-BY-SA3.0), вне пользовательской БД. CLI python -m lexicona.dictionary
build проверяет SHA256, ограничивает archive/XML, отклоняет entities/чужие DTD и атомарно
заменяет индекс. Runtime проверяет source manifest/SHA и закрывает каждое соединение.
POST /dictionary/lookup принимает слово в body с auth/CSRF и не записывает raw query в URL;
exact case перед normalized/source ordinal. При matches=[] локально возвращаются до трёх
spelling_suggestions по близости написания (длина ±2); выбор варианта меняет headword и повторяет
lookup. Внешний перевод вызывается в asyncio.to_thread: по умолчанию DeepL Free, при его
сбое/отсутствии ключа — DeepSeek через OpenRouter;
provider=openrouter выбирает его напрямую. Фиксированный HTTPS chat/completions endpoint,
15с DeepL/60с LLM timeout, без redirects, ответ до64KiB и строгий JSON-разбор без duplicate keys.
Модель по умолчанию ~deepseek/deepseek-flash-latest, JSON schema, reasoning отключён.
DeepSeek возвращает 1..3 перевода и IPA запрошенного акцента. Lookups и IPA-only запросы
принимают `dialect` US/UK, при отсутствии используется US.
Если словарные совпадения есть, но ни у одного нет транскрипции, либо внешний перевод пришёл
без IPA, отдельный запрос OpenRouter возвращает IPA нужного акцента целиком для фразы.
Ответ добавляет machine_translation {provider,text,alternatives,transcription} и
machine_transcription. Сгенерированная IPA не становится FreeDict source_ref; словарные
переводы остаются, а форма подставляет IPA. Текст уходит DeepL, а при fallback также OpenRouter.
Сбой генерации IPA не отменяет уже найденный словарь или перевод. POST /dictionary/example отдельно генерирует через DeepSeek EN-пример и RU-перевод
с теми же auth/CSRF, transport limits и strict JSON; запись происходит только при submit слова.
Таймауты дают безопасный 504, ошибки провайдера — 503 без деталей. Если ключ не настроен,
явные запросы переводов, транскрипции и примеров с разрешённым доступом к ИИ возвращают
503 `ai_service_unavailable`, для администратора — `openrouter_key_missing`.
Ключ LEXICONA_OPENROUTER_API_KEY хранится только на сервере, Gemini удалён из активного кода.
Append/replace передают до 20 прежних EN-примеров (1..2000 символов) в JSON, просят существенно
изменить ситуацию/грамматику/лексику и используют temperature 0.9; переводы сохраняют temperature 0.
Точный case-insensitive повтор не изменяет поля; replace в UI явно называется «Заменить все примеры»,
а первая генерация — «Добавить пример с помощью ИИ».
Качество идиом, IPA и примеров не гарантируется. GET /dictionary/notices хранит raw
COPYING/teiHeader/credits/transformations, API no-store.
Word.source_refs — nullable JSON, migration c83917f0d52a additive; typed source_id/entry_id/
field/value сохраняют происхождение выбранных значений. Omitted PUT сохраняет только
ссылки на оставшиеся точные значения, [] очищает; index для manual save не нужен.
Downgrade при непустых refs отказывается терять provenance. Редактор явно добавляет
переводы, удаляя combining acute и точные дубли после его удаления; wiki-разметка
[[target|label]]/[[label]] очищается в lookup и built-in distractors. Части речи расшифровываются
в UI, headword имеет ручную EN-озвучку. Частотных данных в FreeDict нет, исходный порядок не
выдаётся за популярность. Редактор предпочитает IPA настроенного акцента во всех совпадениях.
В отсутствие подходящего варианта сохраняется прежний алгоритм подстановки из первой записи.
При нескольких разных IPA редактор предлагает выбрать одну из
всех словарных записей. Точные дубли объединяются, для выбранного варианта берётся ссылка
на первую запись с этим значением. При лимите в 20 ссылок приоритет у имеющихся ссылок
переводов. Поле можно править вручную и очищать. FreeDict не размечает диалекты. Точечные
справочные метки сверяются по слову и исходной IPA. Список также показывает «US» и «UK»
по характерным IPA-признакам или при наличии парной формы с различием в произнесении `r`
после гласной. Доступные названия этих вариантов указывают, что диалект вероятный.
При противоречивых или недостаточных признаках диалект не указывается: вариант показывается
только своей IPA, а индикатор справа от заполненного поля не отображается. При известном диалекте
справа показывается соответствующая метка. Кнопка генерации
у пустого поля подписана акцентом по умолчанию. Рядом с IPA озвучивается английский текст
слова голосом выбранного акцента, для общих или неопределённых вариантов действует default.
Метка сгенерированной IPA US/UK сохраняется в nullable
words.transcription_dialect (миграция eb7f79ed8af4) и видна в редакторе.
В списке слов диалект не подписан, но учитывается при выборе голоса.
Старый PUT без поля сохраняет метку при неизменных нормализованном слове и IPA.
При ручном изменении IPA или выборе словарной IPA редактор очищает прежнюю сохранённую
метку. Вероятные метки из списка не сохраняются. README и notices API сохраняют атрибуцию.
Late responses по-прежнему отбрасываются, а будущий экспорт переносит refs/notices.
Данные индекса и выбранные производные значения не получают MIT лицензию кода;
ручные записи не помечаются источником автоматически.

Личные tags принадлежат owner и уникальны по NFC/casefold/схлопнутым пробелам,
без подмены ё/е и пунктуации; до 20 тегов на слово, имя 1..80 code points.
WordIn.tags содержит имена, WordOut.tags — id/name; PUT без tags сохраняет связи,
[] снимает все, GET /tags даёт личный справочник. Составные owner-FK word_tags
и additive migration a71b3c9d8201 защищают данные; downgrade при непустых тегах отказывает
без потерь. Правка тегов косметическая для обеих версий и прогресса. GET /tags имеет
query key ['tags', userId, sessionGeneration] в словаре; сохранение слова
инвалидирует words и tags. New-редактор сохраняет
изолированный вид, включая поля тегов; нормализация Unicode согласована с backend.

Открытая регистрация без приглашений и email согласована 2026-11-30 и заменяет
прежнее решение о закрытом создании аккаунтов. `GET /api/auth/csrf` выдаёт отдельный
предварительный токен, `POST /api/auth/register` с ним создаёт только обычного
пользователя. Логин новых аккаунтов — 3–32 ASCII-буквы, цифры или `_`, регистр не
важен; существующие логины не меняются. Имя и пароль — 1–80 и 12–128 символов
соответственно. После регистрации пользователь входит в аккаунт явно. В одном
процессе действует общий лимит попыток регистрации до хеширования пароля.

Администрирование использует обычную cookie-сессию и живую проверку `is_admin`.
`GET /api/admin/users` отдаёт только метаданные аккаунтов и сложность.
Список аккаунтов локально фильтруется по логину, отображаемому имени и статусу,
а ссылки карточки открывают «Слова», «Теги» или «Тренировки» с явно выбранным
аккаунтом через `?account=...`. Селектор аккаунта в этих вкладках тоже ищет по
логину и имени; параметр только предвыбирает цель и очищается при ручной смене,
поиск слов остаётся в памяти. `PATCH /api/admin/users/{id}`
меняет исключительно блокировку обычного аккаунта с CSRF и проверкой origin.
Блокировка отзывает сессии, запрещает новый вход и не удаляет данные.
Роль меняется только из CLI: `lexicona-admin set-admin LOGIN` атомарно оставляет
одного администратора из существующих незаблокированных аккаунтов.

`PATCH /api/admin/users/{id}/profile` updates the supplied display name and/or
difficulty only. `GET /api/admin/users/{id}/password` returns the target regular
account's recoverable encrypted password copy (or null when absent or
undecryptable) from one admin read snapshot. `POST /api/admin/users/{id}/password`
sets a new password for another regular account without an old-password
confirmation and revokes that account's sessions. Both password routes keep the
regular non-self target rule, CSRF/same-origin checks on the mutation, and
`no-store`. Argon2 runs outside the SQLite write lock; the transaction rechecks
the live session, role and target and commits hash/cipher changes, session
revocation and a content-free `password_reset` audit event together.
Passwords remain Argon2 hashes for authentication. A nullable Fernet-encrypted
copy in `users.password_cipher` is updated on registration, successful login,
self password change, admin reset and CLI password writes; existing accounts gain
a copy at their next successful login. The key comes from
`LEXICONA_PASSWORD_VIEW_KEY` or a persistent 0600 `.password-view-key` file next
to SQLite. Stored copies are never logged, cached, or exposed outside the admin
endpoint; migration `b8f1c2d4e6a7` is additive and downgrade refuses nonempty
copies.

`GET` and `PATCH /api/admin/users/{id}/preferences` expose only validated
account preferences and their revision. PATCH rejects a stale revision (412)
and training tags outside the selected account (404), preserves omitted
sections, and commits a content-free `preferences_update` audit event.
The admin form does not load or play another account's voices. It preserves
stored voice identifiers when editing other speech settings.

The admin Tags tab uses the selected account's tag projection. Create and
rename share the existing NFC/whitespace and casefold rules. Rename keeps tag
IDs and advances the edit revision of linked words. Delete requires that the
tag is not linked to any word or selected in saved training preferences.
Rename and delete compare the original name in the request body; writes and
content-free tag audit events commit together.
The tag's words and candidates use the owner-scoped word search with an
optional `tag: {id, linked}` filter. `PATCH /words/{word_id}/tags/{tag_id}`
compares the reviewed tag name and word `If-Match` token under the write lock.
It updates only that link; a change advances the word edit revision and
appends a word update audit event. It does not change training state.

The admin word progress panel shows the current score and SRS schedule.
A confirmed reset with its snapshot token zeros score and SRS atomically,
advances the SRS and eligibility versions, and records a content-free audit
event. It preserves learned/excluded flags, word content, and completed
answers; older open online/offline items cannot restore the reset progress.
Separately, `PATCH /words/{word_id}/progress` uses the same snapshot token to
set the visible score to a strict integer from 0 to 100. A changed score
advances a private manual-score revision used by the snapshot token and
appends a word update audit event. This invalidates earlier score and reset
snapshots even when the score is changed back. It does not change SRS, answer
history, content, flags, or item eligibility versions. Eligible attempts
still apply their normal deltas; new sessions use the new score for any
selected score filters.

The admin word editor saves learned/excluded flags separately from content.
`PATCH /api/admin/users/{user_id}/words/{word_id}/state` compares both expected
flags and the edit token under the write lock. Exclusion transitions advance
the eligibility version; both actions preserve score and SRS. Changed flags
append an existing content-free word update audit event.

The admin Training tab pages the selected account's sessions and reads
only aggregate completion and first-attempt results. Confirmed finish is
limited to active online sessions, uses the regular finish transition, and
commits with an audit event. It never rewrites submitted answers, progress,
or historical results. Offline sessions are read-only to preserve queued
attempts.

## Business data console — architecture and roadmap

The updated user approval covers administrative access to supported business
rows, not an unrestricted SQLite browser. The existing account-management
routes remain as described above; each addition below needs its own accepted
contract and implementation. Private owner routes remain owner-scoped even
for an admin. An admin is the actor, never the target's impersonated session.

- Use a **server-owned, deploy-reviewed allowlist** as the console's resource
  configuration. Key entries by a fixed public resource name, not a physical
  table name. Each entry defines its backing table(s) or view, how it joins to
  the target owner, the explicit read DTO/column projection, permitted search
  filters/sort keys and page limits, and a map of permitted action IDs to
  strict input DTOs and named application handlers. Each action declares its
  editable fields, precondition, confirmation policy and audit action. Lists
  and details may intentionally have different projections. An optional later
  capability catalog may expose only safe UI metadata (public names, labels
  and actions), never schema inspection or model serialization. Configuration
  is code-reviewed, not editable in the console; routes and handlers enforce
  it even when called without the UI. Unlisted resources, fields (including
  filters/sorts), joins and actions are denied. Adding a DB column does not
  expose it. Use typed queries with bound values, not reflection, string-built
  SQL, or generic ORM attribute assignment.
- Editing is an explicit action on a selected account and row, with the
  snapshot's precondition and a visible target. Validate allowlisted inputs
  and apply them through the same business services used by the app. Preview
  or explain irreversible effects before confirmation; recheck current
  permission, version and invariants at commit time. No inline autosave,
  batch actions or background retries. Start with the admin authorization,
  transaction, conflict and content-free audit patterns below; later editors
  specify their own tokens and audit events, not a generic write interceptor.
- Beyond the allowlist: no raw SQL, credential/hash/secret access, authentication
  sessions, filesystem browsing, arbitrary table navigation, row ownership
  reassignment, or override of answer verification and historical invariants.
  Public training projections must not disclose unrevealed answer keys. The
  console cannot make updates to every physical row or column just because
  the administrator can see its corresponding business record.
- Phases (roadmap, not an active-ticket list):
  1. **ADMIN-002 — Words and word/tag links:** complete the owner-selected
     CRUD slice below. Existing account metadata serves the selector; no
     additional account actions, standalone tag editor or generic grid engine.
  2. **Accounts/settings + standalone tags:** extend the existing account
     metadata/blocking surface with reviewed fields such as display name and
     known difficulty/preferences sections through typed settings validation
     and revision checks. Name, difficulty, and replacement of another regular
     account's password and admin-only viewing of the encrypted password copy
     are implemented; no auth-session, role or raw preferences JSON editing.
     Add owner-scoped tag actions only after specifying normalized uniqueness
     and the effects on linked words/settings.
  3. **Word progress:** project progress and SRS state. Allow explicit
     score-only edits and a confirmed reset through the canonical SRS rules
     with current state/version checks; no raw counter/stage/due-date overrides
     or fabricated attempts.
  4. **Training sessions/results:** owner-scoped bounded session and result
     projections; allow only reviewed lifecycle actions such as finishing an
     eligible active session via the existing finish rules. Verified outcomes
     and first-attempt events remain immutable; any later correction feature
     needs a separate explicit domain contract for statistics and progress,
     not edits to correct options, verdicts, deltas or snapshots.
- **CRUDAdmin decision: do not adopt.** The supplied finding of separate
  auth/docs is not evidence that it can reuse Lexicona's live SQLite auth
  boundaries, CSRF, projections, domain writes and atomic audit. Even if
  generated CRUD can be restricted, those paths still need project-owned
  handlers and the existing SPA needs target-aware forms. There is no material
  fit for this slice or a demonstrated saving for the later sections under
  the minimal-dependency preference. Reconsider only if version-specific
  evidence shows secure reuse of these contracts with materially less code.

### Admin dictionary — API and invariants

- The dedicated admin Words tab and API below work for one explicitly selected
  existing account (including blocked accounts and the admin's own account).
  Actor and target owner are separate. No bulk, account/settings changes,
  progress/status controls, training session/results or standalone tag edits
  in this slice.
- Reuse a small owner-parameterized dictionary service in `application/` for
  list/detail and create/replace/delete; share the existing `WordIn` rules,
  projection and tag helpers without importing router handlers into the
  service. The service runs inside the caller's transaction; it may flush but
  never begins, commits or rolls it back. Keep the existing personal routes,
  responses and duplicate rules (check on create or changed normalized
  headword; unchanged legacy duplicates remain editable).
- Admin reads: begin a real SQLite `BEGIN DEFERRED` before `current_auth`
  and the live role check; check target existence and fully materialize the
  owned data, including translations and tags, in that same snapshot. Admin
  writes: check origin using `check_origin`, take `BEGIN IMMEDIATE` on a fresh
  request session before any DB-backed authentication, then run `current_auth`
  (including CSRF), check live `is_admin`, target existence and the edit
  precondition, mutate, flush, build the response and append the audit event.
  Commit once before responding. No `CurrentAuth` dependency that preloads
  ORM state for these routes, no relock or second snapshot, no post-commit
  reads for the response and no external I/O inside either boundary. Any
  mutation, audit or commit failure rolls back the unit; lock contention maps
  to `503 database_busy`. A read authorized in an older snapshot can finish
  after revocation; a write admitted before revocation can commit first.
- API base: `/api/admin/users/{user_id}`. `POST /words/search` is a read-only
  search over all word states, using the canonical normalized EN/RU
  headword/translation search. JSON `{q?, offset?, limit?}` defaults to
  `""`, `0`, `50`; max q length 200, offset a nonnegative SQLite-safe integer,
  limit 1–100. Order by `created_at DESC, id ASC`; return
  `{items, next_offset}` (`null` at end). Offsets are snapshot-local; concurrent
  inserts/deletes can shift pages. POST keeps private search text out of
  access-log URLs; use the read boundary plus origin and CSRF checks. `GET /tags`
  returns the selected owner's `TagOut[]`, not the caller's personal tags.
  `GET /words/{word_id}` and `POST /words` return the admin word projection
  (`WordOut` plus `edit_token`) with 200 and 201 respectively; search items
  use the same projection. `POST /words` takes `WordIn`;
  `PUT /words/{word_id}` takes `{word: WordIn, confirm_reset?: boolean}` and
  returns the same projection with 200; `DELETE /words/{word_id}` returns 204
  and has no body. Admin inputs reject unknown fields, including `owner_id`
  and direct progress/version/state overrides. Resolve targets and words by
  selected owner (404 for missing target/word or mismatched word); distinguish
  `401 not_authenticated`, `403 admin_required` and `403 csrf_failed`.
  Responses stay `no-store`; no request body or dictionary text in audit logs.
- Use a separate additive `words.edit_revision` integer, initialized to 1
  for existing and new words. `updated_at` is a parent-row `onupdate`, which
  can miss translation-only and tag-only edits and can change on training
  writes; `content_version` deliberately ignores cosmetic edits. Every
  successful canonical PUT (owner or admin, including an identical submit)
  increments the edit revision in the same writer transaction. Training
  answers and separate learned/excluded toggles do not increment it. Admin
  PUT/DELETE require one exact strong `If-Match` copied from the server's
  `edit_token` (`"<word_id>:<edit_revision>"`, including quotes). Missing:
  `428 word_precondition_required`; wildcard, weak, multiple or malformed:
  `422 invalid_word_precondition`; mismatch on an owned word:
  `412 word_changed`. Check under the writer lock before effects. SPA uses
  the token of the snapshot the draft/confirmation was based on, never one
  refreshed in the background. This protects admin operations from prior
  edits, not later writes from the unchanged, unversioned personal API.
- Preserve `WordIn` omitted/empty tag and source-ref semantics, transcription
  dialect, owner-scoped provenance/relations and existing deletion behavior.
  A normalized headword, translation-set, or verb-form change advances
  `content_version` without changing the score, SRS schedule, or learned/excluded
  flags. The older `confirm_reset` field is accepted but ignored. Reordering,
  case, and other cosmetic edits leave training versions unchanged. Existing
  training semantics remain: stale offline content is unavailable, an already
  open online snapshot can still be answered without progress/SRS credit, and
  deletion leaves historical snapshots/results while preventing grading of open
  items. Progress is deliberately not the edit precondition. Reset is a
  separate operation.
- One additive audit table `admin_word_audit`: ID, naive UTC timestamp, actor
  account ID, target account ID, word ID, and constrained action
  `create|update|delete`. IDs are historical values, not foreign keys that
  cascade or block deletion. Exactly one append-only application event per
  committed admin mutation (including accepted no-op PUT); none for reads or
  failures. No before/after values, text, search terms, credentials, or
  audit-facing API/UI. Use Alembic; downgrade must refuse to discard nonempty
  audit data. The log survives restart and word deletion, but is not a
  read-access log, an undo facility or tamper-proof against database operators.
- SPA: `/admin/words` beside `/admin/users`, guarded by the same live admin
  lifecycle. No default target; account links may preselect an explicit target via
  `?account=`, which is cleared on a manual switch. The accounts list and account
  picker filter loaded login/display-name/status metadata; show the selected
  account in the editor and delete/reset confirmations. Reuse `WordForm` in manual-only mode: no normal
  `/words` duplicate preflight, `/tags`, dictionary/AI lookup or generation,
  or speech (which can use a remote voice). Use target tags and the server's
  `word_exists` result. Keep text, drafts and search in memory only, not URL,
  persistent storage, offline packs, or queued writes. Scope queries and late
  mutation callbacks by actor/session revision, target and view generation;
  cancel reads, drop previous data/drafts, and hide content on switch,
  logout, observed role loss or offline/suspended state. Voluntary account
  and navigation changes confirm before discarding dirty drafts. Loss of
  authorization or connectivity still hides the editor without prompting. Revalidate online
  access on focus and periodically while visible; no claim of instant
  revocation in the browser or recall of data already delivered. On `412`,
  offer fresh details and require explicit reapply/reconfirmation, never silently
  replay a draft with a new token. After timeout/unknown outcome refetch instead
  of auto-retrying mutations: a request already sent may have committed.

### Current account and dictionary behavior

Профиль и смена пароля находятся на /settings, login в шапке ведёт туда. Смена через
POST /auth/change-password требует current_password и CSRF; новый пароль — 12..128
Unicode code points без trim/нормализации. Argon2 работает в thread pool, короткий CAS
по старому hash и живой session атомарно отзывает прежние сессии и создаёт новую cookie/CSRF.
Login записывает сессию только при сохранении проверенного hash, защищая от старой проверки.

Frontend сериализует login/logout/change-password вместе с обработкой ответа. Поздняя
ротация отзывается /logout с её CSRF до следующего login; revision защищает cache.
Один boolean require-explicit-login в sessionStorage запрещает auto-restore после выхода
или неуспешного cleanup даже после reload; снимается только успешным явным входом.
Секретов/слов в storage нет. При утрате ответа /me согласует CSRF, но не подтверждает
смену пароля; UI не заявляет успех без подтверждённого ответа.

Исключение слова из обучения — отдельный is_excluded, не удаление и не автоматическое
действие при 100%. PATCH /words/{id}/training атомарно меняет флаг и увеличивает
training_version только при фактическом переходе, сохраняя progress/content_version.
Новые занятия выбирают активные слова для targets и distractors; items хранят snapshot
word_training_version. Eligibility проверяется в write path: несовпадение поколения или
исключённое слово закрывает открытый item как unavailable без ответа и дельты, включая
после возврата слова. Ранее принятый терминальный результат сохраняется при replay.
UI показывает реальный процент, визуальную шкалу и aria-valuenow ограничивает 100,
а aria-valuetext сообщает фактическое значение.

Dictionary filters use a native details disclosure with an active count and show
non-default sort, scope, and removable selected tags outside it. Translations are
shown in saved order as comma-separated text without a visual ranking. Each word
has one playback control for all its translations in saved order (long lists are
split into sequential requests at translation boundaries) and a keyboard-accessible
ellipsis disclosure for labeled learned/exclude/restore/edit/delete actions. On narrow screens the
progress meter is in the expanded row; wide rows align headword, meanings, and progress.
Learned and excluded statuses remain visible when it is closed. Static tag badges
are separate from interactive tag selectors. The word list scrolls in Layout.main;
page/list keep their natural content height. On desktop the dictionary header stays
sticky. On phones only search, add, and the compact filters control stay sticky
during ordinary browsing. In short viewports the selection header scrolls with the
list. Expanded filters and long sets of active filter chips have bounded scroll areas.
Toolbar controls wrap for enlarged text; focus margins keep word actions visible.
Route/editor changes reset main scrolling; URL filter changes preserve it.
Speech buttons use inline SVG.
The personal dictionary's explicit selection mode sends one
`POST /api/words/bulk` for 1–500 displayed words. The server verifies CSRF,
origin, live session and all owner-scoped IDs under a single SQLite write
transaction. Delete uses the existing cascades; exclude and learned use
the same state transitions as the individual controls. An owner-scoped
`Idempotency-Key` receipt commits with the operation and permits identical
replay for 24 hours. Mixed-owner or missing IDs apply no changes. The UI
does not automatically retry or queue bulk writes offline.
Создание и редактирование слова открывают отдельный редактор внутри страницы, скрывая
выдачу/фильтры; отмена или успешное сохранение возвращают прежние q/sort/training/tag_id из URL.
Optional fields in the dictionary editor are disclosures. Its mobile action bar
sits outside the scrolling fields. The save notice can open the returned word
snapshot even when it does not match the current filters. Action success notices
auto-dismiss after 3 seconds; destructive confirmations use the themed in-app
modal dialog instead of browser prompts.
Личный редактор (в словаре и тренировке) отправляет `If-Match` исходной ревизии
`edit_revision`. Несовпадение даёт `412 word_changed` и не стирает черновик.
Начисление прогресса не меняет эту ревизию. Старые API-клиенты могут опустить заголовок.

SQLite-миграции выполняются в одной BEGIN IMMEDIATE-транзакции с foreign_keys=OFF
только на отдельном соединении миграции; foreign_key_check выполняется до commit,
при дефекте схема/данные/версия откатываются, затем FK включаются. Это сохраняет дочерние
строки при batch-пересоздании words. Downgrade отказывается терять новые состояния
или progress>100; перед обновлением требуется согласованная backup-копия с учётом WAL.

Не переносить слоистую архитектуру бота, Redis и очереди в этот небольшой сервис
без отдельного обоснования. Структура и команды подробно описаны в AGENTS.md.


Учебные режимы choice и input поддерживают EN→RU/RU→EN. Для input ожидаемые строки
и prompt фиксируются при старте; клиент получает допустимые ответы после ответа или
явно запрошенного раскрытия.
Сравнение и TYPED-дельты вычисляет сервер. Запись результата и начисление прогресса —
одна транзакция с CAS для item и проверкой content_version в write path.

Размер занятия — строгий JSON integer >=1 без фиксированной верхней границы
либо literal "all", default 10.
Сервер возвращает максимум запрошенного числа уникальных активных пригодных слов;
all возвращает весь пригодный набор. UI сохраняет requestedSize
только в состоянии экрана и объясняет сокращённый числовой набор через items.length;
для all показывает фактическое количество всех подходящих слов.
Presets 5/10/20/30/50/75/100/125/150 и свободный ввод управляют одним размером.

POST /training/sessions/preview accepts the same SessionIn as start plus optional
32-hex selection_seed. It returns only count, selection_seed and nullable
unavailable_reason. Preview and start share owner-scoped filtering and selection;
preview never writes sessions, items or missing schedules. A local seeded RNG
stabilizes target ordering/shuffling/matching; options and correct indices retain
SystemRandom. Start accepts the shown preview seed. Pool changes, including a due
time crossing now, can change the eventual start result. The frontend query key
includes the whole setup; invalid/loading/error/empty previews disable Start,
stale counts are hidden and failed previews have retry. All requests use auth,
CSRF and no-store; no schema or persistent preview-token state is introduced.

Difficulty settings use one five-option native select and a gain/penalty table
for the confirmed level, in two columns when space permits. Saving locks the
selector; errors keep confirmed values. Only future sessions use a changed level.

Targets отбираются по OR личных tag_ids и включительному progress_min/max>=0,
без max100, затем случайно; least-known больше не применяется. Пустые границы
не ограничивают отбор; Python int сравнивается с progress без SQL overflow.
Choice distractors смешивают активные личные слова и до 120 случайных записей pinned dictionary,
загружаемых через asyncio.to_thread; targets остаются строго личными и проходят фильтр. Builtins
не создают Word/progress и не попадают в словарь. Общие смыслы/headword и нормализованные дубли
исключаются, combining acute удаляется. При недоступном индексе остаётся personal-only fallback.
Фильтры действуют при создании snapshots и не проверяются
повторно при ответе; прежние content/training versions и CAS сохраняются. Новая схема
не нужна, all материализует весь пригодный набор в одной транзакции существующего процесса.

Новые choice-сессии имеют ровно6 однозначных вариантов, включая один правильный.
Неоднозначный/недостаточный пул не создаёт неполные задания. При ответе option проверяется
по длине owned snapshot options, поэтому прежние4-option задания продолжают работать.
UI shortcuts ограничены фактической длиной snapshot, новые задания поддерживают1–6.

Matching запускается только EN→RU и использует существующие TrainingItem без новой схемы.
Каждые позиции 0–7, 8–15 и т.д. образуют группу до восьми пар с общим случайным списком
уникальных primary RU-переводов; correct_option хранится отдельно для каждого EN-prompt.
Совпадения normalized headword, primary translation или любого смысла внутри группы исключаются.
Ответ проходит тот же AnswerIn/CHOICE/CAS/version/replay/SRS write path, что и choice; reveal
возвращает correct_option, skip не раскрывает ответ. Группы показываются последовательно
в двух колонках, завершение группы не вызывает API и не начисляет дополнительный прогресс.
Клиент определяет границы группы по длине snapshot options, поддерживая прежние группы
до четырёх пар и последние неполные группы без изменения схемы.

Карточки и cloze удалены из выбора и запуска новых занятий: POST /training/sessions
отклоняет mode=cards/cloze с 422;
answer/reveal/skip и Run сохраняют поддержку legacy snapshots.
Сервер по-прежнему валидирует сочетания mode/direction. Чистая mask_example допускает ровно одно
целое вхождение headword/фразы в личном example_en, учитывая NFC, регистр, whitespace и апострофы,
без морфологии и fuzzy matching. Для ответа используются normalize и TYPED-policy, как в input.

Сохранённые карточки используют server-only snapshot оборота; reveal фиксируется отдельно и не
начисляет прогресс. После раскрытия первая самооценка grade закрывает item через CAS.
Дельты карточек используют CHOICE-policy: again отрицательная, hard 0, good/easy
положительная. Самооценка не является объективным correct и не входит в метрику точности.

TrainingItem.outcome хранит терминальный answered/assisted/skipped/unavailable; NULL — открытый
item, включая исправляемую первую ошибку. В choice/input/legacy cloze первая ошибка применяет
дельту и SRS один раз; последующие ответы имеют delta=0, не меняют SRS, а правильный закрывает item.
answered_at фиксирует первую попытку, CAS разделяет первую и повторные. При исправляемой
ошибке UI показывает обратную связь без правильного ответа; переход «Далее» вторичен.
Подтверждённый или явно раскрытый сервером ответ показывается текстом. Итог учитывает terminal
outcomes; промежуточные ошибки не добавляются как отдельные завершённые задания.

`srs.py` и one-to-one `WordProgress` хранят отдельное от видимого процента расписание:
stage 0..6, due_at, has_review, last_review_at, счётчики и progress_version. Миграция
b7d42f0e9a61 создаёт начальные строки для существующих слов; TrainingSession.purpose и
TrainingItem.word_progress_version фиксируют назначение занятия и снимок версии SRS.

POST /training/sessions принимает purpose=scheduled|free (default free) и include_new.
Scheduled случайно берёт due, затем максимум 10 новых; пустая выдача — 409 no_scheduled_words.
Free сохраняет прежние фильтры и случайный отбор, не меняя SRS. Только terminal answered
в scheduled применяет grade и интервалы 10 минут либо 1/3/7/14/30/60 дней; assist, skip,
unavailable, reveal и replay расписание не меняют. Смысловая правка сбрасывает SRS и повышает
progress_version; stale межсессионный ответ получает 409 PROGRESS_CHANGED без записи результата.

TRAIN-009 добавляет status/finished_at/requested_size занятия и nullable SET NULL word_id
для сохранения snapshots после удаления слова (миграция e65adf970121). Latest выбирает строго
последнюю owner-сессию по created_at/id, не ищет более старую незавершённую. Это UI/read-модель,
не уникальность всех исполнимых старых сессий. Finish идемпотентен, SQL write guard запрещает
новый эффект в finished. Resume возвращает все public items/state/results, не раскрывая
correct_option/expected_answers неверного открытого ответа. Повреждённый matching latest
возвращает только metadata/resume_error для завершения; удалённые режимы не продолжаются.

AnswerEvent сохраняет immutable первую актуальную объективную попытку unique(item_id)
в одной транзакции с CAS/прогрессом/SRS. Повторное исправление не меняет её correct/delta.
Исторические item/word/session IDs не имеют каскадных FK; owner-FK сохраняет изоляцию.
User.statistics_started_at отмечает границу достоверности, legacy first attempts не бэкфиллятся.
GET /statistics?period=30d|year|all считает московские дни (UTC+3), нулевые дни и all-time
счётчики. Word.progress>=100 означает выученное в этих счётчиках, без исключения из занятий.

Server speech uses local Kokoro for US/UK and Piper (Denis) for RU.
GET /speech/voices and POST /speech/synthesize preserve auth/CSRF/no-store,
the fixed allowlist (28 EN, 1 RU), text<=2000, and five supported speech rates.
The catalog includes each provider independently, with its installed model and runtime.
The isolated Python 3.13 runtime serves the Python 3.14 backend and is included
in Docker. infrastructure/speech.py manages one CPU worker over stdin/stdout,
bounded by a semaphore, a 30-second timeout and a 16 MiB WAV limit; failure
kills/reaps the worker. Explicit `make voices` downloads SHA-256-pinned models into
`tts/kokoro` and `tts/piper`; synthesis never downloads models. Heart/Emma/Denis
are the automatic US/GB/RU server defaults.

speech.ts keeps fetch/audio/Blob URLs in memory with generation/owner cancellation.
Dictionary verb pronunciation reads the base and both variant lists in order
as one comma-separated phrase, splitting only at the speech API text limit.
Blocked autoplay retains ready audio for synchronous manual replay without fetch;
cancel clears it. Settings shows full speech status; other pages show actionable
errors. Automatic unsupported English variants outside US/UK require a browser
voice of the same locale. Russian falls back to any Russian browser voice.
Explicit unavailable server voices are not silently substituted.

Owner-scoped GET /training/sessions/{id}/summary returns completion counts
separately from first-submission accuracy. Immutable
AnswerEvent supplies correct/incorrect even after correction, reveal or skip.
Missing historical evidence is unknown rather than reconstructed from terminal
correctness; accuracy_percent is null when evidence is incomplete. Letter hints
may precede a first submission, so this is not an unassisted-knowledge metric.

Typed answers and letter hints use a separate normalize_answer policy: internal
apostrophes may be omitted and single letter-to-letter hyphens may be spaces.
Dictionary identity, search and semantic-change detection still use normalize.
No fuzzy spelling or arbitrary whitespace removal is applied; negation letters
remain significant.

Choice answers use option highlighting rather than a duplicate answer panel.
Authorized input answers are spoken automatically; reveal fills the input.
Next sits after Skip and is hidden while auto-next is
pending. After an error, manual Next closes the item through server skip before
advancing, preserving the first error. The compact summary uses first-answer
counts as a label/value list; assistance counts reveal before any objective
attempt, not later repair.

The dictionary filter summary displays the full unpaginated matching word count.
Deferred searches, placeholder data, active/paused requests and errors do not
present a stale number as the current count.
Nonblank searches cover the entire personal dictionary regardless of training
status and tags. They keep the selected sort and leave the filters in place
for when the search is cleared.

preferences.training_auto_advance is an independent strict boolean (default
false), updated through the existing settings CAS without replacing training or
speech sections. After a fresh server-confirmed correct answer, auto-next waits
for 1.5 seconds of feedback and speech.busy=false. Matching advances only an
all-correct completed group. Manual and timed transitions share a one-shot guard;
opening the editor, finishing or leaving cancels a pending transition, while a
temporary disabled/finishing state pauses it. Manual Next is shown after Skip and
is hidden only while auto-next is armed for the current answer.

preferences.word_review_mode is an independent strict boolean (default false).
When enabled, the dictionary shows a review mode over active words matching the
current filters: each card is marked learned, excluded or skipped immediately,
with undo restoring the previous state and the list refreshed after exit.
words.is_reviewed records decided cards so later passes omit them; manually
restoring a learned or excluded word does not clear it.

preferences.training_auto_check is an independent strict boolean (default false).
When on, typed input and cloze answers are submitted automatically after the
account's `training_auto_check_seconds` pause (integer 1–60, default 2); the client
never decides correctness. The timer restarts on
every change and fires only after a new keystroke; it is suppressed while empty,
busy, revealing, finished, the word editor is open, an IME composition is active,
after a terminal answer, and after a hint until the user types again. Incorrect
answers allow another timed check after the text changes, with no additional penalty. A failed
submit does not re-arm it. A letter hint halves a positive typed reward; a correct
answer revealed in every hint step earns zero and does not advance SRS; penalties
stay whole and the first-answer accuracy event is unchanged.

hinted_steps(answer) is the number of hint calls that reveal the answer from an
empty input. One call can cross a space or an internal apostrophe and add two
visible characters, so the fully-revealed check compares letter_hints with that
step count, not with the raw answer length.

Login lookup and the failed-attempt throttle use the same exact login string; the
throttle table is bounded and prunes expired keys. Argon2 verification and hashing
run in worker threads with at most four concurrent 64 MiB operations. Validation
errors omit the submitted input, so passwords never echo in 422 bodies. Expired
sessions are deleted on login. The admin CLI validates login 1..64 and password
12..128 and explains a missing schema.

SpaFiles marks hashed /assets/* immutable and every other static response no-cache,
so a new deploy cannot serve an old shell against removed bundles. /api/* stays
no-store. A missing dictionary index keeps the machine fallback; a present but
corrupt index returns 503 dictionary_unavailable and never spends paid provider
calls. Lookup and notices run off the event loop. The server speech replay cache
holds at most 32 clips and 64 MiB in total. A BEGIN IMMEDIATE lock timeout maps to 503
database_busy. Invalid stored preference sections are dropped on the next
preference write instead of being silently carried forward.

Resume marks an item unavailable when its word training_version changed (exclude
and restore). The session summary tolerates a corrupt matching snapshot; legacy
answered rows with NULL delta are read as delta 0.

Words optionally store variant lists for `past_simple` and `past_participle`;
changing either normalized set is a content edit. Online written RU→EN sessions
that opt in replace at most one prompt with the base form and ask for both inflections.
The item snapshots both variant lists; its public prompt contains neither list.
Incorrect answers identify the fields to retry without revealing the correct forms.
A content edit outside the current exercise makes an unfinished forms item
unavailable. The in-training editor atomically refreshes open or retryable
online choice/written snapshots with the word edit. A snapshot revision guards
actions against older prompts and choices; retrying retains the first-attempt
effect. Edits that leave the exercise unchanged retain its revision and retry
feedback. Session reads load the exercise and the live word in one SQLite
snapshot. A skipped retry includes its saved wrong answer for read-only history;
an untouched skipped item never discloses an answer. Completed items and
matching batches keep their snapshots.

api.ts bounds requests (20 s default, 70 s for AI drafts, 40 s for speech
synthesis) and reports a timeout instead of hanging the screen. The word editor
warns about unsaved changes (beforeunload and internal navigation). On iOS/Firefox without
beforeinstallprompt, settings shows the Share → Add to Home Screen instruction. A
failed initial session load offers Retry. /statistics returns accuracy_percent null
when there are no answers; the page keeps previous totals while a new period loads
and labels its table.

Choice distractors come from the builtin static pool in domain/distractors.py, not
from the dictionary index; dictionary.choice_candidates is test-only.

Accepted risks: /api/docs and /api/openapi.json are public; uvicorn/Caddy access
logs include search query strings; alembic check does not compare CHECK constraints
or server defaults; a hint racing an answer can still use the pre-race
letter_hints count.

POST /dictionary/transcription is an authenticated CSRF-protected IPA-only
draft operation using the existing OpenRouter transcription provider. It performs
no dictionary lookup, translation or word mutation; provider failure is 503 and
timeout is 504. Generated IPA is not attributed to FreeDict.

POST /dictionary/translations explicitly requests OpenRouter-only translation
drafts, independent of local dictionary hits and the default translation provider.
It asks for 3–5 common distinct senses but accepts fewer rather than inventing
meanings; output is deduplicated and bounded to five strings of 200 characters.
Ordering is an AI estimate, not verified frequency data. Neither draft operation
saves the word.
The global OpenRouter assistance default starts off. Admins can read and change it through
`/api/admin/users/defaults/ai-translation`; each account has an independent
inherit/on/off override through `/api/admin/users/{id}/ai-translation`. The effective
permission controls translation, example and IPA drafts, and every OpenRouter
fallback or enrichment during lookup. The local dictionary and DeepL are unaffected.
Provider calls share process-local limits: 4 concurrent (1 per account),
60 per rolling minute (12 per account), and 300 per rolling 24 hours.
A 65-second server-side lookup deadline stays within the client timeout;
optional IPA cannot discard a translation already obtained.
