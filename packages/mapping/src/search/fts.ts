import Database from 'better-sqlite3';
import { resolve } from 'path';
import type { FtsHit } from '../../../database/prisma/group';
import { normalize } from '../../../database/prisma/normalize';

const DB_PATH = resolve(__dirname, '../../../database/prisma/prisma/dev.db');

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
