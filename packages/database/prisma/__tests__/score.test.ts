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
