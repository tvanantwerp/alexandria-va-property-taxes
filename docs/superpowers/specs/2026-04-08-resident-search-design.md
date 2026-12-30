# Resident Search — Design

**Date:** 2026-04-08
**Status:** Approved for planning
**Supersedes:** `packages/database/prisma/findResident.ts`

## Problem

The existing `findResident.ts` CLI script has several flaws:

1. Uppercases query + uses `LIKE %substring%` on `Property.owner`. Token-order sensitive — "John Smith" fails to match "SMITH, JOHN A".
2. Sales fallback only fires when owner results are empty, so people who currently own one parcel *and* historically transacted on another get incomplete results.
3. No deduplication across Property and Sale hits.
4. No scoring — every hit is equal.
5. No person-level grouping — "SMITH JOHN" and "SMITH, JOHN A" on different parcels appear as unrelated rows.
6. Raw JSON output is unbrowseable.

## Goals

- Replace the CLI with a web UI that can browse and drill into resident search results.
- Group records by "person" (collapsing name variants).
- Rank persons by how confidently they match the query.
- Reuse the existing mapping package so results can highlight parcels on the Alexandria map.

## Non-Goals

- Nickname resolution (Bob ↔ Robert).
- Typo tolerance / fuzzy text matching.
- Machine-learned ranking.
- Cross-person "probably the same human" merging beyond what normalization provides.
- URL state, history, or CSV export (may be added later; out of scope now).

## Architecture

All work lives in existing packages — no new package.

```
packages/
  database/
    prisma/
      fts.sql                 NEW — FTS5 virtual table DDL
      buildSearchIndex.ts     NEW — populates name_fts after loadData
      normalize.ts            NEW — name tokenization + person keying
      group.ts                NEW — collapse FTS hits into persons
      score.ts                NEW — rank persons and properties
      __tests__/              NEW — vitest unit tests
  mapping/
    src/
      serve.ts                EDIT — add /api/search and /api/property/:id
      search/
        index.ts              NEW — search() entrypoint
        fts.ts                NEW — FTS5 query layer
    public/
      index-search.html       NEW — search UI with embedded map
```

### Data flow

1. User types a name into the search page. Keystrokes are debounced 150ms.
2. `GET /api/search?q=...` hits `serve.ts`, which delegates to `search/index.ts`.
3. Query is normalized into tokens. FTS5 `MATCH` against `name_fts` returns up to 500 raw hits.
4. Raw hits are grouped by `personKey` into persons, each carrying 1..N properties with roles.
5. Persons are scored and sorted. Response is persons → properties, with current assessment inlined.
6. Client renders the list and tells the map to highlight all matched account numbers via a layer filter on the already-loaded PMTiles.

### Why FTS5 lives in the database package

The FTS index is a property of the data, not the viewer. If a future frontend (TUI, notebook, different web app) wants resident search, it uses the same `name_fts` table and the same `normalize`/`group`/`score` modules via workspace import. The mapping package is just one consumer.

## Name Normalization (`normalize.ts`)

Foundation for everything downstream. `normalize(raw)` returns an **array** of `{tokens, personKey, isEntity}` — one entry per detected human, because a single owner field may contain multiple people.

### Rules

**Pre-split** on `&`, `/`, ` AND ` — one raw string may yield multiple people. When the right half lacks a surname (`SMITH JOHN & JANE`), it inherits the surname from the left half.

**Per half:**

1. Uppercase.
2. Strip punctuation: `,`, `.`, `&`, `/`.
3. Split on whitespace.
4. Drop noise tokens: `TRUSTEE`, `TRUST`, `ESTATE`, `ETAL`, `ET AL`, `JR`, `SR`, `II`, `III`, `IV`, `LLC`, `INC`, and any single-letter middle initial.
5. Drop tokens shorter than 2 chars after the above.
6. If any of `TRUST`, `LLC`, `INC`, `ESTATE` was present before stripping, mark `isEntity: true`. Entities still produce a person record — they are not dropped — but the score demotes them and the UI distinguishes them.

**`personKey`** = surviving tokens, sorted alphabetically, joined with `|`.

- `SMITH, JOHN A` → tokens `[SMITH, JOHN]` → key `JOHN|SMITH`
- `SMITH JOHN A TRUSTEE` → same key `JOHN|SMITH`
- `SMITH JOHN & SMITH JANE` → two entries: `JOHN|SMITH` and `JANE|SMITH`
- `SMITH FAMILY TRUST` → tokens `[SMITH, FAMILY]` (TRUST stripped as noise), key `FAMILY|SMITH`, `isEntity: true`

### Known limitations

- Nicknames do not collapse.
- Typos do not collapse (FTS5 is not fuzzy).
- `JOHN A SMITH` and `JOHN B SMITH` collapse to one person. Intentional; the alternative over-splits more often. When the underlying rows had different initials, the UI surfaces a note.

## FTS5 Schema & Query (`fts.sql`, `buildSearchIndex.ts`, `fts.ts`)

