import type { PersonHit, Role } from './group';

export const WEIGHTS = {
  bm25: 1.0,
  exactTokenMatch: 2.0,
  propertyCount: 0.5,
  currentOwner: 1.0,
  currentOwnerPropBonus: 1.0,
  granteePropBonus: 0.3,
  entityPenalty: 0.3,
  ambiguityPenalty: 0.2,
  confidenceGapThreshold: 1.0,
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
  if (roles.has('owner')) s += WEIGHTS.currentOwnerPropBonus;
  if (roles.has('grantee')) s += WEIGHTS.granteePropBonus;
  return s;
}

export function scorePersons(
  persons: PersonHit[],
  queryTokens: string[],
): ScoredPerson[] {
  const ambiguity = Math.log(Math.max(persons.length, 1));

  const scored: Array<ScoredPerson & { _exact: boolean }> = persons.map(p => {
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
      confidence: 'low' as Confidence, // filled in below
      propertyCount,
      scoredProperties,
      rowCount: p.rowCount,
      _exact: exact,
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
    if (!person._exact) {
      person.confidence = 'low';
    } else if (person === scored[0] && (scored.length === 1 || gap >= WEIGHTS.confidenceGapThreshold)) {
      person.confidence = 'high';
    } else {
      person.confidence = 'medium';
    }
  }

  return scored.map(({ _exact: _, ...rest }) => rest);
}
