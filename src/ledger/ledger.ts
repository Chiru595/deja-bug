import { DatabaseSync } from 'node:sqlite';

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

export interface LedgerEntry {
  sequence: number;
  at: number;
  kind: string;
  data: Json;
}

export class LedgerLockedError extends Error {
  constructor(pid: number) {
    super(`Ledger is already owned by live process ${pid}.`);
    this.name = 'LedgerLockedError';
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // Permission errors and unfamiliar errors are not evidence that the owner died.
    if (error instanceof Error && 'code' in error && error.code === 'ESRCH') return false;
    throw error;
  }
}

function read(db: DatabaseSync): LedgerEntry[] {
  return db.prepare('SELECT sequence, at, kind, data FROM entries ORDER BY sequence').all().map((row) => {
    const { sequence, at, kind, data } = row;
    if (typeof sequence !== 'number' || typeof at !== 'number' || typeof kind !== 'string' || typeof data !== 'string') {
      throw new Error('Invalid ledger entry.');
    }
    return { sequence, at, kind, data: JSON.parse(data) as Json };
  });
}

/** Open the existing journal without taking its writer lock. */
export function readLedger(path: string): LedgerEntry[] {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return read(db);
  } finally {
    db.close();
  }
}

/** One shared on-disk file is both the ledger and the run lock. */
export class Ledger {
  private constructor(private readonly db: DatabaseSync) {}

  static open(path: string): Ledger {
    if (path === '' || path === ':memory:' || path.startsWith('file:')) {
      throw new Error('The ledger requires a filesystem path.');
    }
    const db = new DatabaseSync(path);
    try {
      db.exec('PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL; BEGIN IMMEDIATE;');
      db.exec(`
        CREATE TABLE IF NOT EXISTS entries (
          sequence INTEGER PRIMARY KEY,
          at INTEGER NOT NULL CHECK (at >= 0),
          kind TEXT NOT NULL CHECK (length(kind) > 0),
          data TEXT NOT NULL CHECK (json_valid(data))
        ) STRICT;
        CREATE TRIGGER IF NOT EXISTS entries_no_update BEFORE UPDATE ON entries
          BEGIN SELECT RAISE(ABORT, 'ledger entries are append-only'); END;
        CREATE TRIGGER IF NOT EXISTS entries_no_delete BEFORE DELETE ON entries
          BEGIN SELECT RAISE(ABORT, 'ledger entries are append-only'); END;
        CREATE TABLE IF NOT EXISTS writer (
          slot INTEGER PRIMARY KEY CHECK (slot = 1),
          pid INTEGER NOT NULL CHECK (pid > 0)
        ) STRICT;
      `);
      const owner = db.prepare('SELECT pid FROM writer WHERE slot = 1').get();
      if (owner !== undefined) {
        if (typeof owner.pid !== 'number' || !Number.isSafeInteger(owner.pid) || owner.pid < 1) {
          throw new Error('Invalid ledger owner.');
        }
        if (isAlive(owner.pid)) throw new LedgerLockedError(owner.pid);
      }
      db.prepare('INSERT OR REPLACE INTO writer (slot, pid) VALUES (1, ?)').run(process.pid);
      db.exec('COMMIT');
      return new Ledger(db);
    } catch (error) {
      // SQLite rolls back an uncommitted transaction when closing the connection.
      db.close();
      throw error;
    }
  }

  append(kind: string, data: Json, at = Date.now()): void {
    if (kind.trim() === '' || !Number.isSafeInteger(at) || at < 0) throw new Error('Invalid ledger entry.');
    this.db.prepare('INSERT INTO entries (at, kind, data) VALUES (?, ?, ?)').run(at, kind, JSON.stringify(data));
  }

  read(): LedgerEntry[] {
    return read(this.db);
  }

  close(): void {
    try {
      this.db.prepare('DELETE FROM writer WHERE slot = 1 AND pid = ?').run(process.pid);
    } finally {
      this.db.close();
    }
  }
}
