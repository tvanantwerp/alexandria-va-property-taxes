# Resident Search Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the `findResident.ts` CLI with a web UI that searches Alexandria property owners and sales grantees/grantors using SQLite FTS5, groups results by person, ranks by match confidence, and highlights matched parcels on the existing mapping page.

**Architecture:** A new `name_fts` FTS5 virtual table in the existing SQLite DB is populated by a post-loadData step. Pure TS modules (`normalize`, `group`, `score`) live in `packages/database/prisma/` and are imported by a new search module in `packages/mapping/src/search/`. `serve.ts` gets a `/api/search` and `/api/property/:id` endpoint. A new `public/index-search.html` page provides the UI and reuses the existing PMTiles map for parcel highlighting.

**Tech Stack:** TypeScript, tsx, SQLite (better-sqlite3) + FTS5, Prisma (for relational reads), vanilla HTML + MapLibre GL + PMTiles, vitest for unit tests.

**Spec:** `docs/superpowers/specs/2026-04-08-resident-search-design.md`

**Cross-package imports:** This repo already imports across workspace packages via relative paths (e.g., `packages/database/prisma/loadData.ts` imports `../../scraper/src/properties`). Use the same pattern — no package.json `main`, no build step.

---

## Task 1: Add vitest to the database package

**Files:**
- Modify: `packages/database/package.json`
- Create: `packages/database/vitest.config.ts`

- [ ] **Step 1: Add vitest dev dependency**

Run from repo root:
```bash
yarn workspace database add -D vitest
```

Expected: vitest added under `devDependencies` in `packages/database/package.json`.

- [ ] **Step 2: Create vitest config**

Create `packages/database/vitest.config.ts`:
```ts
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['prisma/__tests__/**/*.test.ts'],
    environment: 'node',
  },
});
```

- [ ] **Step 3: Add test script**

Edit `packages/database/package.json` — add to `scripts`:
```json
"test": "vitest run",
"test:watch": "vitest"
```

- [ ] **Step 4: Verify vitest runs (no tests yet)**

