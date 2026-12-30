import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { store } from '../server/db.js';

export function setup(t) {
  const sqlite = new DatabaseSync(':memory:');
  t.after(() => sqlite.close());
  for (const m of ['0001_core', '0002_access', '0003_operations'])
    sqlite.exec(readFileSync(new URL('../migrations/' + m + '.sql', import.meta.url), 'utf8'));
  const env = {
    DB: {
      prepare(sql) {
        return {
          bind(...args) {
            const stmt = sqlite.prepare(sql);
            return {
              first: () => stmt.get(...args),
              run: () => stmt.run(...args),
              all: () => ({ results: stmt.all(...args) }),
            };
          },
        };
      },
      batch(rows) {
        sqlite.exec('BEGIN');
        try {
          const results = rows.map((r) => r.all());
          sqlite.exec('COMMIT');
          return results;
        } catch (e) {
          sqlite.exec('ROLLBACK');
          throw e;
        }
      },
    },
  };
  const db = store(env);
  return { sqlite, env, db };
}
