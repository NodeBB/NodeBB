# ActivityPub / OSW Patterns (`src/activitypub/`)

## Core Architecture & Request Identity

- Key modules in `src/activitypub/`: `actors.js`, `contexts.js`, `feps.js`, `helpers.js`, `inbox.js`, `instances.js`, `mocks.js`, `notes.js`, `out.js`, `relays.js`, `rules.js`, `send.js`, `signatures.js`, `blocklists.js`.
- **Verified caller identity (`req.uid`)**: `src/middleware/activitypub.js` verifies HTTP Signatures and sets `req.uid = verified.replace(/#.*$/, '')` (and `req.apKeyId`). Always derive caller identity from `req.uid` (using `req.uid || 0` for guest/unsigned GET privilege checks) — never re-parse the raw `Signature` header.
- **`resolveLocalId` pattern**:
  - When an endpoint/handler accepts either a local numeric ID or a remote ActivityPub URI (e.g., `toPid`, `cid`, `pid`, `uid`), call `activitypub.helpers.resolveLocalId(val)` first and destructure `{ type, id: localId } = (await ...) || {}`.
  - Gate local-only logic on `type`, and call `posts.exists(localId)` before `posts.getPostField(...)` when `localId` resolves to a local post.

## WebFinger & Intents (FEP-3b86)

- Handle resolution goes WebFinger → ActivityPub actor fetch via `activitypub.helpers.query()`.
- Validate handle inputs with `typeof val === 'string' && val.trim()` before querying.
- Intent discovery parses `https://w3id.org/fep/3b86/{intent}` link rels from WebFinger `_raw.links`.
- Intent templates use `{object}` and `{uri}` placeholders; local URIs take the form `${baseUrl}/topic/{tid}`, `${baseUrl}/post/{pid}`, `${baseUrl}/category/{cid}`.
- Substitute template placeholders with `Object.keys(parameters).forEach()` + `url = url.replaceAll(match, encodeURIComponent(value))`.

## Category Tracking & Announce Notes

- `uid:<uid>:cids` sorted sets track post counts per category via `db.sortedSetIncrBy(\`uid:${postData.uid}:cids\`, 1, postData.cid)` in `src/user/posts.js`.
- `inbox.announce` unwraps `Create` objects (`object.object`) and falls through to `acceptedPostTypes`; for local category announce actors, `categories.exists(actor)` resolves the `cid`.
- Note: Announcing a remote post into a local category currently resolves `cid` from the announce actor URL without incrementing the remote user's `uid:<uid>:cids` sorted set.

## Testing ActivityPub (`test/activitypub/`)

Use the mock factories in `test/activitypub/helpers.js` rather than hand-crafting raw ActivityPub objects:

- **HTTP request interception**: Call `helpers.mocks.mockRequests()` in `before` and `helpers.mocks.restoreRequests()` in `after`. Remote URLs are served from `activitypub._cache` (returning 404 for unknown URLs); local test server requests pass through untouched.
- **Factories populate `activitypub._cache` (and WebFinger cache)**:
  - `helpers.mocks.person(override)`, `helpers.mocks.group(override)`, `helpers.mocks.note(override)`, `helpers.mocks.create(input)`.
  - `helpers.mocks.group()` only caches the actor — it does **not** assert the group into the DB. Call `await activitypub.actors.assertGroup([groupId])` if the test needs `categories.exists(groupId)` to return `true`.
  - `helpers.mocks.create()` accepts either a post object (`helpers.mocks.create(note)`) or an override object (`helpers.mocks.create({ actor, object, ... })`). When extending mock factories, spread `...override` **after** hardcoded defaults (like `type: 'Create'`), and never let raw input clobber required activity fields.
- **Use `helpers.mocks._baseUrl` (`https://example.org`)**: Generate all test URLs from `helpers.mocks._baseUrl` so derived values (e.g., hostnames for blocklist checks) match mocked objects rather than bypassing derivation logic.
- **Remote follower setup**: Before exercising inbox paths that check `assertRelation`, seed `await db.sortedSetAdd(\`followersRemote:${remoteActor}\`, Date.now(), localUid)`.
- **Sorted-set test isolation**: Remote actors reused across test blocks can accumulate score pollution in `uid:<uid>:cids`; use unique remote actors per suite or clear the sorted set between tests.
- **Precise assertions**: Avoid bare substring checks like `String(privatePid)` (which can match inside timestamps or other IDs like `135`); assert on full URL patterns such as `/post/${pid}`.
