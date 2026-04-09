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
  const dbPath = resolve(__dirname, './prisma/dev.db');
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
