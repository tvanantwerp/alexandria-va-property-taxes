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
