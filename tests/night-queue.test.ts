import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { calculationId, readCalculations } from '../src/detectors/calculation.js';
import { buildNightEvidence, screenNight } from '../src/detectors/night-evidence.js';
import { readApprovedScope } from '../src/detectors/reviewed-functions.js';
import { Ledger } from '../src/ledger/ledger.js';
import { buildNightQueue, firstRound, readNightFixes, runNightQueue, secondRound } from '../src/workflow/night-queue.js';
import type { ItemOutcome } from '../src/workflow/night-queue.js';

const scope = await readCalculations('calculation-functions.json', await readApprovedScope('reviewed-functions.json'));
const queue = buildNightQueue(scope);

it('queues each question in manifest order, with unique stable IDs', () => {
  expect(queue).toHaveLength(261);
  expect(new Set(queue.map(({ id }) => id)).size).toBe(261);
  expect(queue.filter(({ round }) => round === 1)).toHaveLength(87);
  expect([...new Set(queue.map(({ question }) => question))]).toEqual([...firstRound, ...secondRound]);
  expect(buildNightQueue(scope)).toEqual(queue);
  const trial = buildNightQueue(scope, true);
  expect([...new Set(trial.map(({ question }) => question))]).toEqual(['odd-one-out', 'promise', 'repeat', ...secondRound]);
  expect(new Set(trial.map(({ id }) => id))).toEqual(new Set(queue.map(({ id }) => id)));
  const fresh = buildNightQueue(scope, 'alternating');
  expect(fresh.slice(0, 4).map(({ question }) => question)).toEqual(['odd-one-out', 'promise', 'odd-one-out', 'promise']);
  expect(fresh[0]?.calculation).toBe(fresh[1]?.calculation);
  expect(new Set(fresh.map(({ id }) => id))).toEqual(new Set(queue.map(({ id }) => id)));
});