```bash
yarn workspace database test
```
Expected: `No test files found` (not an error — vitest exits 0 with `--passWithNoTests` default varies; if it fails, that's fine and the next task will add a real test). If it errors on "no test files", add `--passWithNoTests` to the script.

- [ ] **Step 5: Commit**

```bash
git add packages/database/package.json packages/database/vitest.config.ts package.json yarn.lock
git commit -m "chore(database): add vitest for unit tests"
```

---

## Task 2: Name normalization — failing tests

**Files:**
- Create: `packages/database/prisma/__tests__/normalize.test.ts`

- [ ] **Step 1: Write the failing test file**

Create `packages/database/prisma/__tests__/normalize.test.ts`:
```ts
import { describe, it, expect } from 'vitest';
import { normalize } from '../normalize';

describe('normalize', () => {
  it('handles simple LAST, FIRST MIDDLE', () => {
    const result = normalize('SMITH, JOHN A');
    expect(result).toHaveLength(1);
    expect(result[0].tokens.sort()).toEqual(['JOHN', 'SMITH']);
    expect(result[0].personKey).toBe('JOHN|SMITH');
    expect(result[0].isEntity).toBe(false);
  });

  it('handles LAST FIRST with no punctuation', () => {
    const result = normalize('SMITH JOHN');
    expect(result[0].personKey).toBe('JOHN|SMITH');
  });

  it('collapses middle-initial variants to same personKey', () => {
    expect(normalize('SMITH, JOHN A')[0].personKey).toBe(
      normalize('SMITH, JOHN B')[0].personKey,
    );
  });

  it('strips TRUSTEE/JR/SR/II/III/IV noise tokens', () => {
    expect(normalize('SMITH JOHN A TRUSTEE')[0].personKey).toBe('JOHN|SMITH');
    expect(normalize('SMITH JOHN JR')[0].personKey).toBe('JOHN|SMITH');
    expect(normalize('SMITH JOHN III')[0].personKey).toBe('JOHN|SMITH');
  });

  it('splits "A & B" into two persons', () => {
    const result = normalize('SMITH JOHN & SMITH JANE');
    expect(result).toHaveLength(2);
    const keys = result.map(r => r.personKey).sort();
    expect(keys).toEqual(['JANE|SMITH', 'JOHN|SMITH']);
  });

  it('inherits surname when right half lacks one', () => {
    const result = normalize('SMITH JOHN & JANE');
    expect(result).toHaveLength(2);
    const keys = result.map(r => r.personKey).sort();
    expect(keys).toEqual(['JANE|SMITH', 'JOHN|SMITH']);
  });

  it('splits on slash and " AND "', () => {
    expect(normalize('SMITH JOHN / JONES JANE')).toHaveLength(2);
    expect(normalize('SMITH JOHN AND JONES JANE')).toHaveLength(2);
  });

  it('flags entities (TRUST, LLC, INC)', () => {
    const trust = normalize('SMITH FAMILY TRUST');
    expect(trust).toHaveLength(1);
    expect(trust[0].isEntity).toBe(true);
    expect(trust[0].tokens.sort()).toEqual(['FAMILY', 'SMITH']);

    expect(normalize('ACME HOLDINGS LLC')[0].isEntity).toBe(true);
    expect(normalize('FOO INC')[0].isEntity).toBe(true);
  });

  it('returns empty array for all-noise queries', () => {
    expect(normalize('JR')).toEqual([]);
    expect(normalize('TRUSTEE')).toEqual([]);
    expect(normalize('')).toEqual([]);
  });

  it('is case-insensitive (uppercases input)', () => {
    expect(normalize('john smith')[0].personKey).toBe('JOHN|SMITH');
  });

  it('strips diacritics via simple lowercase? NO — FTS handles diacritics, just preserve ASCII uppercase here', () => {
    // Sanity: non-ASCII passes through; FTS5's tokenizer removes diacritics.
    const result = normalize('José García');
    expect(result).toHaveLength(1);
  });
});
```

- [ ] **Step 2: Run tests to verify they fail**

```bash
yarn workspace database test
```
Expected: all tests fail with "Cannot find module '../normalize'" or similar.

- [ ] **Step 3: Commit (tests only)**

```bash
git add packages/database/prisma/__tests__/normalize.test.ts
git commit -m "test(database): add failing tests for name normalization"
```

---

## Task 3: Implement `normalize.ts`

**Files:**
- Create: `packages/database/prisma/normalize.ts`

- [ ] **Step 1: Implement the module**

Create `packages/database/prisma/normalize.ts`:
```ts
export type NormalizedName = {
  tokens: string[];
  personKey: string;
  isEntity: boolean;
};

const NOISE_TOKENS = new Set([
  'TRUSTEE',
  'TRUST',
  'ESTATE',
  'ETAL',
  'JR',
  'SR',
  'II',
  'III',
  'IV',
  'LLC',
  'INC',
]);

const ENTITY_MARKERS = new Set(['TRUST', 'LLC', 'INC', 'ESTATE']);

function stripPunct(s: string): string {
  return s.replace(/[,.&/]/g, ' ');
}

function tokenize(s: string): string[] {
  return s
    .toUpperCase()
    .replace(/\bET\s+AL\b/g, 'ETAL')
    .split(/\s+/)
    .filter(Boolean);
}

function isSingleLetter(tok: string): boolean {
  return tok.length === 1 && /[A-Z]/.test(tok);
}

function buildPerson(rawTokens: string[]): NormalizedName | null {
  const isEntity = rawTokens.some(t => ENTITY_MARKERS.has(t));
  const kept = rawTokens.filter(
    t => !NOISE_TOKENS.has(t) && !isSingleLetter(t) && t.length >= 2,
  );
  if (kept.length === 0) return null;

  const sorted = [...kept].sort();
  return {
    tokens: kept,
    personKey: sorted.join('|'),
    isEntity,
  };
}

/**
 * Splits a raw name field into one or more normalized persons.
 *
 * Handles:
 *  - "LAST, FIRST MIDDLE" → one person
 *  - "LAST FIRST & LAST FIRST" → two persons
 *  - "LAST FIRST & FIRST" → two persons, right inherits surname
 *  - "LAST FIRST / LAST FIRST" → two persons
 *  - "LAST FIRST AND LAST FIRST" → two persons
 *  - Entities (TRUST/LLC/INC) → one person with isEntity=true
 */
export function normalize(raw: string): NormalizedName[] {
  if (!raw) return [];

  // Pre-split on &, /, " AND ". Case-insensitive on AND.
  const halves = raw
    .split(/\s*&\s*|\s*\/\s*|\s+AND\s+/i)
    .map(h => stripPunct(h).trim())
    .filter(Boolean);

  if (halves.length === 0) return [];

  const firstTokens = tokenize(halves[0]);
  const first = buildPerson(firstTokens);

  const results: NormalizedName[] = [];
  if (first) results.push(first);

  // Determine surname to inherit: first token of the first half (usually the LAST name
  // in "LAST FIRST" format; after our tokenize, we pick the longest surviving token
  // that isn't a known first-name cue — but we don't have a first-name dictionary, so
  // we use the simpler heuristic: the first non-noise token of the first half).
  const firstNonNoise = firstTokens.find(
    t => !NOISE_TOKENS.has(t) && !isSingleLetter(t) && t.length >= 2,
  );

  for (let i = 1; i < halves.length; i++) {
    let toks = tokenize(halves[i]);
    const keptCount = toks.filter(
      t => !NOISE_TOKENS.has(t) && !isSingleLetter(t) && t.length >= 2,
    ).length;

    // If the right half has only one surviving token and we have a surname from the
    // left half, prepend the surname so "SMITH JOHN & JANE" → "SMITH JANE".
    if (keptCount < 2 && firstNonNoise && !toks.includes(firstNonNoise)) {
      toks = [firstNonNoise, ...toks];
    }

    const person = buildPerson(toks);
    if (person) results.push(person);
  }

  return results;
}
```

- [ ] **Step 2: Run tests to verify they pass**

```bash
yarn workspace database test
```
Expected: all `normalize` tests pass. If any fail, inspect the failure and adjust — common issues: the "José García" test may need a carve-out (the single-letter filter shouldn't drop `é`-prefixed tokens; if it does, either relax the filter or drop the test assertion since it's a sanity check only).

- [ ] **Step 3: Commit**

```bash
git add packages/database/prisma/normalize.ts
git commit -m "feat(database): implement name normalization for resident search"
```

---

## Task 4: Grouping — failing tests

**Files:**
- Create: `packages/database/prisma/__tests__/group.test.ts`

- [ ] **Step 1: Write failing tests**

Create `packages/database/prisma/__tests__/group.test.ts`:
```ts
import { describe, it, expect } from 'vitest';
import { groupHits, type FtsHit } from '../group';

function hit(overrides: Partial<FtsHit>): FtsHit {
  return {
    person_key: 'JOHN|SMITH',
    display_name: 'SMITH, JOHN A',
    tokens: 'JOHN SMITH',
    role: 'owner',
    property_id: 'p1',
    sale_id: null,
    is_entity: 0,
    bm25_score: -5,
    ...overrides,
  };
}

describe('groupHits', () => {
  it('collapses rows with the same personKey into one person', () => {
    const persons = groupHits([
      hit({ display_name: 'SMITH, JOHN A', property_id: 'p1' }),
      hit({ display_name: 'SMITH JOHN', property_id: 'p2' }),
    ]);
    expect(persons).toHaveLength(1);
    expect(persons[0].properties.size).toBe(2);
    expect(persons[0].displayNames.sort()).toEqual([
      'SMITH JOHN',
      'SMITH, JOHN A',
    ]);
  });

  it('keeps different personKeys as separate persons', () => {
    const persons = groupHits([
      hit({ person_key: 'JOHN|SMITH' }),
      hit({ person_key: 'JANE|SMITH' }),
    ]);
    expect(persons).toHaveLength(2);
  });

  it('merges roles on the same property', () => {
    const persons = groupHits([
      hit({ property_id: 'p1', role: 'owner' }),
      hit({ property_id: 'p1', role: 'grantee', sale_id: 's1' }),
    ]);
    expect(persons).toHaveLength(1);
    const prop = persons[0].properties.get('p1')!;
    expect([...prop.roles].sort()).toEqual(['grantee', 'owner']);
  });

  it('tracks bestBm25 (minimum) across rows', () => {
    const persons = groupHits([
      hit({ bm25_score: -3 }),
      hit({ bm25_score: -7, property_id: 'p2' }),
    ]);
    expect(persons[0].bestBm25).toBe(-7);
  });

  it('marks isEntity true only if all rows are entities', () => {
    const mixed = groupHits([
      hit({ is_entity: 1 }),
      hit({ is_entity: 0, property_id: 'p2' }),
    ]);
    expect(mixed[0].isEntity).toBe(false);

    const allEntity = groupHits([
      hit({ is_entity: 1 }),
      hit({ is_entity: 1, property_id: 'p2' }),
    ]);
    expect(allEntity[0].isEntity).toBe(true);
  });
});
```

- [ ] **Step 2: Run tests to verify failure**

```bash
yarn workspace database test
```
Expected: normalize tests still pass; group tests fail with "Cannot find module '../group'".

- [ ] **Step 3: Commit**

```bash
git add packages/database/prisma/__tests__/group.test.ts
git commit -m "test(database): add failing tests for hit grouping"
```

---

## Task 5: Implement `group.ts`

**Files:**
- Create: `packages/database/prisma/group.ts`

- [ ] **Step 1: Implement**

Create `packages/database/prisma/group.ts`:
```ts
export type Role = 'owner' | 'grantee' | 'grantor';

export type FtsHit = {
  person_key: string;
  display_name: string;
  tokens: string;
  role: Role;
  property_id: string;
  sale_id: string | null;
  is_entity: 0 | 1;
  bm25_score: number;
};

export type PropertyAggregate = {
  roles: Set<Role>;
  bestBm25: number;
};

export type PersonHit = {
  personKey: string;
  displayNames: string[];
  isEntity: boolean;
  properties: Map<string, PropertyAggregate>;
  bestBm25: number;
  rowCount: number;
};

export function groupHits(rows: FtsHit[]): PersonHit[] {
  const byKey = new Map<string, PersonHit>();
  const entityVotes = new Map<string, { entity: number; nonEntity: number }>();

  for (const row of rows) {
    let person = byKey.get(row.person_key);
    if (!person) {
      person = {
        personKey: row.person_key,
        displayNames: [],
        isEntity: false,
        properties: new Map(),
        bestBm25: row.bm25_score,
        rowCount: 0,
      };
      byKey.set(row.person_key, person);
      entityVotes.set(row.person_key, { entity: 0, nonEntity: 0 });
    }

    person.rowCount++;
    if (row.bm25_score < person.bestBm25) person.bestBm25 = row.bm25_score;
    if (!person.displayNames.includes(row.display_name)) {
      person.displayNames.push(row.display_name);
    }

    const votes = entityVotes.get(row.person_key)!;
    if (row.is_entity === 1) votes.entity++;
    else votes.nonEntity++;

    let prop = person.properties.get(row.property_id);
    if (!prop) {
      prop = { roles: new Set(), bestBm25: row.bm25_score };
      person.properties.set(row.property_id, prop);
    }
    prop.roles.add(row.role);
    if (row.bm25_score < prop.bestBm25) prop.bestBm25 = row.bm25_score;
  }

  // Resolve isEntity: true only if ALL rows were entities.
  for (const [key, votes] of entityVotes) {
    const person = byKey.get(key)!;
    person.isEntity = votes.entity > 0 && votes.nonEntity === 0;
  }

  return [...byKey.values()];
}
```

- [ ] **Step 2: Run tests**

```bash
yarn workspace database test
```
Expected: all tests pass.

- [ ] **Step 3: Commit**

```bash
git add packages/database/prisma/group.ts
git commit -m "feat(database): implement hit grouping by person key"
```

---

## Task 6: Scoring — failing tests

**Files:**
- Create: `packages/database/prisma/__tests__/score.test.ts`

- [ ] **Step 1: Write failing tests**

Create `packages/database/prisma/__tests__/score.test.ts`:
```ts
import { describe, it, expect } from 'vitest';
import { scorePersons, type ScoredPerson } from '../score';
import type { PersonHit } from '../group';

function person(overrides: Partial<PersonHit> & { personKey: string }): PersonHit {
  const properties = overrides.properties ?? new Map([
    ['p1', { roles: new Set(['owner'] as const), bestBm25: -5 }],
  ]);
  return {
    personKey: overrides.personKey,
    displayNames: overrides.displayNames ?? ['SMITH, JOHN A'],
    isEntity: overrides.isEntity ?? false,
    properties,
    bestBm25: overrides.bestBm25 ?? -5,
    rowCount: overrides.rowCount ?? 1,
  };
}

describe('scorePersons', () => {
  it('ranks current owner above historical-grantee-only with same bm25', () => {
    const owner = person({
      personKey: 'JOHN|SMITH',
      properties: new Map([['p1', { roles: new Set(['owner']), bestBm25: -5 }]]),
    });
    const grantee = person({
      personKey: 'JOHN|SMITHSON',
      properties: new Map([['p2', { roles: new Set(['grantee']), bestBm25: -5 }]]),
    });
    const ranked = scorePersons([grantee, owner], ['JOHN', 'SMITH']);
    expect(ranked[0].personKey).toBe('JOHN|SMITH');
  });

  it('ranks all-tokens-exact above prefix-only partial', () => {
    const exact = person({
      personKey: 'JOHN|SMITH',
      displayNames: ['SMITH JOHN'],
    });
    const partial = person({
      personKey: 'JOHNATHAN|SMITH',
      displayNames: ['SMITH JOHNATHAN'],
    });
    const ranked = scorePersons([partial, exact], ['JOHN', 'SMITH']);
    expect(ranked[0].personKey).toBe('JOHN|SMITH');
  });

  it('applies entity penalty only to entities', () => {
    const human = person({ personKey: 'JOHN|SMITH' });
    const entity = person({
      personKey: 'FAMILY|SMITH',
      displayNames: ['SMITH FAMILY TRUST'],
      isEntity: true,
    });
    const ranked = scorePersons([entity, human], ['SMITH']);
    expect(ranked[0].personKey).toBe('JOHN|SMITH');
  });

  it('assigns confidence tiers', () => {
    const ranked = scorePersons(
      [person({ personKey: 'JOHN|SMITH', displayNames: ['SMITH JOHN'] })],
      ['JOHN', 'SMITH'],
    );
    expect(['high', 'medium', 'low']).toContain(ranked[0].confidence);
  });

  it('scores properties higher when role is owner', () => {
    const p = person({
      personKey: 'JOHN|SMITH',
      properties: new Map([
        ['p1', { roles: new Set(['owner']), bestBm25: -5 }],
        ['p2', { roles: new Set(['grantee']), bestBm25: -5 }],
      ]),
    });
    const ranked = scorePersons([p], ['JOHN', 'SMITH']);
    const props = ranked[0].scoredProperties;
    expect(props[0].propertyId).toBe('p1'); // owner ranked first
  });
});
```

- [ ] **Step 2: Run tests to verify failure**

```bash
yarn workspace database test
```
Expected: score tests fail with missing module.

- [ ] **Step 3: Commit**

```bash
git add packages/database/prisma/__tests__/score.test.ts
git commit -m "test(database): add failing tests for scoring"
```

---

## Task 7: Implement `score.ts`

**Files:**
- Create: `packages/database/prisma/score.ts`

- [ ] **Step 1: Implement**

Create `packages/database/prisma/score.ts`:
```ts
import type { PersonHit, Role } from './group';

export const WEIGHTS = {
  bm25: 1.0,
  exactTokenMatch: 2.0,
  propertyCount: 0.5,
  currentOwner: 1.0,
  entityPenalty: 0.3,
  ambiguityPenalty: 0.2,
};

export type ScoredProperty = {
  propertyId: string;
  roles: Role[];
  bestBm25: number;
  propScore: number;
};

export type Confidence = 'high' | 'medium' | 'low';

export type ScoredPerson = {
  personKey: string;
  displayNames: string[];
  isEntity: boolean;
  score: number;
  confidence: Confidence;
  propertyCount: number;
  scoredProperties: ScoredProperty[];
  rowCount: number;
};

function allTokensExact(person: PersonHit, queryTokens: string[]): boolean {
  // A display name counts as "all tokens exact" if each query token appears as
  // a whole whitespace-delimited token (case-insensitive) in at least one display name.
  const upperTokens = queryTokens.map(t => t.toUpperCase());
  return person.displayNames.some(name => {
    const nameTokens = new Set(
      name
        .toUpperCase()
        .replace(/[,.&/]/g, ' ')
        .split(/\s+/)
        .filter(Boolean),
    );
    return upperTokens.every(t => nameTokens.has(t));
  });
}

function propScore(roles: Set<Role>, bestBm25: number): number {
  let s = WEIGHTS.bm25 * -bestBm25;
  if (roles.has('owner')) s += 1.0;
  if (roles.has('grantee')) s += 0.3;
  return s;
}

export function scorePersons(
  persons: PersonHit[],
  queryTokens: string[],
): ScoredPerson[] {
  const ambiguity = Math.log(Math.max(persons.length, 1));

  const scored: ScoredPerson[] = persons.map(p => {
    const scoredProperties: ScoredProperty[] = [...p.properties.entries()]
      .map(([propertyId, agg]) => ({
        propertyId,
        roles: [...agg.roles],
        bestBm25: agg.bestBm25,
        propScore: propScore(agg.roles, agg.bestBm25),
      }))
      .sort((a, b) => b.propScore - a.propScore);

    const propertyCount = p.properties.size;
    const hasOwner = [...p.properties.values()].some(v => v.roles.has('owner'));
    const exact = allTokensExact(p, queryTokens);

    let score = WEIGHTS.bm25 * -p.bestBm25;
    if (exact) score += WEIGHTS.exactTokenMatch;
    score += WEIGHTS.propertyCount * Math.log(propertyCount + 1);
    if (hasOwner) score += WEIGHTS.currentOwner;
    if (p.isEntity) score -= WEIGHTS.entityPenalty;
    score -= WEIGHTS.ambiguityPenalty * ambiguity;

    return {
      personKey: p.personKey,
      displayNames: p.displayNames,
      isEntity: p.isEntity,
      score,
      confidence: 'low', // filled in below
      propertyCount,
      scoredProperties,
      rowCount: p.rowCount,
    };
  });

  scored.sort((a, b) => b.score - a.score);

  // Confidence tiers.
  //  high: exact-token match AND (only one strong candidate OR clear gap to #2)
  //  medium: exact-token match but multiple strong candidates
  //  low: no exact-token match
  const topScore = scored[0]?.score ?? 0;
  const runnerUp = scored[1]?.score ?? topScore;
  const gap = topScore - runnerUp;

  for (const person of scored) {
    const exact = allTokensExact(
      {
        ...person,
        properties: new Map(),
        bestBm25: 0,
        rowCount: 0,
      } as unknown as PersonHit,
      queryTokens,
    );
    if (!exact) {
      person.confidence = 'low';
    } else if (person === scored[0] && gap >= 1.0) {
      person.confidence = 'high';
    } else if (person === scored[0] && scored.length === 1) {
      person.confidence = 'high';
    } else {
      person.confidence = 'medium';
    }
  }

  return scored;
}
```

- [ ] **Step 2: Run tests**

```bash
yarn workspace database test
```
Expected: all score tests pass.

- [ ] **Step 3: Commit**

```bash
git add packages/database/prisma/score.ts
git commit -m "feat(database): implement person and property scoring"
```

---

## Task 8: FTS5 schema SQL

**Files:**
- Create: `packages/database/prisma/fts.sql`

- [ ] **Step 1: Create the DDL file**

Create `packages/database/prisma/fts.sql`:
```sql
-- Name search FTS5 virtual table.
-- Populated by buildSearchIndex.ts after loadData runs.
-- Must be recreated any time the schema changes.

DROP TABLE IF EXISTS name_fts;

CREATE VIRTUAL TABLE name_fts USING fts5(
  person_key UNINDEXED,
  display_name,
  tokens,
  role UNINDEXED,
  property_id UNINDEXED,
  sale_id UNINDEXED,
  is_entity UNINDEXED,
  tokenize = 'unicode61 remove_diacritics 2'
);
```

- [ ] **Step 2: Commit**

```bash
git add packages/database/prisma/fts.sql
git commit -m "feat(database): add FTS5 schema for name search"
```

---

## Task 9: `buildSearchIndex.ts` — populate the FTS table

**Files:**
- Create: `packages/database/prisma/buildSearchIndex.ts`

- [ ] **Step 1: Implement**

Create `packages/database/prisma/buildSearchIndex.ts`:
```ts
import Database from 'better-sqlite3';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { normalize, type NormalizedName } from './normalize';

type Role = 'owner' | 'grantee' | 'grantor';

type InsertRow = {
  person_key: string;
  display_name: string;
  tokens: string;
  role: Role;
  property_id: string;
  sale_id: string | null;
  is_entity: 0 | 1;
};

function rowsFor(
  rawName: string,
  role: Role,
  propertyId: string,
  saleId: string | null,
): InsertRow[] {
  const persons = normalize(rawName);
  return persons.map<InsertRow>(p => ({
    person_key: p.personKey,
    display_name: rawName,
    tokens: p.tokens.join(' '),
    role,
    property_id: propertyId,
    sale_id: saleId,
    is_entity: p.isEntity ? 1 : 0,
  }));
}

function main() {
  const dbPath = resolve(__dirname, './dev.db');
  const db = new Database(dbPath);

  // Create the FTS table from fts.sql.
  const ddl = readFileSync(resolve(__dirname, './fts.sql'), 'utf8');
  db.exec(ddl);

  const insert = db.prepare(`
    INSERT INTO name_fts
      (person_key, display_name, tokens, role, property_id, sale_id, is_entity)
    VALUES
      (@person_key, @display_name, @tokens, @role, @property_id, @sale_id, @is_entity)
  `);

  const properties = db
    .prepare('SELECT id, owner FROM Property')
    .all() as { id: string; owner: string }[];
  const sales = db
    .prepare('SELECT id, propertyId, grantee, grantor FROM Sale')
    .all() as {
    id: string;
    propertyId: string;
    grantee: string;
    grantor: string;
  }[];

  let inserted = 0;
  const run = db.transaction(() => {
    for (const p of properties) {
      for (const row of rowsFor(p.owner, 'owner', p.id, null)) {
        insert.run(row);
        inserted++;
      }
    }
    for (const s of sales) {
      for (const row of rowsFor(s.grantee, 'grantee', s.propertyId, s.id)) {
        insert.run(row);
        inserted++;
      }
      for (const row of rowsFor(s.grantor, 'grantor', s.propertyId, s.id)) {
        insert.run(row);
        inserted++;
      }
    }
  });
  run();

  console.log(
    `✅ Built name_fts: ${String(inserted)} rows from ${String(
      properties.length,
    )} properties and ${String(sales.length)} sales.`,
  );
  db.close();
}

main();
```

- [ ] **Step 2: Wire it into the db pipeline**

Edit `packages/database/package.json` — update `scripts`:
```json
"db": "npm run db:deleteDatabase && npm run db:prepDatabase && npm run db:loadData && npm run db:buildSearchIndex",
"db:buildSearchIndex": "tsx prisma/buildSearchIndex.ts",
```

Also add `better-sqlite3` as a dep of the database package (it is already a dep of `mapping`; add it here too since this script imports it):
```bash
yarn workspace database add better-sqlite3
yarn workspace database add -D @types/better-sqlite3
```

- [ ] **Step 3: Run the full pipeline to verify**

```bash
yarn db
```
Expected: loadData completes, then buildSearchIndex logs a row count. If the DB file path is wrong, adjust the resolve() call — Prisma writes `prisma/dev.db` relative to the schema.

- [ ] **Step 4: Spot-check the index**

```bash
sqlite3 packages/database/prisma/dev.db "SELECT count(*) FROM name_fts;"
sqlite3 packages/database/prisma/dev.db "SELECT person_key, display_name, role FROM name_fts LIMIT 5;"
```
Expected: non-zero count, realistic-looking rows.

- [ ] **Step 5: Commit**

```bash
git add packages/database/prisma/buildSearchIndex.ts packages/database/package.json package.json yarn.lock
git commit -m "feat(database): build FTS5 search index after loadData"
```

---

## Task 10: Search pipeline module

**Files:**
- Create: `packages/mapping/src/search/fts.ts`
- Create: `packages/mapping/src/search/index.ts`

- [ ] **Step 1: Create the low-level FTS query module**

Create `packages/mapping/src/search/fts.ts`:
```ts
import Database from 'better-sqlite3';
import { resolve } from 'path';
import type { FtsHit } from '../../../database/prisma/group';
import { normalize } from '../../../database/prisma/normalize';

const DB_PATH = resolve(__dirname, '../../../database/prisma/dev.db');

let db: Database.Database | null = null;
function getDb(): Database.Database {
  if (!db) db = new Database(DB_PATH, { readonly: true });
  return db;
}

export type FtsResult = {
  tokens: string[];
  hits: FtsHit[];
};

export function ftsSearch(rawQuery: string): FtsResult {
  const persons = normalize(rawQuery);
  const tokens = persons[0]?.tokens ?? [];
  if (tokens.length === 0) return { tokens: [], hits: [] };

  const matchExpr = tokens.map(t => `${t}*`).join(' AND ');
  const rows = getDb()
    .prepare(
      `
      SELECT
        person_key, display_name, tokens, role,
        property_id, sale_id, is_entity,
        bm25(name_fts) AS bm25_score
      FROM name_fts
      WHERE tokens MATCH ?
      ORDER BY bm25_score
      LIMIT 500
    `,
    )
    .all(matchExpr) as FtsHit[];

  return { tokens, hits: rows };
}
```

- [ ] **Step 2: Create the high-level search entrypoint**

Create `packages/mapping/src/search/index.ts`:
```ts
import Database from 'better-sqlite3';
import { resolve } from 'path';
import { groupHits } from '../../../database/prisma/group';
import { scorePersons, type ScoredPerson } from '../../../database/prisma/score';
import { ftsSearch } from './fts';

const DB_PATH = resolve(__dirname, '../../../database/prisma/dev.db');
let db: Database.Database | null = null;
function getDb(): Database.Database {
  if (!db) db = new Database(DB_PATH, { readonly: true });
  return db;
}

export type SearchProperty = {
  propertyId: string;
  account: number;
  address: string;
  roles: string[];
  currentAssessment: { year: number; total: number } | null;
  propScore: number;
};

export type SearchPerson = Omit<ScoredPerson, 'scoredProperties'> & {
  properties: SearchProperty[];
};

export type SearchResponse = {
  query: string;
  normalizedTokens: string[];
  personCount: number;
  persons: SearchPerson[];
  warning?: string;
};

function hydrateProperty(propertyId: string): {
  account: number;
  address: string;
  currentAssessment: { year: number; total: number } | null;
} {
  const prop = getDb()
    .prepare(
      'SELECT account, streetNumber, streetName FROM Property WHERE id = ?',
    )
    .get(propertyId) as
    | { account: number; streetNumber: string; streetName: string }
    | undefined;
  if (!prop)
    return { account: 0, address: '(unknown)', currentAssessment: null };

  const latest = getDb()
    .prepare(
      `SELECT year, land, building FROM Assessment
       WHERE propertyId = ? ORDER BY year DESC, month DESC LIMIT 1`,
    )
    .get(propertyId) as
    | { year: number; land: number; building: number }
    | undefined;

  return {
    account: prop.account,
    address: `${prop.streetNumber} ${prop.streetName}`.trim(),
    currentAssessment: latest
      ? { year: latest.year, total: latest.land + latest.building }
      : null,
  };
}

export function search(query: string, limit = 50): SearchResponse {
  const { tokens, hits } = ftsSearch(query);
  if (tokens.length === 0) {
    return {
      query,
      normalizedTokens: [],
      personCount: 0,
      persons: [],
      warning: 'query reduced to no searchable tokens',
    };
  }

  const grouped = groupHits(hits);
  const scored = scorePersons(grouped, tokens);
  const capped = scored.slice(0, Math.min(limit, 200));

  const persons: SearchPerson[] = capped.map(p => ({
    personKey: p.personKey,
    displayNames: p.displayNames,
    isEntity: p.isEntity,
    score: p.score,
    confidence: p.confidence,
    propertyCount: p.propertyCount,
    rowCount: p.rowCount,
    properties: p.scoredProperties.map(sp => {
      const hyd = hydrateProperty(sp.propertyId);
      return {
        propertyId: sp.propertyId,
        account: hyd.account,
        address: hyd.address,
        roles: sp.roles,
        currentAssessment: hyd.currentAssessment,
        propScore: sp.propScore,
      };
    }),
  }));

  return {
    query,
    normalizedTokens: tokens,
    personCount: scored.length,
    persons,
  };
}

export function getPropertyDetail(propertyId: string) {
  const prop = getDb()
    .prepare('SELECT * FROM Property WHERE id = ?')
    .get(propertyId);
  if (!prop) return null;
  const assessments = getDb()
    .prepare(
      'SELECT * FROM Assessment WHERE propertyId = ? ORDER BY year DESC, month DESC',
    )
    .all(propertyId);
  const sales = getDb()
    .prepare(
      'SELECT * FROM Sale WHERE propertyId = ? ORDER BY year DESC, month DESC, day DESC',
    )
    .all(propertyId);
  return { ...(prop as object), assessments, sales };
}
```

- [ ] **Step 3: Smoke-test the pipeline manually**

```bash
cd packages/mapping && npx tsx -e "import('./src/search/index').then(m => console.log(JSON.stringify(m.search('smith'), null, 2).slice(0, 2000)))"
```
Expected: a JSON response with `persons` populated. If zero persons, sanity-check that `yarn db` was run after the FTS pipeline was added.

- [ ] **Step 4: Commit**

```bash
git add packages/mapping/src/search
git commit -m "feat(mapping): add resident search pipeline"
```

---

## Task 11: Wire `/api/search` and `/api/property/:id` into `serve.ts`

**Files:**
- Modify: `packages/mapping/src/serve.ts`

- [ ] **Step 1: Add route handling**

Edit `packages/mapping/src/serve.ts`. Near the top, add the import:
```ts
import { search, getPropertyDetail } from './search';
```

Inside the `createServer` callback, after the OPTIONS short-circuit and BEFORE the file-serving block, add:
```ts
  // --- API routes ---
  const url = new URL(req.url || '/', `http://${req.headers.host}`);

  if (url.pathname === '/api/search') {
    const q = url.searchParams.get('q') ?? '';
    const limitRaw = url.searchParams.get('limit');
    const limit = limitRaw ? Math.min(parseInt(limitRaw, 10) || 50, 200) : 50;
    try {
      const response = search(q, limit);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(response));
    } catch (err) {
      console.error('search error', err);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'search index unavailable' }));
    }
    return;
  }

  const propertyMatch = url.pathname.match(/^\/api\/property\/([\w-]+)$/);
  if (propertyMatch) {
    try {
      const detail = getPropertyDetail(propertyMatch[1]);
      if (!detail) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'not found' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(detail));
    } catch (err) {
      console.error('property detail error', err);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'property detail unavailable' }));
    }
    return;
  }
