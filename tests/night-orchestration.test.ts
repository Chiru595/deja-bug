import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { calculationId } from '../src/detectors/calculation.js';
import type { Calculation } from '../src/detectors/calculation.js';
import { Ledger, readLedger } from '../src/ledger/ledger.js';
import { buildNightQueue, firstRound } from '../src/workflow/night-queue.js';
import { nightLedger, showNightReport } from '../src/workflow/night-report.js';
import { runNight } from '../src/workflow/run-night.js';

const mocks = vi.hoisted(() => ({
  now: 0, target: vi.fn(), work: vi.fn(), history: vi.fn(async () => []), execute: vi.fn(), free: vi.fn(), provider: vi.fn(), agents: vi.fn(),
}));
vi.mock('node:timers/promises', () => ({ setTimeout: async (duration: number) => { mocks.now += duration; } }));
vi.mock('../src/workflow/night-target.js', () => ({ nightTarget: mocks.target }));
vi.mock('../src/workflow/night-item.js', () => ({ nightExecutor: mocks.work }));
vi.mock('../src/workflow/night-sources.js', () => ({ nightHistory: mocks.history }));
vi.mock('../src/workflow/night-free.js', () => ({ nightFree: () => mocks.free }));
vi.mock('../src/agents/repeat-agents.js', () => ({ openAIProvider: mocks.provider, repeatAgents: mocks.agents }));

const epoch = 1_000_000;
const commit = 'a'.repeat(40);
const fork = 'owner/mealie';
const item: Calculation = { module: 'mealie.example', path: 'mealie/example.py', function: 'normalize', exampleArgs: [1], instance: false, normalization: 'json' };
const key = calculationId(item);
const calculations = { digest: 'same', functions: new Map([[key, item]]), names: new Map([[item.function, item]]) };
const queue = buildNightQueue(calculations);
let cwd: string;

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'night-orchestrate-'));
  writeFileSync(join(cwd, 'fixes.allowlist.json'), JSON.stringify({ fixes: [{ commit: '012345678', title: 'Prescription for quantities', date: '2026-10-01' }] }));
  mocks.now = epoch;
  vi.resetAllMocks();
  vi.spyOn(Date, 'now').mockImplementation(() => mocks.now);
  mocks.target.mockResolvedValue({ cwd, repo: 'checkout', fork, commit, calculations, current: { [key]: 'reviewed' }, key: 'test-only' });
  mocks.work.mockReturnValue(mocks.execute);
  mocks.execute.mockResolvedValue({ status: 'no-suspect', reason: 'Refuted.' });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(cwd, { recursive: true, force: true });
});

it('logs one failed item and continues through all other questions, then runs free work until the six-hour deadline', async () => {
  const log = vi.fn();
  mocks.execute.mockRejectedValueOnce(new Error('Fixture failure.'));
  expect(await runNight(cwd, 'night', log)).toBe(0);
  expect(mocks.execute.mock.calls.slice(0, 3).map(([work]) => work.question)).toEqual(firstRound);
  expect(mocks.execute).toHaveBeenCalledTimes(9);
  expect(mocks.free).toHaveBeenCalledOnce();
  const rows = readLedger(nightLedger(cwd, 'night'));
  expect(rows.find(({ kind }) => kind === 'night.prepared')).toMatchObject({ data: { commit, fork, digest: 'same' } });
  expect(rows.filter(({ kind }) => kind === 'night.item-result')).toHaveLength(9);
  expect(rows.find(({ kind }) => kind === 'night.item-result')).toMatchObject({ data: { status: 'failed', reason: 'Fixture failure.' } });
  expect(rows.at(-1)).toMatchObject({ kind: 'night.result', data: { status: 'completed', reason: 'queue exhausted', elapsedMs: 21_600_000 } });
});

it('starts a fresh named ten-minute trial with Odd One Out and Promise first', async () => {
  vi.stubEnv('DEJA_TRIAL_ID', 'screen-rules');
  vi.stubEnv('DEJA_TRIAL_NO_MERGE', '1');
  expect(await runNight(cwd, 'trial', vi.fn())).toBe(0);
  expect(mocks.execute.mock.calls.slice(0, 3).map(([work]) => work.question)).toEqual(['odd-one-out', 'promise', 'repeat']);
  expect(readLedger(nightLedger(cwd, 'trial')).find(({ kind }) => kind === 'night.started'))
    .toMatchObject({ data: { trialPriority: 'alternating', mergeAllowed: false, deadline: epoch + 600_000 } });
});

function interrupt(digest = 'same') {
  mkdirSync(join(cwd, 'runs'));
  const ledger = Ledger.open(nightLedger(cwd, 'trial'));
  try {
    ledger.append('night.started', { runId: 'a'.repeat(36), mode: 'trial', deadline: epoch + 600_000, mergeAllowed: false }, epoch);
    ledger.append('night.prepared', { repo: 'checkout', fork, commit, digest, fixes: [] }, epoch);
    ledger.append('night.queue', { ids: queue.map(({ id }) => id) }, epoch);
    ledger.append('night.item-result', { id: queue[0]!.id, status: 'no-suspect' }, epoch);
    ledger.append('night.item-started', { id: queue[1]!.id, micros: 0 }, epoch);
  } finally {
    ledger.close();
  }
}

it('resumes only unfinished trial items on the pinned head and never upgrades a gate-only trial to merge', async () => {
  interrupt();
  vi.stubEnv('DEJA_TRIAL_NO_MERGE', undefined);
  expect(await runNight(cwd, 'trial', vi.fn(), true)).toBe(0);
  expect(mocks.target).toHaveBeenCalledWith(cwd, epoch + 600_000, commit);
  expect(mocks.work).toHaveBeenCalledWith(expect.objectContaining({ mergeAllowed: false, deadline: epoch + 600_000 }));
  expect(mocks.execute.mock.calls[0]).toEqual([queue[1], true]);
  expect(mocks.execute.mock.calls[1]).toEqual([queue[2], false]);
  expect(mocks.execute).toHaveBeenCalledTimes(8);
});

it('rejects changed approval on resume before workers or model calls', async () => {
  interrupt('different');
  expect(await runNight(cwd, 'trial', vi.fn(), true)).toBe(1);
  expect(mocks.work).not.toHaveBeenCalled();
  expect(mocks.agents).not.toHaveBeenCalled();
  expect(showNightReport(cwd, 'trial')).toContain('The target or approved scope changed');
});