### Schema

```sql
CREATE VIRTUAL TABLE name_fts USING fts5(
  person_key UNINDEXED,
  display_name,
  tokens,
  role UNINDEXED,          -- 'owner' | 'grantee' | 'grantor'
  property_id UNINDEXED,
  sale_id UNINDEXED,       -- null for owner rows
  is_entity UNINDEXED,
  tokenize = 'unicode61 remove_diacritics 2'
);
```

### Population

Batch rebuild, not incremental triggers. The DB is rebuilt from JSON on every `yarn db` anyway, so triggers buy nothing. `buildSearchIndex.ts`:

1. `DELETE FROM name_fts`.
2. Stream all `Property` rows. For each, run `normalize(owner)` → emit one FTS row per person detected, `role='owner'`, `sale_id=NULL`.
3. Stream all `Sale` rows. For each, emit rows for `grantee` and `grantor` with the matching role.
4. All inserts in a single transaction.

The `db` pipeline in `packages/database/package.json` becomes:

```
db:deleteDatabase && db:prepDatabase && db:loadData && db:buildSearchIndex
```

### Query

```ts
function ftsSearch(rawQuery: string): FtsHit[] {
  const tokens = normalize(rawQuery)[0]?.tokens ?? [];
  if (tokens.length === 0) return [];

  const matchExpr = tokens.map(t => `${t}*`).join(' AND ');

  return db.prepare(`
    SELECT
      person_key, display_name, tokens, role,
      property_id, sale_id, is_entity,
      bm25(name_fts) AS bm25_score
    FROM name_fts
    WHERE tokens MATCH ?
    ORDER BY bm25_score
    LIMIT 500
  `).all(matchExpr);
}
```

- **Prefix matching** (`token*`) enables type-ahead: "jo smi" matches "JOHN SMITH".
- **AND-joined** tokens mean every query token must be present — no noise from surname-only hits when the user typed a full name.
- **LIMIT 500** gives grouping enough headroom to collapse many rows into fewer persons without dropping the long tail.

### Edge cases

- Empty query after normalization (e.g., user typed `"jr"`): return `[]` with warning.
- Single-token query: works; `smith*` matches.
- Query with only stripped noise: treated as empty.

## Grouping (`group.ts`)

Folds FTS rows into persons keyed by `person_key`:

```ts
type PersonHit = {
  personKey: string;
  displayNames: string[];  // distinct raw strings seen
  isEntity: boolean;       // true iff all source rows were entities
  properties: Map<string, {
    roles: Set<'owner' | 'grantee' | 'grantor'>;
    bestBm25: number;      // min (best) across rows for this property
  }>;
  bestBm25: number;        // min across all rows for this person
  rowCount: number;
};
```

A single property under a person may carry multiple roles (they owned it *and* purchased it — different Property/Sale source rows).

## Scoring (`score.ts`)

### Person score (sorts the result list)

```
personScore =
    w1 * -bestBm25
  + w2 * exactTokenMatchBonus
  + w3 * log(propertyCount + 1)
  + w4 * currentOwnerBonus
  - w5 * entityPenalty
  - w6 * ambiguityPenalty
```

- `exactTokenMatchBonus`: all query tokens matched as whole tokens, not just prefixes.
- `currentOwnerBonus`: at least one property under this person has role `'owner'`.
- `entityPenalty`: applied when `isEntity` is true and the query did not look like an entity query.
- `ambiguityPenalty`: many persons matched the same query → each is less confident.

Starting weights (one constants block in `score.ts`, tunable after field use):

```
w1 = 1.0   // bm25 relevance
w2 = 2.0   // exact-token bonus
w3 = 0.5   // log(propertyCount)
w4 = 1.0   // current owner
w5 = 0.3   // entity penalty
w6 = 0.2   // ambiguity
```

### Property score (sorts expansion within a person)

```
propScore =
    w1 * -bestBm25
  + (role === 'owner'   ? 1.0 : 0)
  + (role === 'grantee' ? 0.3 : 0)
```

### Confidence tiers

Raw scores are hard to read. The response bucket is displayed as a badge:

- **high** — all query tokens matched as whole tokens, and exactly one person in the top 3 scores above a threshold.
- **medium** — all query tokens matched but multiple persons cluster near the top.
- **low** — only prefix-partial matches, or query was very short.

Raw score is shown only in `?debug=1` mode.

### Rationale

BM25 alone would rank a one-off historical sale above a current three-property owner — BM25 favors rare terms in short documents. The property-count and current-owner bonuses encode "where does this person live" as the actual question. BM25 remains the dominant term so text relevance still drives the top.

## HTTP API

Added to `packages/mapping/src/serve.ts`.

### `GET /api/search?q=<string>&limit=<number>`

- `q` required. Server-side normalized.
- `limit` optional, default 50, max 200. Caps the number of **persons** returned.

**Response:**