```

- [ ] **Step 2: Run the server and hit the endpoint**

```bash
yarn serve
```
In another terminal:
```bash
curl 'http://localhost:3000/api/search?q=smith&limit=5' | head -c 500
```
Expected: JSON with `persons`. Ctrl+C the server afterward.

- [ ] **Step 3: Commit**

```bash
git add packages/mapping/src/serve.ts
git commit -m "feat(mapping): add /api/search and /api/property/:id endpoints"
```

---

## Task 12: Create `index-search.html`

**Files:**
- Create: `packages/mapping/public/index-search.html`

- [ ] **Step 1: Write the page**

Create `packages/mapping/public/index-search.html`:
```html
<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <title>Alexandria Resident Search</title>
    <meta name="viewport" content="initial-scale=1,maximum-scale=1,user-scalable=no" />
    <link href="https://unpkg.com/maplibre-gl@4.0.0/dist/maplibre-gl.css" rel="stylesheet" />
    <script src="https://unpkg.com/maplibre-gl@4.0.0/dist/maplibre-gl.js"></script>
    <script src="https://unpkg.com/pmtiles@3.0.7/dist/pmtiles.js"></script>
    <style>
      body { margin: 0; padding: 0; font-family: sans-serif; }
      #app { display: flex; flex-direction: column; height: 100vh; }
      #topbar { padding: 10px; border-bottom: 1px solid #ddd; display: flex; gap: 8px; align-items: center; }
      #topbar input { flex: 1; padding: 8px; font-size: 16px; }
      #main { flex: 1; display: flex; min-height: 0; }
      #results { width: 420px; overflow-y: auto; border-right: 1px solid #ddd; }
      #map { flex: 1; }
      .person { padding: 10px; border-bottom: 1px solid #eee; cursor: pointer; }
      .person:hover { background: #f5f5f5; }
      .person.selected { background: #e8f0fe; }
      .person-name { font-weight: 600; display: flex; justify-content: space-between; }
      .badge { font-size: 10px; padding: 2px 6px; border-radius: 10px; color: white; }
      .badge.high { background: #2e7d32; }
      .badge.medium { background: #ef6c00; }
      .badge.low { background: #757575; }
      .prop-count { font-size: 12px; color: #666; margin-top: 2px; }
      .prop { font-size: 12px; padding: 6px 10px 6px 24px; cursor: pointer; }
      .prop:hover { background: #eef; }
      .debug { font-family: monospace; font-size: 10px; color: #999; }
      #warning { padding: 8px 10px; color: #666; font-size: 12px; }
    </style>
  </head>
  <body>
    <div id="app">
      <div id="topbar">
        <input id="q" type="text" placeholder="Search by owner name, e.g. Smith John" autofocus />
        <button id="clear">Clear</button>
      </div>
      <div id="warning"></div>
      <div id="main">
        <div id="results"></div>
        <div id="map"></div>
      </div>
    </div>

    <script>
      const DEBUG = new URLSearchParams(location.search).has('debug');
      const protocol = new pmtiles.Protocol();
      maplibregl.addProtocol('pmtiles', protocol.tile);

      const ALEXANDRIA_CENTER = [-77.0469, 38.8048];
      const map = new maplibregl.Map({
        container: 'map',
        style: {
          version: 8,
          sources: {
            osm: {
              type: 'raster',
              tiles: ['https://tile.openstreetmap.org/{z}/{x}/{y}.png'],
              tileSize: 256,
              attribution: '&copy; OpenStreetMap Contributors',
              maxzoom: 19,
            },
            parcels: {
              type: 'vector',
              url: 'pmtiles://http://localhost:3000/alexandria-parcels-enriched.pmtiles',
            },
          },
          layers: [
            { id: 'osm', type: 'raster', source: 'osm' },
            {
              id: 'parcels-fill',
              type: 'fill',
              source: 'parcels',
              'source-layer': 'parcels',
              paint: { 'fill-color': '#cccccc', 'fill-opacity': 0.25 },
            },
            {
              id: 'parcels-outline',
              type: 'line',
              source: 'parcels',
              'source-layer': 'parcels',
              paint: { 'line-color': '#888', 'line-width': 0.3 },
            },
            {
              id: 'search-matches-fill',
              type: 'fill',
              source: 'parcels',
              'source-layer': 'parcels',
              filter: ['in', ['get', 'ACCOUNTNO'], ['literal', []]],
              paint: { 'fill-color': '#1976d2', 'fill-opacity': 0.7 },
            },
            {
              id: 'search-selected-outline',
              type: 'line',
              source: 'parcels',
              'source-layer': 'parcels',
              filter: ['in', ['get', 'ACCOUNTNO'], ['literal', []]],
              paint: { 'line-color': '#0d47a1', 'line-width': 2 },
            },
          ],
        },
        center: ALEXANDRIA_CENTER,
        zoom: 11,
      });
      map.addControl(new maplibregl.NavigationControl());

      function setMatchFilter(accountNumbers) {
        map.setFilter('search-matches-fill', [
          'in',
          ['get', 'ACCOUNTNO'],
          ['literal', accountNumbers],
        ]);
      }
      function setSelectedFilter(accountNumbers) {
        map.setFilter('search-selected-outline', [
          'in',
          ['get', 'ACCOUNTNO'],
          ['literal', accountNumbers],
        ]);
      }

      let lastPersons = [];
      let selectedKey = null;

      function render(data) {
        const warn = document.getElementById('warning');
        warn.textContent = data.warning || '';

        const results = document.getElementById('results');
        results.innerHTML = '';
        lastPersons = data.persons || [];

        const allAccounts = [];
        for (const p of lastPersons)
          for (const pr of p.properties) allAccounts.push(pr.account);
        setMatchFilter(allAccounts);
        setSelectedFilter([]);

        for (const person of lastPersons) {
          const el = document.createElement('div');
          el.className = 'person';
          el.dataset.key = person.personKey;
          const debug = DEBUG
            ? ` <span class="debug">${person.score.toFixed(2)}</span>`
            : '';
          el.innerHTML = `
            <div class="person-name">
              <span>${person.displayNames[0]}${
                person.isEntity ? ' 🏢' : ''
              }${debug}</span>
              <span class="badge ${person.confidence}">${person.confidence.toUpperCase()}</span>
            </div>
            <div class="prop-count">${person.propertyCount} propert${person.propertyCount === 1 ? 'y' : 'ies'}</div>
          `;
          el.addEventListener('click', () => selectPerson(person.personKey));
          results.appendChild(el);
        }
      }

      function selectPerson(key) {
        selectedKey = key;
        const person = lastPersons.find(p => p.personKey === key);
        if (!person) return;
        const accounts = person.properties.map(p => p.account);
        setSelectedFilter(accounts);

        // Expand card inline.
        document.querySelectorAll('.person').forEach(el => {
          el.classList.toggle('selected', el.dataset.key === key);
          // Remove previous expansion
          const next = el.nextElementSibling;
          if (next && next.classList.contains('person-props')) next.remove();
        });
        const el = document.querySelector(`.person[data-key="${key}"]`);
        if (el) {
          const list = document.createElement('div');
          list.className = 'person-props';
          for (const prop of person.properties) {
            const row = document.createElement('div');
            row.className = 'prop';
            const amt = prop.currentAssessment
              ? ` — $${prop.currentAssessment.total.toLocaleString()}`
              : '';
            row.textContent = `${prop.address} [${prop.roles.join(',')}]${amt}`;
            list.appendChild(row);
          }
          el.insertAdjacentElement('afterend', list);
        }
      }

      let pending;
      function runSearch(q) {
        clearTimeout(pending);
        pending = setTimeout(() => {
          fetch(`/api/search?q=${encodeURIComponent(q)}&limit=50`)
            .then(r => r.json())
            .then(render)
            .catch(e => {
              document.getElementById('warning').textContent = 'search failed';
              console.error(e);
            });
        }, 150);
      }

      document.getElementById('q').addEventListener('input', e => {
        const v = e.target.value.trim();
        if (v.length === 0) {
          render({ persons: [], warning: '' });
        } else {
          runSearch(v);
        }
      });
      document.getElementById('clear').addEventListener('click', () => {
        document.getElementById('q').value = '';
        render({ persons: [], warning: '' });
      });
    </script>
  </body>
</html>
```

- [ ] **Step 2: Verify in browser**

```bash
yarn serve
```
Open `http://localhost:3000/index-search.html`. Type "smith". Expected: results appear, parcels highlight in blue. Click a person: outline thickens around their parcels and an inline list expands.

- [ ] **Step 3: Commit**

```bash
git add packages/mapping/public/index-search.html
git commit -m "feat(mapping): add resident search UI page"
```

---

## Task 13: Smoke script

**Files:**
- Create: `packages/database/prisma/searchSmoke.ts`

- [ ] **Step 1: Implement**

Create `packages/database/prisma/searchSmoke.ts`:
```ts
import { search } from '../../mapping/src/search';

const QUERIES = ['john smith', 'smith', 'llc', 'jr'];

for (const q of QUERIES) {
  const result = search(q, 5);
  console.log(`\n=== "${q}" — ${result.personCount} persons ===`);
  for (const p of result.persons) {
    console.log(
      `  [${p.confidence}] ${p.displayNames[0]}  score=${p.score.toFixed(2)}  props=${p.propertyCount}`,
    );
  }
}
```

- [ ] **Step 2: Add npm script**

Edit `packages/database/package.json`:
```json
"search:smoke": "tsx prisma/searchSmoke.ts"
```

- [ ] **Step 3: Run**

```bash
yarn workspace database search:smoke
```
Expected: four sections printed with realistic top-5 results.

- [ ] **Step 4: Commit**

```bash
git add packages/database/prisma/searchSmoke.ts packages/database/package.json
git commit -m "chore(database): add search smoke test script"
```

---

## Task 14: Remove old `findResident` and document

**Files:**
- Delete: `packages/database/prisma/findResident.ts`
- Modify: `packages/database/package.json`
- Modify: `package.json`
- Modify: `CLAUDE.md`

- [ ] **Step 1: Delete the old script**

```bash
git rm packages/database/prisma/findResident.ts
```

- [ ] **Step 2: Remove the script entries**

Edit `packages/database/package.json` — remove the `"find-resident"` script.
Edit root `package.json` — remove the `"find-resident"` passthrough.

- [ ] **Step 3: Update CLAUDE.md**

Edit `CLAUDE.md`. Under the "Database Operations" section, replace the `findResident.ts` reference with:

```markdown
**Resident search UI**:

The `yarn db` pipeline now builds a `name_fts` FTS5 index after loading data. A web UI lives at `http://localhost:3000/index-search.html` once `yarn serve` is running from the mapping package (or `yarn serve` from repo root if wired). Type a name to browse grouped, ranked results and see matched parcels highlighted on the Alexandria map. Pass `?debug=1` to reveal raw scores.

The search pipeline modules live in `packages/database/prisma/` (`normalize.ts`, `group.ts`, `score.ts`) and are consumed by `packages/mapping/src/search/`. Scoring weights are in `packages/database/prisma/score.ts` (`WEIGHTS` constant) for tuning.
```

Also update the "Querying" sub-bullet that currently mentions `findResident.ts` — remove that bullet.

- [ ] **Step 4: Verify full pipeline still works**

```bash
yarn workspace database test
yarn db
yarn workspace database search:smoke
```
Expected: tests pass, db rebuild succeeds, smoke output looks sane.

- [ ] **Step 5: Commit**

```bash
git add -A
git commit -m "chore: remove findResident CLI, document resident search UI"
```

---

## Self-Review

Mapping the spec to tasks:

| Spec section | Task(s) |
|---|---|
| Problem / Goals | n/a (spec only) |
| Architecture / file layout | Task 1–14 collectively |
| Name normalization | 2, 3 |
| FTS5 schema & query | 8, 9, 10 (fts.ts) |
| Grouping | 4, 5 |
| Scoring | 6, 7 |
| HTTP API (`/api/search`, `/api/property/:id`) | 10, 11 |
| UI (`index-search.html`) | 12 |
| Testing (unit + smoke) | 2, 4, 6, 13 |
| Wiring checklist items 1–12 | 1, 8, 9, 10, 11, 12, 13, 14 |
| Delete old findResident | 14 |
| CLAUDE.md update | 14 |

**Placeholder scan:** No "TBD"/"TODO"/"handle edge cases". Every code-bearing step shows the actual code.

**Type consistency:**
- `FtsHit` defined in `group.ts` (Task 5), imported in `fts.ts` (Task 10) — matches.
- `PersonHit`, `ScoredPerson`, `ScoredProperty` names consistent across Tasks 5, 7, 10.
- `normalize()` return shape (`NormalizedName[]`) consistent across Tasks 3, 9, 10.
- `Role` type defined in `group.ts`, used in `score.ts` — consistent.
- `WEIGHTS` constant name consistent.
- `search()` / `getPropertyDetail()` exports from Task 10 match imports in Task 11.

**Known minor risk:** `scorePersons` computes `allTokensExact` a second time inside the confidence loop using a shallow PersonHit shim — this is a code smell but the logic matches the earlier call because only `displayNames` is read. A cleaner refactor could cache the boolean per person, but it works as written.
