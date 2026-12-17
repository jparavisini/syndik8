import { readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';

const INITIAL_MIGRATION_URL = new URL('../../migrations/0001_initial.sql', import.meta.url);
const INITIAL_MIGRATION_SQL = readFileSync(INITIAL_MIGRATION_URL, 'utf8');

function normalizeBindParam(value: unknown): SQLInputValue {
  if (value === undefined) {
    throw new TypeError("D1_TYPE_ERROR: Type 'undefined' not supported for bound value");
  }
  if (value === null) {
    return null;
  }
  if (typeof value === 'boolean') {
    return value ? 1 : 0;
  }
  if (
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'bigint' ||
    ArrayBuffer.isView(value)
  ) {
    return value;
  }
  throw new TypeError(`D1_TYPE_ERROR: Unsupported bound value type: ${typeof value}`);
}

function toPlainObject<T>(row: Record<string, unknown>): T {
  return { ...row } as T;
}

function isQueryStatement(sql: string): boolean {
  return /^\s*(SELECT|WITH|PRAGMA)\b/i.test(sql) || /\bRETURNING\b/i.test(sql);
}

class SqliteD1PreparedStatement {
  private readonly sqlite: DatabaseSync;
  private readonly sql: string;
  private readonly params: SQLInputValue[];

  constructor(sqlite: DatabaseSync, sql: string, params: SQLInputValue[] = []) {
    this.sqlite = sqlite;
    this.sql = sql;
    this.params = params;
  }

  bind(...values: unknown[]): D1PreparedStatement {
    const bound = values.map(normalizeBindParam);
    return new SqliteD1PreparedStatement(
      this.sqlite,
      this.sql,
      bound,
    ) as unknown as D1PreparedStatement;
  }

  async first<T = unknown>(colName?: string): Promise<T | null> {
    const stmt = this.sqlite.prepare(this.sql);
    const row = stmt.get(...this.params) as Record<string, unknown> | undefined;
    if (!row) {
      return null;
    }
    if (colName !== undefined) {
      if (!(colName in row)) {
        return null;
      }
      return (row[colName] ?? null) as T | null;
    }
    return toPlainObject<T>(row);
  }

  async all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    const stmt = this.sqlite.prepare(this.sql);
    const rawRows = stmt.all(...this.params) as Array<Record<string, unknown>>;
    const results = rawRows.map((row) => toPlainObject<T>(row));
    return {
      results,
      success: true,
      meta: {
        duration: 0,
        size_after: 0,
        rows_read: results.length,
        rows_written: 0,
        last_row_id: 0,
        changed_db: false,
        changes: 0,
      },
    };
  }

  async run<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    const stmt = this.sqlite.prepare(this.sql);
    const info = stmt.run(...this.params);
    const changes = Number(info.changes ?? 0);
    const lastRowId = Number(info.lastInsertRowid ?? 0);
    return {
      results: [],
      success: true,
      meta: {
        duration: 0,
        size_after: 0,
        rows_read: 0,
        rows_written: changes,
        last_row_id: lastRowId,
        changed_db: changes > 0,
        changes,
      },
    };
  }

  async raw<T = unknown[]>(options?: { columnNames?: boolean }): Promise<T[]> {
    const stmt = this.sqlite.prepare(this.sql);
    const rawRows = stmt.all(...this.params) as Array<Record<string, unknown>>;
    const rows = rawRows.map((row) => Object.values(row) as T);
    if (options?.columnNames) {
      const firstRow = rawRows[0];
      if (firstRow !== undefined) {
        return [Object.keys(firstRow) as T, ...rows];
      }
    }
    return rows;
  }

  executeForBatch<T = unknown>(): D1Result<T> {
    const stmt = this.sqlite.prepare(this.sql);
    if (isQueryStatement(this.sql)) {
      const rawRows = stmt.all(...this.params) as Array<Record<string, unknown>>;
      const results = rawRows.map((row) => toPlainObject<T>(row));
      return {
        results,
        success: true,
        meta: {
          duration: 0,
          size_after: 0,
          rows_read: results.length,
          rows_written: 0,
          last_row_id: 0,
          changed_db: false,
          changes: 0,
        },
      };
    }
    const info = stmt.run(...this.params);
    const changes = Number(info.changes ?? 0);
    const lastRowId = Number(info.lastInsertRowid ?? 0);
    return {
      results: [],
      success: true,
      meta: {
        duration: 0,
        size_after: 0,
        rows_read: 0,
        rows_written: changes,
        last_row_id: lastRowId,
        changed_db: changes > 0,
        changes,
      },
    };
  }
}

export interface TestD1Database extends D1Database {
  readonly sqlite: DatabaseSync;
  close(): void;
}

/**
 * Creates an in-memory D1Database test double backed by Node's built-in
 * `node:sqlite` (`DatabaseSync(':memory:')`) initialized with `0001_initial.sql`.
 */
export function createTestD1(extraMigrations: string[] = []): TestD1Database {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys = ON;');
  sqlite.exec(INITIAL_MIGRATION_SQL);
  for (const sql of extraMigrations) {
    sqlite.exec(sql);
  }

  const db = {
    sqlite,
    close(): void {
      sqlite.close();
    },
    prepare(query: string): D1PreparedStatement {
      return new SqliteD1PreparedStatement(sqlite, query) as unknown as D1PreparedStatement;
    },
    async batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
      sqlite.exec('BEGIN');
      try {
        const results: D1Result<T>[] = [];
        for (const stmt of statements) {
          const internal = stmt as unknown as SqliteD1PreparedStatement;
          results.push(internal.executeForBatch<T>());
        }
        sqlite.exec('COMMIT');
        return results;
      } catch (err) {
        sqlite.exec('ROLLBACK');
        throw err;
      }
    },
    async exec(query: string): Promise<D1ExecResult> {
      const start = Date.now();
      sqlite.exec(query);
      return {
        count: 1,
        duration: Date.now() - start,
      };
    },
    async dump(): Promise<ArrayBuffer> {
      throw new Error('dump() is not implemented in TestD1Database');
    },
    withSession(): D1DatabaseSession {
      return db as unknown as D1DatabaseSession;
    },
  };

  return db as unknown as TestD1Database;
}
