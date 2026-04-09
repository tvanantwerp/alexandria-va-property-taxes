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
