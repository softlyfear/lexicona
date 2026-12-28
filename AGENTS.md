# Lexicona

Personal EN/RU dictionary and training app for roughly ten users. One process
serves the API and built SPA to phones, tablets, and computers.

## Layout

- `backend/`: FastAPI, SQLAlchemy 2 async, aiosqlite, SQLite WAL, Alembic, uv.
  `src/lexicona/progress.py` defines progress deltas; `normalize.py` compares
  answers. `routers/` contains auth, words, and training; `deps.py` provides
  sessions, CSRF, and database access. `cli.py` offers
  `lexicona-admin create-user | set-password | list-users | set-admin`; account
  creation never grants the admin role.
- `frontend/`: React 19, strict TypeScript, Vite, TanStack Query, react-router,
  CSS Modules. Colors use semantic `var(--…)` tokens from `src/theme.css`;
  `src/api.ts` is the sole `fetch` entry point.
- `Dockerfile`, `compose.yaml`, `Caddyfile`: VPS app + Caddy HTTPS delivery;
  Let's Encrypt certificate paths come from `.env`.
- `.local/` is excluded from Git: specification, requirements, mockups, and
  translation-source notes. Check `spec.md` and
  `requirements/approved-training.md` before product features.

## Commands and gate

From `backend/`:

```sh
uv run uvicorn lexicona.main:create_app --factory --reload
uv run alembic upgrade head
uv run alembic revision --autogenerate -m "…"
uv run ruff format . && uv run ruff check . && uv run mypy && uv run pytest
```

From `frontend/`:

```sh
npm run dev
npm run format:check && npm run lint && npm test && npm run build
```

API development uses port 8000; Vite uses 5173 and proxies `/api` to 8000.
`npm run build` includes type checks. Install locked dependencies with
`make install`. The single final gate is `make check`, matching CI in
`.github/workflows/ci.yml`. OpenCode formats Python with locked Ruff and
`.ts`, `.tsx`, `.css`, and `.json` with the frontend Prettier after `write`,
`edit`, or `patch`. After shell edits run `make fmt`. The gate remains required
either way.

## Product invariants

- Word progress is a nonnegative integer capped at 100, not CEFR or a probability.
  Reaching 100 only marks a word learned when the user has enabled that setting.
  It does not delete the word or set the separate exclusion flag. Deltas in
  `progress.py` depend on difficulty, captured at session start; passive listening
  only adds progress.
- Only the server judges correctness; it withholds the right answer until
  submission. Repeated/concurrent answers cannot credit one item twice.
  Corrections after the first choice/matching/input error use delta zero with
  no further SRS effect. Cards/cloze cannot start new sessions, but legacy
  snapshots remain supported.
- Editing word content preserves the score and SRS schedule. A normalized
  headword, translation-set, or verb-form change raises `content_version`,
  invalidating progress credit for stale answers. Case, examples, and notes are
  cosmetic. Exclude/restore are reversible and preserve progress and content
  version; separate `training_version` invalidates previous open items even
  after restoration. New sessions select active words only.
- Hints, skips, and TTS failure are neither correct answers nor penalties.
- EN→RU matching groups contain at most eight unambiguous pairs. Correct pairs
  award half the CHOICE reward, rounded down with minimum one; errors use the
  CHOICE penalty. The first attempt determines the effect; group completion
  adds no progress.
- Multiple selected tags combine by OR in dictionary and training.
- Approved scope includes resuming training, statistics, PWA installation,
  DeepSeek/OpenRouter, local voices, and open registration without email or an
  invitation. New modes, collections, import/export, themes, account deletion,
  and server backups are deferred.
- Approved offline scope: automatically prepared study words and review cards,
  written RU→EN, and choice EN→RU and RU→EN. Use the saved training size for each
  exercise type and include the remaining eligible words for review. Store the package and
  pending attempts in IndexedDB. The server verifies and applies queued attempts.
  Offline dictionary editing is deferred.

## Engineering invariants

- Keep button and toggle descriptions minimal. Do not add explanatory help text
  unless the user requests it; retain accessible labels and necessary error or
  constraint feedback.

- Every owner-scoped query filters by `owner_id`; inaccessible objects return
  404. Each new endpoint needs a second-user isolation test. Only the dedicated
  admin dictionary API allows an administrator to explicitly select another
  owner. Ordinary dictionary routes remain scoped to the signed-in user.
- Mutations require `X-CSRF-Token`, checked by `current_auth`; `/api/*` responses
  use `Cache-Control: no-store`. Do not store words/tokens in localStorage.
- Schema changes use Alembic. `backend/tests/test_app.py` checks model/migration
  parity.
- Business logic, normalization, training, owner isolation, CSRF, and API
  regressions need behavioral tests; total coverage of 100% is not required.
- Store naive UTC via `db.utcnow()` because SQLite discards tzinfo.
- Paid DeepSeek through OpenRouter was approved on 2026-11-03 for language hints
  and examples. Other paid APIs, Redis, Celery, and microservices are outside
  scope. Confirm the execution location before choosing local TTS.

## Git and deployment

Author and committer must be the user from `git config user.name` and `git config user.email`.

Use `main`, one completed task per commit. The primary agent commits, pushes,
or changes branches; delegated subagents do not publish unless asked. The
repository starts from its new root commit; do not restore old branches or tags.

Deployment targets a Docker VPS that also runs VPN. Agree on ports 80/443,
subdomain, and DNS before changing the server.

## Task workflow

The primary agent handles one coherent task at a time: outcome, acceptance
criteria (AC), relevant files, dependency order, checks, and limitations.
Shared protocol lives in `.agents/TASKS.md` and `.agents/PROJECT.md`.
These files are not OpenCode runtime configuration. Private product requirements
remain under `.local/`.

Choose the approach and checks according to task complexity and risk. Implement
directly when the scope is clear and manageable; delegate to the needed
`backend-agent`, `frontend-agent`, or `devops-agent` in `.opencode/agents/` when
specialization, parallel work, or context isolation helps, and use `tests-agent`
for a specific uncovered complex regression. Use `architect` only for a concrete
architecture, API, or schema risk. Skip unaffected roles; do not require the full
role sequence for small tasks.

Run task-relevant local checks while working, then run `make check` once on the
final change before declaring completion or committing. Reuse evidence for
unchanged code; repeat the gate after relevant code, test, or check-configuration
changes or failures. Do not assign the same path to two parallel writers.
`code-reviewer` is optional and risk-based: use it when an independent check
materially helps (especially security, data-model, or cross-layer changes), and
return findings with file and reproduction steps. Routine changes may be
self-reviewed.

Keep only active tickets in TASKS.md; completed history stays in Git, not an
archive file. Preserve current technical contracts in PROJECT.md without copying
ticket reports or verification logs. When delegating, pass the ticket, AC, file
boundaries, and prior report. Mutation experiments, if used, run only on a
temporary copy outside the working tree. If delegation is unavailable or a role
cannot be selected, work sequentially and identify review as self-review.

## OpenCode

Project settings are `opencode.jsonc`. The session model is not pinned, and
subagents inherit it. Do not copy retired harness model IDs into role files.
Role prompts are in `.opencode/agents/`; the primary role for new sessions is
`orchestrator` and follows this file. Context7 is the only project
MCP server, at `https://mcp.context7.com/mcp`, with no secret in the repository.

## Repository synchronization

For safe upstream synchronization use [.agents/WORKFLOW.md](.agents/WORKFLOW.md).
Its local Git opt-in records the specifically approved server-sync exception.
