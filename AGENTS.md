# Lexicona

Personal EN/RU dictionary and training app for roughly ten users. One process
serves the API and built SPA to phones, tablets, and computers.

## Layout

- `backend/`: FastAPI, SQLAlchemy 2 async, aiosqlite, SQLite WAL, Alembic, uv.
  Under `src/lexicona/`, `domain/` holds pure rules (progress, SRS, normalization),
  `application/` coordinates use cases, `infrastructure/` owns persistence and
  provider adapters, and `interfaces/http/` contains routers and dependencies.
  `main.py` wires the app. `cli.py` offers
  `lexicona-admin create-user | set-password | list-users | set-admin`; account
  creation never grants the admin role.
- `frontend/`: React 19, strict TypeScript, Vite, TanStack Query, react-router,
  CSS Modules. Colors use semantic `var(--…)` tokens from `src/theme.css`;
  `src/api.ts` is the SPA's sole `fetch` entry point and re-exports wire types
  from `src/contracts/`.
- `Dockerfile`, `compose.yaml`, `Caddyfile`: VPS app + Caddy HTTPS delivery;
  Let's Encrypt certificate paths come from `.env`.
- `.local/` is excluded from Git: specification, requirements, mockups, and
  translation-source notes. Check `spec.md` and
  `requirements/approved-training.md` before product features.

## Commands and gate

- Root: `make install` for locked dependencies. Targeted CI checks:
  `make check-tooling`, `make check-backend`, `make check-frontend` (includes type checks).
- `backend/`: `uv run uvicorn lexicona.main:create_app --factory --reload`
  (8000), `uv run alembic upgrade head`, `uv run alembic revision --autogenerate -m "…"`.
- `frontend/`: `npm run dev` (5173, proxies `/api` to 8000).
- OpenCode formats Python with locked Ruff and `.ts`, `.tsx`, `.css`, `.json`
  with frontend Prettier. After shell edits run `make fmt`.
- Run targeted checks during work and `make check` once on the final change
  before completion or commit. Repeat after failures or relevant code, test,
  or check configuration changes. Reuse evidence for unchanged code.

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
  404. Each new endpoint needs a second-user isolation test. Only dedicated
  admin routes allow an administrator to explicitly select another owner.
  Ordinary routes remain scoped to the signed-in user.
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
or changes branches; delegated subagents do not publish unless asked. Do not
restore old branches or tags or deploy as part of task closure.

Deployment targets a Docker VPS that also runs VPN. Agree on ports 80/443,
subdomain, and DNS before changing the server.

## Task workflow

Handle one task at a time. Implement and self-review routine changes directly.
Keep only active tickets in `.agents/TASKS.md` and current technical contracts
in `.agents/PROJECT.md`. Run mutation experiments only on a temporary copy
outside the working tree.

OpenCode roles in `.opencode/agents/` inherit the session model; keep it unpinned.
Delegate for specialization, parallel work or context isolation. Pass the ticket,
acceptance criteria, disjoint write paths, dependencies and prior evidence.
Reserve `architect` for concrete design risks and `tests-agent` for uncovered
complex regressions. Use read-only `code-reviewer` when independent review helps
with security, data model or cross-layer risks. Report files and reproduction
steps. If roles are unavailable, work sequentially and disclose self-review.
If using `open-code-review-delegate`, check its manifest against Git and retain
responsibility for review and acceptance.

## Repository synchronization

For safe upstream synchronization use [.agents/WORKFLOW.md](.agents/WORKFLOW.md).
Its local Git opt-in records the specifically approved server-sync exception.
