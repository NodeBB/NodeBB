# Testing Guide (`test/`)

## Core Tests

- **Full suite**: `npm test` (Mocha 12 + `nyc`). Default `.mocharc.yml` uses `reporter: dot`, `timeout: 25000`, `exit: true`.
- **Single file / subset**:
  ```bash
  npx mocha test/topics.js --reporter spec
  npx mocha test/api.js --grep "pattern" --reporter spec
  ```
- **Test database**: DB-backed tests require `test_database` configured in `config.json` (separate from the production database). `test/mocks/databasemock.js` flushes `test_database` before running.
- **OpenAPI schema tests**: See `.agents/openapi.md` (`node test/api/schema-bootstrap.mjs` followed by `npx mocha test/api/schema.js <keyword>`).
- **ActivityPub tests**: See `.agents/activitypub.md` for `test/activitypub/helpers.js` mock factories and sorted-set isolation notes.
- **i18n tests**: `npx mocha test/i18n.js` validates `en-GB` JSON, key naming regex, ICU syntax, `.tx/config`, and parity across locale directories (see `.agents/i18n.md`).

## Running Installed Plugin Tests

- **Run from the forum root**:
  ```bash
  npx mocha test/plugins-installed.js --reporter spec
  npx mocha test/plugins-installed.js --grep "pattern" --reporter spec
  ```
- **Do not run `npx mocha <plugin>/test/index.js` directly**: Plugin tests use `nodebb.require('./src/...')`, which depends on `globalThis.nodebb` from `nodebb-global.js` (loaded transitively by `test/mocks/databasemock.js` in `test/plugins-installed.js`). Running a plugin test file directly fails with `ReferenceError: nodebb is not defined`.
- **Prerequisites for a plugin to be tested**:
  1. The plugin is installed or symlinked in `node_modules/nodebb-*`.
  2. Its package name is listed in `config.json`'s `test_plugins` array (`config.json` is gitignored — keep local `test_plugins` edits uncommitted).
- `test/plugins-installed.js` reads `test_plugins` from `config.json`, flushes `test_database`, auto-enables default + `test_plugins`, and `require()`s `node_modules/<plugin>/test` for each listed `nodebb-*` package.
- **Plugin linting**: Run `npx eslint <files>` from inside the plugin's own directory (plugins ship their own `eslint.config.mjs`).
