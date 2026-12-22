# NodeBB — Agent Guide

NodeBB forum software (v4.x, GPL-3.0): Node.js / Express server, Socket.IO realtime layer, Bootstrap 5 + Benchpress client.

## Detailed Guides

Read these focused guides in `.agents/` only when working on the relevant area:

- [`.agents/backend.md`](.agents/backend.md) — Route helpers, Write API v3, controllers, database adapter patterns, privilege keys, caching, upgrades.
- [`.agents/frontend.md`](.agents/frontend.md) — Client ES/AMD modules, `api`/`modals`/`storage`/`ajaxify`, Benchpress templates & `lint-tpl.js`, vanilla JS preference.
- [`.agents/openapi.md`](.agents/openapi.md) — Read & Write OpenAPI YAML schemas, required examples, running `schema-bootstrap.mjs` and filtered `schema.js`.
- [`.agents/activitypub.md`](.agents/activitypub.md) — ActivityPub / OSW architecture, `resolveLocalId`, HTTP signature identity, intents, category-driven filtering, AP mock factories.
- [`.agents/i18n.md`](.agents/i18n.md) — Localization & Transifex workflow, `en-GB`-only edits, ICU plural subset, ESLint rules, `test/i18n.js`.
- [`.agents/testing.md`](.agents/testing.md) — Core Mocha tests, `databasemock.js`, DB requirements, running installed plugin tests (`test/plugins-installed.js`).

## Runtime, Build, Lint & Test Commands

- **Entry points**: `loader.js` / `app.js` → `src/start.js` (initializes `db` → `meta` → upgrades → dependency check → session store → `webserver` + `socket.io` → cron/jobs → listen).
- **CLI**: `./nodebb <command>` (`src/cli/index.js`):
  - `start`, `dev`, `slog`, `stop`, `restart`, `status`, `log`
  - `setup [config]`, `upgrade [scripts...]`, `upgrade-plugins`, `build [targets...]`
  - `install [plugin]`, `activate [plugin]`, `plugins`, `reset`
  - `maintenance <toggle>`, `events [count]`, `info`
- **Dependencies**: Root `package.json` is gitignored (`/package.json`); `install/package.json` is the tracked template.
- **Lint**:
  - `npm run lint` (`eslint --cache ./nodebb .`) — flat config in `eslint.config.mjs` using `eslint-config-nodebb` (server / public / common) plus custom ICU JSON rules on `public/language/en-GB/**/*.json`.
  - Template i18n linter: `node scripts/lint-tpl.js <file.tpl>` (wired into husky / `lint-staged` alongside `eslint --fix` on `*.js`).
- **Tests**:
  - Full suite: `npm test` (Mocha + `nyc`; `.mocharc.yml` sets `reporter: dot`, `timeout: 25000`, `exit: true`).
  - Single file / grep: `npx mocha test/topics.js` or `npx mocha test/api.js --grep "pattern"`.
  - DB-backed tests require `test_database` in `config.json` (distinct from production); `test/mocks/databasemock.js` flushes it before use. Docker Compose configs exist in `docker-compose*.yml` for Mongo, Redis, and PostgreSQL.

## Repository Layout

### Server (`src/`, ~630 JS files)

Layered, non-framework architecture. Typical request flow:

`src/routes/` (Express wiring) → `src/controllers/` (render / orchestrate) → `src/api/` (write/read operations) → `src/<domain>/` (data + logic) → `src/database/`

