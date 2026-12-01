import { createRequire } from 'node:module';
// Vitest 2's older Vite builtin list predates Node 22's SQLite module.
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');

/** Test-only D1 SQL subset. Real SQL and transaction rollback, no network/files. */
export class MemoryD1 {
  db = new DatabaseSync(':memory:');
  failLicenseWriteOnce = false;
  prepare(sql: string) {
    const owner = this; let values: any[] = [];
    return {
      bind(...args: any[]) { values = args; return this; },
      execute() {
        if (owner.failLicenseWriteOnce && /INSERT INTO licenses\b/i.test(sql)) {
          owner.failLicenseWriteOnce = false; throw new Error('injected DB write failure');
        }
        const r = owner.db.prepare(sql).run(...values);
        return { success: true, results: [], meta: { changes: Number(r.changes) } };
      },
      async run() { return this.execute(); },
      async first(column?: string) { const row = owner.db.prepare(sql).get(...values) as any; return row ? column ? row[column] : row : null; },
      async all() { return { success: true, results: owner.db.prepare(sql).all(...values) }; },
    };
  }
  async batch(statements: ReturnType<MemoryD1['prepare']>[]) {
    this.db.exec('BEGIN');
    try { const results = statements.map(s => s.execute()); this.db.exec('COMMIT'); return results; }
    catch (err) { this.db.exec('ROLLBACK'); throw err; }
  }
}
