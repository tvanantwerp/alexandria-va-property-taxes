import Database from 'better-sqlite3';
import { resolve } from 'path';
import { groupHits } from '../../../database/prisma/group';
import { scorePersons, type ScoredPerson } from '../../../database/prisma/score';
import { ftsSearch } from './fts';

const DB_PATH = resolve(__dirname, '../../../database/prisma/prisma/dev.db');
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
