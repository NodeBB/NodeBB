# Frontend & Template Patterns (`public/src/`, `src/views/`)

## Module System & JS Style

- **Modern modules**: New modules in `public/src/modules/` use ES modules (`import` / named `export function ...`). Many older modules in `public/src/modules/` still use legacy AMD `define(...)` — webpack resolves both seamlessly.
- **Vanilla JS first**: Prefer modern vanilla JS over jQuery; only use jQuery where avoiding it would be disproportionately verbose (or when interacting with existing Bootstrap/bootbox jQuery wrappers).
- **Debounce**: Use `utils.debounce(fn, delay)` (`utils` is globally available from `public/src/utils.common.js`); do not write custom debounce helpers.
- **String replacement**: Strings are immutable — always assign the result (`url = url.replaceAll(match, encodeURIComponent(value))`), and URL-encode substituted template parameters with `encodeURIComponent()`.

## Common Client Modules

- **API client (`import { get, post, put, del } from 'api'`)**:
  - `public/src/modules/api.js` prepends `/api/v3` automatically **unless** the URL starts with `/api`.
  - To fetch a page's read-API JSON (e.g., reloading the current page), pass `` `/api${ajaxify.data.url}` `` — omitting `/api` will wrongly hit `/api/v3/...`.
  - For Write API v3 endpoints, either `/intents/query/...` or `/api/v3/intents/query/...` works.
- **Navigation**: Use `ajaxify.go('login')` (or target route) for SPA transitions.
- **Storage**: `import storage from 'storage';` (or `import * as storage from 'storage';`) with namespaced keys (e.g., `'ap:intents:handles'`); wraps `localStorage` with a safe in-memory fallback.
- **Alerts**: `import * as alerts from 'alerts';` (or `./alerts`) — `alerts.success('[[key, val]]')`, `alerts.error(err.message)`.
- **Modals**: Prefer `import { dialog, alert, confirm } from 'modals';` (`public/src/modules/modals.js`, which wraps `bootbox` and handles translation automatically). For template-rendered modals, combine with `app.parseAndTranslate('modals/...', data, (html) => { ... })` (also returns a Promise when no callback is passed).
- **Event delegation & re-rendering**: Prefer delegated handlers on a stable container (`container.on('click', '[data-action="..."]', handler)` or vanilla `addEventListener` + `e.target.closest(...)`). When replacing DOM subtrees via `app.parseAndTranslate()`, re-attach any direct listeners on the replaced elements.

## Benchpress Templates (`src/views/**/*.tpl`)

- **Syntax**:
  - Single values: `{displayProp}`; properties inside `each`: `{./value}`.
  - Conditionals: `{{{ if condition }}}...{{{ else }}}...{{{ end }}}`.
  - Loops: `{{{ each items }}}...{{{ end }}}`.
  - No JS-style `||` fallbacks inside value expressions — use explicit `{{{ if }}}...{{{ else }}}...{{{ end }}}` blocks.
- **Do not mix comparison and logical operators in `if`**: Wrap each sub-expression in parentheses:
  - Right: `{{{ if ((a == "x") && b) }}}`
  - Wrong: `{{{ if (a == "x" && b) }}}`
- **Translations in templates**:
  - Use `{{tx("namespace:key", arg)}}` or `[[namespace:key, %1]]` — never leave bare literal UI text.
  - `node scripts/lint-tpl.js <file.tpl>` checks `.tpl` files for un-internationalized literal text (runs automatically in `lint-staged`).

## Building Assets

- Webpack bundles `public/src/` and `public/scss/` into `build/public/` (configured in `webpack.common.js`). Run `./nodebb build` (or targeted `./nodebb build js`, `./nodebb build tpl`, etc.) when verifying compiled client changes.
