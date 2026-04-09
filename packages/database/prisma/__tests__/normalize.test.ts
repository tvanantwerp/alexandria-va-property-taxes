import { describe, it, expect } from 'vitest';
import { normalize } from '../normalize';

describe('normalize', () => {
  it('handles simple LAST, FIRST MIDDLE', () => {
    const result = normalize('SMITH, JOHN A');
    expect(result).toHaveLength(1);
    expect(result[0].tokens.sort()).toEqual(['JOHN', 'SMITH']);
    expect(result[0].personKey).toBe('JOHN|SMITH');
    expect(result[0].isEntity).toBe(false);
  });

  it('handles LAST FIRST with no punctuation', () => {
    const result = normalize('SMITH JOHN');
    expect(result[0].personKey).toBe('JOHN|SMITH');
  });

  it('collapses middle-initial variants to same personKey', () => {
    expect(normalize('SMITH, JOHN A')[0].personKey).toBe(
      normalize('SMITH, JOHN B')[0].personKey,
    );
  });

  it('strips TRUSTEE/JR/SR/II/III/IV noise tokens', () => {
    expect(normalize('SMITH JOHN A TRUSTEE')[0].personKey).toBe('JOHN|SMITH');
    expect(normalize('SMITH JOHN JR')[0].personKey).toBe('JOHN|SMITH');
    expect(normalize('SMITH JOHN III')[0].personKey).toBe('JOHN|SMITH');
  });

  it('splits "A & B" into two persons', () => {
    const result = normalize('SMITH JOHN & SMITH JANE');
    expect(result).toHaveLength(2);
    const keys = result.map(r => r.personKey).sort();
    expect(keys).toEqual(['JANE|SMITH', 'JOHN|SMITH']);
  });

  it('inherits surname when right half lacks one', () => {
    const result = normalize('SMITH JOHN & JANE');
    expect(result).toHaveLength(2);
    const keys = result.map(r => r.personKey).sort();
    expect(keys).toEqual(['JANE|SMITH', 'JOHN|SMITH']);
  });

  it('splits on slash and " AND "', () => {
    expect(normalize('SMITH JOHN / JONES JANE')).toHaveLength(2);
    expect(normalize('SMITH JOHN AND JONES JANE')).toHaveLength(2);
  });

  it('flags entities (TRUST, LLC, INC)', () => {
    const trust = normalize('SMITH FAMILY TRUST');
    expect(trust).toHaveLength(1);
    expect(trust[0].isEntity).toBe(true);
    expect(trust[0].tokens.sort()).toEqual(['FAMILY', 'SMITH']);

    expect(normalize('ACME HOLDINGS LLC')[0].isEntity).toBe(true);
    expect(normalize('FOO INC')[0].isEntity).toBe(true);
  });

  it('returns empty array for all-noise queries', () => {
    expect(normalize('JR')).toEqual([]);
    expect(normalize('TRUSTEE')).toEqual([]);
    expect(normalize('')).toEqual([]);
  });

  it('is case-insensitive (uppercases input)', () => {
    expect(normalize('john smith')[0].personKey).toBe('JOHN|SMITH');
  });

  it('strips diacritics via simple lowercase? NO — FTS handles diacritics, just preserve ASCII uppercase here', () => {
    // Sanity: non-ASCII passes through; FTS5's tokenizer removes diacritics.
    const result = normalize('José García');
    expect(result).toHaveLength(1);
  });
});
