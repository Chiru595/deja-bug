import { DatabaseSync } from 'node:sqlite';
import { processStart } from './process-start.js';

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
  private constructor(private readonly db: DatabaseSync, private readonly start: string) {}

  static open(path: string): Ledger {
    if (path === '' || path === ':memory:' || path.startsWith('file:')) {
      throw new Error('The ledger requires a filesystem path.');
    }
    const start = processStart(process.pid);
    if (start === undefined) throw new Error('Could not identify this process.');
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
          pid INTEGER NOT NULL CHECK (pid > 0),
          start_time TEXT
        ) STRICT;
      `);
      if (!db.prepare('PRAGMA table_info(writer)').all().some((column) => column.name === 'start_time')) {
        db.exec('ALTER TABLE writer ADD COLUMN start_time TEXT;');
      }
      const owner = db.prepare('SELECT pid, start_time FROM writer WHERE slot = 1').get();
      if (owner !== undefined) {
        const { pid, start_time: savedStart } = owner;
        if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid < 1 || pid > 0xffff_ffff ||
            (savedStart !== null && typeof savedStart !== 'string')) throw new Error('Invalid ledger owner.');
        const currentStart = processStart(pid);
        // A legacy lock has no start time, so it can only be reclaimed if that PID is absent.
        if (currentStart !== undefined && (savedStart === null || savedStart === currentStart)) {
          throw new LedgerLockedError(pid);
        }
      }
      db.prepare('INSERT OR REPLACE INTO writer (slot, pid, start_time) VALUES (1, ?, ?)').run(process.pid, start);
      db.exec('COMMIT');
      return new Ledger(db, start);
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

  /** Group synchronous appends that must either all survive or all roll back. */
  transaction(write: () => void): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      write();
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  close(): void {
    try {
      this.db.prepare('DELETE FROM writer WHERE slot = 1 AND pid = ? AND start_time = ?').run(process.pid, this.start);
    } finally {
      this.db.close();
    }
  }
}
