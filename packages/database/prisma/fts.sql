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
