# Backend Patterns (`src/`)

## Routes & Controllers

- **Page routes**: `setupPageRoute(router, name, middlewares, controller)` in `src/routes/helpers.js` registers both `GET <name>` (HTML) and `GET /api<name>` (JSON via render middleware when `res.locals.isAPI` is true).
  - Admin pages use `setupAdminPageRoute(router, name, middlewares, controller)`.
  - Passing `middleware` as a 3rd positional arg (5-arg form) is deprecated — omit it.
- **Write API v3 routes**: Live in `src/routes/write/`, mounted under `/api/v3/*` in `src/routes/write/index.js`, and registered with `setupApiRoute(router, verb, path, middlewares, controller)`.
  - `setupApiRoute` automatically wires auth, blacklist, maintenance, plugin hooks, API logging, multer upload handling (for `post`/`put`/`patch`), and error formatting (`formatApiResponse(400, res, err)`).
- **Controllers**:
  - Page/read controllers live at the root of `src/controllers/` (or domain subdirs like `accounts/`, `admin/`, `activitypub/`).
  - Write API v3 controllers live in `src/controllers/write/` and return responses via `helpers.formatApiResponse(200, res, payload)` (`src/controllers/helpers.js`).
  - Error responses use translation keys (e.g., `'[[error:api.429]]'`); API tests expect `status.code` and `status.message`.
- **Redirects with query params**: Use `req.originalUrl` (not a hardcoded path) when setting `req.session.returnTo` so query strings survive a login redirect.
- **Client IP**: Use `req.ip || req.connection.remoteAddress` (or `src/ip.js` helpers where appropriate).

## Database Patterns (`src/database/`)

Always use `src/database` — code must work across MongoDB, Redis, and PostgreSQL.

- **Rate limiting & ephemeral flags**: Use `db.set(key, '1')` + `db.pexpire(key, ms)` on top-level keys (not `db.setObject` / `isObjectFieldSet`).
- **Counters**: Prefer `db.increment(key)` over `getObject`/`setObject`. It returns the new count (`1` on first hit), so set the TTL only when `count === 1`.
- **`db.sortedSetsCard(keys)` returns an array**: Returns `[count1, count2, ...]` (one per key, `[]` for empty input) — not a single number. Sum with `.reduce((sum, n) => sum + n, 0)` or use `db.sortedSetsCardSum(keys)`.
- **`db.getSortedSetRangeWithScores(keys, start, stop)` with array keys**: Accepts an array of sorted-set keys and merges results by score internally (returning a single `{ value, score }[]` array, or `[]` for empty input).
- **Existence checks**: `posts.exists([pid1, pid2])` accepts an array and returns an array of booleans. Verify existence before reading post fields for untrusted or resolved IDs.
- **Category creation return shape**: `categories.create(...)` returns `{ cid, ... }` (not `{ id }`).

## Privileges

- `isAllowedToCids` (`src/privileges/helpers.js`) checks `cid:${cid}:privileges:groups:${privilege}` for group-based permissions.
- **Gotcha with `give()` / `rescind()`**:
  - `privileges.categories.can()` and `filterCids()` take the **bare** privilege name (e.g., `'topics:read'`).
  - `privileges.categories.give()` and `privileges.categories.rescind()` require the **`groups:` prefix** (e.g., `'groups:topics:read'`). Omitting `groups:` silently fails to match the group key format and leaves world/group privileges intact.

## Filtering User Content by Privileges

- **Posts (category-driven)**: Prefer pre-filtering via `uid:<uid>:cids` → `privileges.categories.filterCids('topics:read', cids, callerUid)` → `cid:<cid>:uid:<uid>:pids` per visible category.
- **Votes & shares (overshoot)**: No per-category index exists for votes/shares — fetch with an overshoot (e.g., `(perPage * 4) - 1`) from `uid:<uid>:upvote` / `downvote` / `shares`, then filter with `privileges.posts.filter('topics:read', pids, callerUid)`.

## Upgrades & Code Style Reminders

- Any schema/index/data-shape change requires a migration script under `src/upgrades/<version>/`.
- When assigning destructured results inside `if`/`else` branches (`[a, b] = await Promise.all([...])`), declare `let a; let b;` before the branch.
