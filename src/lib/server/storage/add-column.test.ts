// The app and the worker open the same database at the same moment after a release, so a
// column one of them is adding may already be there when the other's ALTER runs.
import type { Database } from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { newStore } from './testutil';

type Internals = { db: Database; addColumnIfMissing(table: string, column: string, decl: string): void };

describe('adding a column at start-up', () => {
  it('accepts a column another process added between the check and the ALTER', () => {
    const st = newStore() as unknown as Internals;
    const prepare = st.db.prepare.bind(st.db);
    let raced = false;
    st.db.prepare = ((sql: string) => {
      const stmt = prepare(sql);
      if (raced || !sql.includes('pragma_table_info')) return stmt;
      raced = true;
      return {
        all: (table: string) => {
          const rows = stmt.all(table);
          st.db.exec('ALTER TABLE users ADD COLUMN raced TEXT');
          return rows;
        },
      };
    }) as typeof st.db.prepare;
    expect(() => st.addColumnIfMissing('users', 'raced', 'raced TEXT')).not.toThrow();
    expect(raced).toBe(true);
    expect(() => st.addColumnIfMissing('users', 'raced', 'raced TEXT')).not.toThrow();
  });

  it('still fails when the column cannot be added', () => {
    const st = newStore() as unknown as Internals;
    expect(() => st.addColumnIfMissing('users', 'broken', 'broken TEXT PRIMARY KEY')).toThrow(/PRIMARY KEY/);
  });
});