it('reads older sources only after exact owner approval and de-duplicates commits', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'night fixes '));
  const earlier = { commit: '012345678', date: '2026-10-01', title: 'First quantity rule' };
  const older = { ...earlier, commit: '012345679', title: 'Second quantity rule' };
  try {
    writeFileSync(join(directory, 'fixes.allowlist.json'), JSON.stringify({ fixes: [earlier] }));
    expect(await readNightFixes(directory)).toEqual([earlier]);
    const path = join(directory, 'fixes.older.json');
    writeFileSync(path, JSON.stringify({ ownerApproved: false, fixes: [older] }));
    expect(await readNightFixes(directory)).toEqual([earlier]);
    writeFileSync(path, JSON.stringify({ ownerApproved: true, fixes: [earlier, older] }));
    expect(await readNightFixes(directory)).toEqual([earlier, older]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it('resumes one unfinished item, records exceptions, and leaves unstarted items pending at the deadline', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'night queue '));
  const ledger = Ledger.open(join(directory, 'night.lock'));
  const [first, second, third] = queue;
  if (!first || !second || !third) throw new Error('Queue fixture is incomplete.');
  const selected = [first, second, third];
  try {
    ledger.append('night.queue', { ids: selected.map(({ id }) => id) });
    ledger.append('night.item-result', { id: first.id, status: 'no-suspect' });
    ledger.append('night.item-started', { id: second.id, micros: 0 }, 10);
    const execute = vi.fn<(typeof runNightQueue extends (options: infer Options) => unknown ? Options : never)['execute']>()
      .mockRejectedValueOnce(new Error('Provider unavailable'));
    const stop = vi.fn<() => string | undefined>().mockReturnValueOnce(undefined).mockReturnValueOnce('deadline');
    expect(await runNightQueue({ ledger, queue: selected, execute, stop, spend: () => 10, progress: vi.fn(), now: () => 20 })).toBe('deadline');
    expect(execute.mock.calls).toEqual([[second, true]]);
    expect(ledger.read().at(-1)).toMatchObject({ kind: 'night.item-result', data: { id: second.id, status: 'failed', reason: 'Provider unavailable', micros: 10 } });
    const complete = vi.fn(async (): Promise<ItemOutcome> => ({ status: 'no-suspect', reason: 'Checked.' }));
    expect(await runNightQueue({ ledger, queue: selected, execute: complete, stop: () => undefined, spend: () => 10, progress: vi.fn() })).toBe('queue exhausted');
    expect(complete.mock.calls).toEqual([[third, false]]);
    await expect(runNightQueue({ ledger, queue: [third], execute, stop, spend: () => 0, progress: vi.fn() })).rejects.toThrow('durable night queue');
  } finally {
    ledger.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

it('requires exact Promise words or three read peers and checks the Round 2 input kind', () => {
  const item = queue.find(({ question, calculation }) => question === 'promise' && calculation.function === 'clean_string');
  if (!item) throw new Error('Missing Promise fixture.');
  const key = calculationId(item.calculation);
  const peers = [...scope.functions].filter(([id, entry]) => id !== key && entry.module === item.calculation.module).slice(0, 3).map(([id]) => id);
  const text = 'def clean_string(value):\n    """Always trim surrounding spaces."""\n    return value';
  const current = Object.fromEntries([key, ...peers].map((id) => [id, text]));
  const quote = 'Always trim surrounding spaces.';
  const candidate = { function: 'clean_string', classification: 'functional', proof: [' food '], control: ['food'], predictedWrong: ' food ',
    expected: 'food', reason: 'I verified the direct return after checking the trimming requirement.', source: 'declared-contract', quote };
  const reads = new Set([key, ...peers]);
  const sources = new Set(['declared-contract']);
  const promise = buildNightEvidence(item, scope, current, []);
  expect(screenNight(candidate, promise, scope, reads, sources)).toMatchObject({ classification: 'functional', suspect: { grounding: { basis: 'pr-claim' } } });
  expect(screenNight({ ...candidate, quote: 'Not in the contract.' }, promise, scope, reads, sources)).toMatchObject({ reasonCode: 'quote-not-found', correction: 'quote-not-found' });
  expect(screenNight({ ...candidate, quote: undefined }, promise, scope, reads, sources)).toMatchObject({ reasonCode: 'quote-missing' });
  expect(screenNight({ ...candidate, quote: 'Short.' }, promise, scope, reads, sources)).toMatchObject({ reasonCode: 'quote-size' });
  expect(screenNight({ ...candidate, quote: 'Allows access to another household' }, promise, scope, reads, sources)).toEqual({ classification: 'security', reasonCode: 'security' });
  expect(screenNight({ ...candidate, source: 'unknown' }, promise, scope, reads, sources)).toMatchObject({ reasonCode: 'source-invalid' });
  expect(screenNight(candidate, promise, scope, reads, new Set())).toEqual({ classification: 'unclear', reasonCode: 'source-unread' });
  const odd = buildNightEvidence({ ...item, question: 'odd-one-out' }, scope, current, []);
  expect(screenNight({ ...candidate, peers }, odd, scope, reads, sources)).toMatchObject({ classification: 'functional', suspect: { grounding: { basis: 'majority-rule' } } });
  expect(screenNight({ ...candidate, peers: peers.slice(1) }, odd, scope, reads, sources)).toMatchObject({ reasonCode: 'peers-invalid', correction: 'peers-invalid' });
  expect(screenNight({ ...candidate, peers }, odd, scope, new Set([key]), sources)).toEqual({ classification: 'unclear', reasonCode: 'peers-unread' });
  const second = buildNightEvidence({ ...item, question: 'non-english', round: 2 }, scope, current, []);
  expect(screenNight(candidate, second, scope, reads, sources)).toMatchObject({ reasonCode: 'input-kind' });
  expect(screenNight({ ...candidate, proof: [' café '], expected: 'café' }, second, scope, reads, sources)).toMatchObject({ classification: 'functional' });
});
