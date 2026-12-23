import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { Budget } from '../src/budget/budget.js';
import { LedgerLockedError, readLedger } from '../src/ledger/ledger.js';

const fixture = fileURLToPath(new URL('./fixtures/budget-crash.mjs', import.meta.url));

it('holds one writer lock across processes and preserves settled and reserved costs after SIGKILL', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'deja killed budget '));
  const path = join(directory, 'night.lock');
  const child = fork(fixture, [path], { execArgv: [] });
  const exit = once(child, 'exit');
  try {
    const ready = await Promise.race([
      once(child, 'message').then(([message]) => message as unknown),
      exit.then(() => { throw new Error('Budget fixture exited before reserving.'); }),
      once(AbortSignal.timeout(4_000), 'abort').then(() => { throw new Error('Budget fixture did not become ready.'); }),
    ]);
    expect(ready).toBe('reserved');
    expect(() => Budget.open(path)).toThrow(LedgerLockedError);
    expect(readLedger(path).at(-1)).toMatchObject({ kind: 'budget.reserved', data: { micros: 2_000_000 } });
    expect(child.kill('SIGKILL')).toBe(true);
    await exit;

    const resumed = Budget.open(path);
    try {
      expect(resumed.summary()).toEqual({ spentMicros: 3_000_000, reservedMicros: 0, pauses: 0 });
      expect(resumed.reserve({ agent: 'fixer', bugId: 'crash-test' })).toMatchObject({ allowed: false, reason: 'over budget', next: 'drop' });
      expect(readLedger(path).filter(({ kind }) => kind === 'budget.settled').map(({ data }) => data)).toEqual([
        expect.objectContaining({ micros: 1_000_000, known: true }),
        expect.objectContaining({ micros: 2_000_000, known: false, reason: 'interrupted' }),
      ]);
    } finally {
      resumed.close();
    }
    const reopened = Budget.open(path);
    try {
      expect(reopened.summary().spentMicros).toBe(3_000_000);
    } finally {
      reopened.close();
    }
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exit;
    rmSync(directory, { recursive: true, force: true });
  }
});
