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
