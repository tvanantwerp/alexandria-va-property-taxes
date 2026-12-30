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
