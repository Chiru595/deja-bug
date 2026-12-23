import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { Ledger, LedgerLockedError, readLedger } from '../src/ledger/ledger.js';

let directory: string;
let path: string;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'deja ledger '));
  path = join(directory, 'night.lock');
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));

it('keeps timestamped records in append order and allows readers while the writer is live', () => {
  const writer = Ledger.open(path);
  try {
    writer.append('finding.status', { id: 'one', status: 'suspected', reason: 'past fix' }, 12);
    writer.append('finding.status', { id: 'one', status: 'dropped', reason: 'over budget' }, 13);
    expect(readLedger(path)).toEqual(writer.read());
    expect(writer.read()).toEqual([
      { sequence: 1, at: 12, kind: 'finding.status', data: { id: 'one', status: 'suspected', reason: 'past fix' } },
      { sequence: 2, at: 13, kind: 'finding.status', data: { id: 'one', status: 'dropped', reason: 'over budget' } },
    ]);
    expect(() => Ledger.open(path)).toThrow(LedgerLockedError);
  } finally {
    writer.close();
  }
  const resumed = Ledger.open(path);
  try {
    resumed.append('night.ended', null, 14);
    expect(resumed.read().at(-1)).toMatchObject({ sequence: 3, kind: 'night.ended' });
  } finally {
    resumed.close();
  }
});

it('reclaims a stale lock when the stored PID now belongs to a process with a different start time', () => {
  const previous = Ledger.open(path);
  previous.append('finding.status', { status: 'suspected' }, 10);
  previous.close();

  const db = new DatabaseSync(path);
  try {
    // Our PID is definitely live: only the previous owner's start identity is different.
    db.prepare('INSERT INTO writer (slot, pid, start_time) VALUES (1, ?, ?)').run(process.pid, 'stale-start');
  } finally {
    db.close();
  }

  const resumed = Ledger.open(path);
  try {
    expect(resumed.read()).toHaveLength(1);
    expect(() => Ledger.open(path)).toThrow(LedgerLockedError);
  } finally {
    resumed.close();
  }
});

it('migrates an existing ledger writer table without a start-time column', () => {
  const db = new DatabaseSync(path);
  try {
    db.exec('CREATE TABLE writer (slot INTEGER PRIMARY KEY, pid INTEGER NOT NULL) STRICT;');
  } finally {
    db.close();
  }
  const writer = Ledger.open(path);
  try {
    expect(() => Ledger.open(path)).toThrow(LedgerLockedError);
  } finally {
    writer.close();
  }
});

it('rejects mutations in SQLite as well as invalid append inputs', () => {
  expect(() => Ledger.open(':memory:')).toThrow('filesystem path');
  const writer = Ledger.open(path);
  const other = new DatabaseSync(path);
  try {
    expect(() => writer.append('', null)).toThrow('Invalid ledger entry');
    expect(() => writer.append('night.ended', null, -1)).toThrow('Invalid ledger entry');
    writer.append('night.ended', null);
    expect(() => other.exec('UPDATE entries SET kind = \'other\'')).toThrow('append-only');
    expect(() => other.exec('DELETE FROM entries')).toThrow('append-only');
    expect(writer.read()).toHaveLength(1);
  } finally {
    other.close();
    writer.close();
  }
});
