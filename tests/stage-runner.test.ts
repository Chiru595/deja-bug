import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { Budget } from '../src/budget/budget.js';
import { Ledger } from '../src/ledger/ledger.js';
import { fakeWorker, stages } from '../src/workflow/fake-workers.js';
import type { Stage, WorkerRequest, WorkerResult } from '../src/workflow/fake-workers.js';
import { createStageRunner } from '../src/workflow/stage-runner.js';

it('reuses a committed stage receipt without a second settlement when Omega has not checkpointed yet', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'deja settlement receipt '));
  const path = join(directory, 'night.lock');
  const input = { runId: 'fake', suspectId: 'config-regression', sourceIds: ['past-fix'] };
  const worker = vi.fn(fakeWorker);
  const first = Ledger.open(path);
  const firstBudget = Budget.fromLedger(first);
  try {
    const step = createStageRunner(first, firstBudget, input, worker);
    expect(await step('scout')).toMatchObject({ status: 'suspected' });
  } finally {
    firstBudget.close();
  }
  const resumed = Ledger.open(path);
  const resumedBudget = Budget.fromLedger(resumed);
  try {
    const step = createStageRunner(resumed, resumedBudget, input, worker);
    expect(await step('scout')).toMatchObject({ status: 'suspected' });
    expect(worker).toHaveBeenCalledOnce();
    expect(resumed.read().filter(({ kind }) => kind === 'budget.settled')).toHaveLength(1);
    expect(resumedBudget.summary().spentMicros).toBe(100_000);
  } finally {
    resumedBudget.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

async function exercise(overrides: Partial<Record<Stage, Partial<WorkerResult>>>, capped = false) {
  const directory = mkdtempSync(join(tmpdir(), 'deja fake stages '));
  const ledger = Ledger.open(join(directory, 'night.lock'));
  const now = 6 * 60 * 60 * 1000;
  if (capped) {
    ledger.append('budget.started', {}, 0);
    for (let index = 0; index < 20; index += 1) {
      ledger.append('budget.reserved', { id: `setup-${index}`, agent: 'scout', bugId: null, micros: 2_000_000 }, now);
      ledger.append('budget.settled', { id: `setup-${index}`, failed: false, known: true, micros: 2_000_000 }, now);
    }
  }
  const budget = Budget.fromLedger(ledger, () => now);
  const worker = vi.fn(async (request: WorkerRequest) => ({
    ...await fakeWorker(request), ...overrides[request.stage],
  }));
  try {
    const input = { runId: 'fake', suspectId: 'one', sourceIds: ['past-fix'] };
    const run = createStageRunner(ledger, budget, input, worker);
    for (const stage of stages) await run(stage);
    return { requests: worker.mock.calls.map(([request]) => request), entries: ledger.read(), budget: budget.summary() };
  } finally {
    budget.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

it.each(['pass', 'fail'] as const)('runs only one fix retry when the first gate fails and the retry gate says %s', async (verdict) => {
  const { requests } = await exercise({ gate: { verdict: 'fail', reason: 'Fake gate issue.' }, 'gate-retry': { verdict } });
  expect(requests.filter(({ stage }) => stage === 'fix' || stage === 'fix-retry').map(({ stage }) => stage)).toEqual(['fix', 'fix-retry']);
  expect(requests.find(({ stage }) => stage === 'fix-retry')).toMatchObject({
    gateFailure: 'Fake gate issue.', reservation: { policy: { effort: 'high' } },
  });
  expect(requests.some(({ stage }) => stage === 'merge')).toBe(verdict === 'pass');
  expect(requests.at(-1)).toMatchObject({ stage: 'report', status: verdict === 'pass' ? 'merged' : 'dropped' });
});

it('sends only proof evidence to an uncertain Skeptic and reports needs_you without waiting', async () => {
  const { requests } = await exercise({ skeptic: { verdict: 'unsure', reason: 'Ambiguous behavior.' } });
  expect(requests.find(({ stage }) => stage === 'skeptic')).toMatchObject({ evidence: 'fake-proof-evidence' });
  expect(requests.some(({ stage }) => stage === 'fix')).toBe(false);
  expect(requests.at(-1)).toMatchObject({ stage: 'report', status: 'needs_you' });
});

it('drops failed proofs without asking the Skeptic or starting a fix', async () => {
  const { requests } = await exercise({ 'prove-result': { verdict: 'fail', reason: 'Fake proof rejected.' } });
  expect(requests.map(({ stage }) => stage)).toEqual(['scout', 'refute', 'prove', 'prove-result', 'report']);
  expect(requests.at(-1)).toMatchObject({ status: 'dropped' });
});

it('runs only fake free work and report after the paid budget is exhausted', async () => {
  const { budget, requests, entries } = await exercise({}, true);
  expect(requests.map(({ stage }) => stage)).toEqual(['free-work', 'report']);
  expect(requests.at(-1)).toMatchObject({ status: 'deferred' });
  expect(entries).toContainEqual(expect.objectContaining({ kind: 'budget.free-work', data: { task: 'rebuild-report' } }));
  expect(budget.spentMicros).toBe(40_000_000);
});