- `src/routes/`: `index.js`, `helpers.js`, `api.js`, `admin.js`, `authentication.js`, `user.js`, `meta.js`, `activitypub.js`, `feeds.js`, `well-known.js`, `debug.js`, and `write/` (Write API v3).
- `src/controllers/`: Page/domain controllers (`topics.js`, `categories.js`, `posts.js`, `accounts/`, `admin/`, `activitypub/`, `intents.js`, `errors.js`, `404.js`, etc.) and `write/` (v3 API controllers).
- `src/api/`: Public API surface per entity (`topics.js`, `posts.js`, `users.js`, `chats.js`, `flags.js`, `admin.js`, etc.), aggregated in `index.js`. Prefer adding new mutations here.
- Domain modules: `topics/`, `posts/`, `categories/`, `user/` (singular), `groups/`, `messaging/`, `notifications.js`, `flags.js`, `privileges/`, `search.js`, `rewards/`, `widgets/`, `navigation/`.
- `src/socket.io/`: Realtime API mirroring domain modules (`admin/`, `categories/`, `groups.js`, `posts/`, `topics/`, `user/`, `meta.js`, `modules.js`). Admin mutations are progressively migrating from sockets to Write API v3 routes.
- `src/database/`: Adapter layer for `mongo`, `redis`, and `postgres` (`index.js` also selects the session store: `session_store` → `redis` → primary db). Never query a database driver directly; always go through `src/database`.
- Cross-cutting: `meta/`, `admin/`, `plugins/`, `upgrades/` + `upgrade.js`, `pubsub.js`, `cache/` + `cache.js` + `cacheCreate.js`, `logger.js` (winston), `emailer.js`, `translator.js`, `webserver.js`, `middleware/`, `helpers.js`, `utils.js`, `promisify.js`, `constants.js`, `batch.js`, `ratelimit.js`, `ssrf.js`, `activitypub/`.
- Views: `src/views/**/*.tpl` (~275 Benchpress templates, server-rendered and ajaxified), including `src/views/modals/` and `src/views/emails/`.

### Client (`public/`)

- `public/src/`: `app.js`, `client.js`, `ajaxify.js`, `sockets.js`, `client/` (page UI), `modules/` (reusable UI/utility modules), `admin/`, `installer/`, `widgets.js`, `overrides.js`, `utils.js` / `utils.common.js`.
- Styles & build: `public/scss/` and `public/src/` are built via webpack (`webpack.{common,dev,prod,installer}.js`) and Grunt (`Gruntfile.js`) into `build/public/` (gitignored).
- OpenAPI specs: `public/openapi/read/` and `public/openapi/write/`.
- Translations: `public/language/en-GB/` (source) + 50 target locales managed via Transifex (`.tx/config`).

## Core Conventions

- **Code style** (enforced by ESLint):
  - Tab indentation, single quotes, semicolons, 120-char max line length, `'use strict';` at the top of server/test files.
  - No `for...in` (`no-restricted-syntax` — use `Object.keys()` / `Object.entries()`).
  - Parenthesize mixed arithmetic operators (`(perPage * 2) - 1`, not `perPage * 2 - 1`).
  - Server code is CommonJS (`require` / `module.exports`); ESM only in `.mjs` configs/scripts and modern client modules under `public/src/`.
- **Data migrations**: Any schema or data-shape change needs a script in `src/upgrades/`.
- **User-facing strings**: Never hardcode UI text — add keys to `public/language/en-GB/` only (never edit other locale folders by hand; see `.agents/i18n.md`).
- **Public API changes**: Implement operations in `src/api/`, wire routes/sockets as appropriate, and update the matching OpenAPI schema under `public/openapi/` (see `.agents/openapi.md`).
- **Commits**: Do not commit unless explicitly asked. Commits use Angular / Conventional Commits enforced by `.husky/commit-msg` and `commitlint.config.js`:
  - Format: `type(scope): lowercase subject` (empty or non-lowercase subjects fail commitlint).
  - Allowed types: `breaking`, `build`, `chore`, `ci`, `docs`, `feat`, `fix`, `perf`, `refactor`, `revert`, `style`, `test`.
  - `header-max-length` (72 chars) and `i18n-icu-plural` are warnings (level 1), not blocking errors.

## Searching & Navigating the Repo

- Ignore generated / non-source directories when searching: `node_modules/`, `build/`, `coverage/`, `logs/`, `public/uploads/`, `public/vendor/`.
- Prefer `rg` scoped to `src/`, `public/src/`, `src/views/`, `public/openapi/`, or `test/`.
- Check `git status` before assuming untracked files belong to upstream NodeBB.