```json
{
  "query": "john smith",
  "normalizedTokens": ["JOHN", "SMITH"],
  "personCount": 7,
  "persons": [
    {
      "personKey": "JOHN|SMITH",
      "displayNames": ["SMITH, JOHN A", "SMITH JOHN"],
      "isEntity": false,
      "confidence": "high",
      "score": 4.82,
      "propertyCount": 2,
      "properties": [
        {
          "propertyId": "uuid...",
          "account": 12345678,
          "address": "123 KING ST",
          "roles": ["owner"],
          "currentAssessment": { "year": 2025, "total": 850000 },
          "propScore": 2.10
        }
      ]
    }
  ]
}
```

**Errors:**
- `q` missing or normalizes to empty: `200` with `personCount: 0, persons: [], warning: "query reduced to no searchable tokens"`. Not a 400 — this happens naturally as the user types.
- DB unavailable: `500` with `{ error: "search index unavailable" }`.

### `GET /api/property/:id`

Returns the full Property with all assessments and sales. Called lazily when the user expands a property card. Straightforward Prisma query.

### Caching

None on the server. SQLite is fast enough at this scale (~50k parcels). The client debounces 150ms.

## UI (`public/index-search.html`)

Standalone page matching the style of existing map pages — vanilla HTML, MapLibre + PMTiles from CDN, no build step.

### Layout

Two panes: a scrollable results list on the left, an embedded map on the right. Top bar with the search input.

### Interaction

1. Type → 150ms debounce → `fetch('/api/search?q=...')` → render.
2. Results render as collapsed person cards sorted by score, with a confidence badge.
3. Click a person card → expand to show property rows with address + current assessment. Map highlights all of that person's parcels and fits the viewport to their bounding box.
4. Click a property row → map zooms to that parcel and opens the existing click-info panel (reused from `index-assessments.html`).
5. Hover a person card → map dims non-matching parcels (soft preview, no viewport change).
6. Click empty map or clear search → reset.

### Map highlight implementation

The enriched PMTiles already carries `ACCOUNTNO` per parcel. Two new layers on top of the existing parcel layer:

- `search-matches-fill` — filtered by `['in', ['get', 'ACCOUNTNO'], ['literal', matchedAccounts]]`, vivid fill.
- `search-selected-outline` — thicker outline for the currently-selected person.

Updates happen via `map.setFilter(...)`. No new tile fetching.

### Debug mode

`?debug=1` in the URL reveals raw person/property scores and the normalized tokens for the current query. Used for weight tuning without code changes.

### Confidence badges

- high → green pill
- medium → amber pill
- low → gray pill

### Reuse

Map initialization and the parcel-click info panel are copy-pasted from `index-assessments.html` (~40 lines). Factoring into a shared JS file is deferred until a third page appears.

## Testing

Scaled-down: targeted unit tests for the non-obvious logic, manual smoke for end-to-end feel.

### Unit tests

Colocated in `packages/database/prisma/__tests__/`:

- **`normalize.test.ts`** — table-driven over the examples above. Assert tokens, `personKey`, multi-person splits, `isEntity` flag.
- **`score.test.ts`** — relative ordering: current owner beats historical grantee with same BM25; all-tokens-exact beats prefix-only; entity penalty only on entities.
- **`group.test.ts`** — two rows with same `personKey` collapse; two rows with different keys don't.

### Not tested

FTS5 itself (SQLite's job). The HTTP glue. The HTML page.

### Test runner

If no runner is configured in the repo, add **vitest** to the database package (lightweight, native ESM, works with `tsx`). Do not retrofit tests onto existing code — cover only the new modules.

### Smoke script

`yarn search:smoke` in the database package runs `search("john smith")`, `search("smith")`, `search("llc")`, `search("jr")` and prints top 5 persons per query. Fast sanity check after weight tuning.

## Wiring Checklist

1. `packages/database/prisma/fts.sql` — new file with FTS5 DDL.
2. `packages/database/prisma/buildSearchIndex.ts` — new script.
3. `packages/database/prisma/normalize.ts`, `group.ts`, `score.ts` — new modules.
4. `packages/database/prisma/__tests__/` — new unit tests.
5. `packages/database/package.json` — add `db:buildSearchIndex`, `search:smoke`; update `db` to chain `buildSearchIndex` after `loadData`; add vitest dev dep if missing.
6. `packages/mapping/src/search/` — new `index.ts` and `fts.ts`, importing from database package via workspace.
7. `packages/mapping/src/serve.ts` — add `/api/search` and `/api/property/:id` routes.
8. `packages/mapping/public/index-search.html` — new UI page.
9. Root `package.json` — remove `find-resident` passthrough.
10. `packages/database/package.json` — remove `find-resident` script.
11. Delete `packages/database/prisma/findResident.ts`.
12. `CLAUDE.md` — document the new pipeline step and how to open the search UI.

### Cross-package coupling

`normalize.ts`, `group.ts`, `score.ts` live in the database package because they are properties of the data. The mapping package imports them via workspace. Alternative (duplicate in mapping) was rejected as unnecessary duplication of modules that will rarely change once tuned.
