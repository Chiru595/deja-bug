import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { readLedger } from '../src/ledger/ledger.js';

const fixture = fileURLToPath(new URL('./fixtures/workflow-crash.mjs', import.meta.url));

type Child = ReturnType<typeof fork>;
function readEvent(child: Child, exit: Promise<unknown[]>): Promise<unknown> {
  return Promise.race([
    once(child, 'message').then(([message]) => message as unknown),
    exit.then(() => { throw new Error('Workflow child exited before sending its event.'); }),
    // Each child cold-starts Omega, which can take more than 12 seconds on Windows.
    once(AbortSignal.timeout(30_000), 'abort').then(() => { throw new Error('Workflow child timed out.'); }),
  ]);
}

function start(directory: string, mode: string) {
  const child = fork(fixture, [directory, mode], { execArgv: [], env: { ...process.env, OMEGA_TELEMETRY: '0', OMEGA_FI_TRACING: 'off' } });
  return { child, exit: once(child, 'exit') };
}

async function stop({ child, exit }: ReturnType<typeof start>): Promise<void> {
  if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  await exit;
}

it('kills an Omega process during fix, resumes only unfinished work, and keeps its spending', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'deja omega crash '));
  const path = join(directory, 'night.lock');
  const first = start(directory, 'start');
  try {
    const event = await readEvent(first.child, first.exit);
    expect(event).toMatchObject({ event: 'fix-started', reservation: expect.any(String) });
    expect(readLedger(path).at(-1)).toMatchObject({ kind: 'budget.reserved', data: { agent: 'fixer', micros: 2_000_000 } });
    expect(first.child.kill('SIGKILL')).toBe(true);
    await first.exit;

    const second = start(directory, 'resume');
    try {
      expect(await readEvent(second.child, second.exit)).toMatchObject({ event: 'result', result: {
        status: 'succeeded', output: { status: 'merged' }, budget: { spentMicros: 3_000_000, reservedMicros: 0 },
      } });
      expect(await second.exit).toEqual([0, null]);
    } finally {
      await stop(second);
    }
    expect(readFileSync(join(directory, 'invocations.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line) as unknown)).toEqual([
      'scout', 'refute', 'prove', 'prove-result', 'skeptic', 'fix', 'fix', 'verify', 'gate', 'merge', 'report',
    ]);
    const entries = readLedger(path);
    expect(entries.filter(({ kind }) => kind === 'budget.settled').map(({ data }) => data)).toEqual([
      expect.objectContaining({ micros: 100_000, known: true }),
      expect.objectContaining({ micros: 400_000, known: true }),
      expect.objectContaining({ micros: 100_000, known: true }),
      expect.objectContaining({ micros: 2_000_000, known: false, reason: 'interrupted' }),
      expect.objectContaining({ micros: 400_000, known: true }),
    ]);
    expect(entries.filter(({ kind, data }) => kind === 'workflow.step' && typeof data === 'object' && data !== null && 'stage' in data && data.stage === 'fix')).toHaveLength(1);
  } finally {
    await stop(first);
    rmSync(directory, { recursive: true, force: true });
  }
}, 75_000);
