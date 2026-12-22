# OpenAPI Schema Requirements (`public/openapi/`)

NodeBB validates both Read API (`/api/*`) and Write API (`/api/v3/*`) routes against OpenAPI 3 schemas.

## Directory Layout

- `public/openapi/read.yaml` + `public/openapi/read/<module>/`: Schemas for `setupPageRoute()` GET routes.
  - Because `setupPageRoute` serves `/api<path>` by converting `res.render(template, payload)` into `res.json(payload)` when `res.locals.isAPI` is true, response schemas must match the exact JSON properties in `payload` (not HTML).
- `public/openapi/write.yaml` + `public/openapi/write/<module>/`: Schemas for Write API v3 (`/api/v3/*`) endpoints.
- `public/openapi/components/`: Shared schemas — reference `Status.yaml` via relative `$ref` (e.g., `$ref: ../../components/schemas/Status.yaml#/Status`).

## Schema Rules Enforced by Tests

- **Every parameter needs an `example`**: The schema test suite enforces `param.example !== null && param.example !== undefined`.
- **URL-encode special characters in path parameter examples**: e.g., `@` → `%40` (`foobar%40example.org`).
- **Constrained values**: Use `enum` for fixed sets of path/query values.
- **Dynamic key/value maps**: Use `additionalProperties` for open-ended objects (e.g., intent name → template maps).
- **302 redirects**: Define a `'302'` response with `headers.Location.schema.example` — the test compares the `Location` header against the example.
- **Error responses**: Document expected error codes (e.g., `'429'` for rate-limited endpoints) with descriptions.
- **Query parameters on page routes**: Document all query parameters accepted by the controller (including local vs. remote ID forms if supported).

## Running Schema Tests

1. Dereference the YAML specs into `test/files/readApi.json` and `test/files/writeApi.json` (gitignored):
   ```bash
   node test/api/schema-bootstrap.mjs
   ```
2. Run the schema tests — pass a path keyword to filter (much faster than the ~2,450 full-suite tests):
   ```bash
   npx mocha test/api/schema.js intents
   ```
   Omit the keyword to run all routes.
