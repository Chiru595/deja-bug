import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { Budget } from '../src/budget/budget.js';
import { Ledger } from '../src/ledger/ledger.js';
import { nightLedger, outstandingNight, showNightReport } from '../src/workflow/night-report.js';
import { nightSchedule, runNight } from '../src/workflow/run-night.js';
import { nightSourcePath } from '../src/workflow/night-target.js';

it('accepts a workspace-owned fork checkout but not paths escaping its directory', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'deja-source-'));
  try {
    const owned = join(directory, 'worktrees', 'night-fork');
    mkdirSync(owned, { recursive: true });
    expect(await nightSourcePath(directory, 'configured')).toBe(join(directory, 'configured'));
    expect(await nightSourcePath(directory, 'configured', 'night-fork')).toBe(owned);
    await expect(nightSourcePath(directory, 'configured', '../night-fork')).rejects.toThrow('one checkout');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it('does free work after spending is blocked, and waits without recording idle time as work', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'deja-night-'));
  mkdirSync(join(directory, 'runs'));
  let now = 0;
  const ledger = Ledger.open(nightLedger(directory, 'trial'));
  const budget = Budget.fromLedger(ledger, () => now, 5_000_000);
  try {
    for (let index = 0; index < 2; index += 1) {
      const call = budget.reserve({ agent: 'scout', itemCount: 1 });
      if (!call.allowed) throw new Error('Expected trial reservation.');
      budget.settle(call.id, { outcome: 'success' });
    }
    const idle = vi.fn(async (ms: number) => { now += ms; });
    const paid = vi.fn(async () => budget.paidBlock()?.reason ?? 'unexpected');
    const free = vi.fn(async () => { budget.recordFreeWork('rebuild-report'); });
    expect(await nightSchedule({ deadline: 600_000, paid, blocked: () => budget.paidBlock(), free, log: vi.fn(), now: () => now, idle }))
      .toBe('absolute-ceiling');
    expect(paid).toHaveBeenCalledOnce();
    expect(free).toHaveBeenCalledOnce();
    expect(idle).toHaveBeenCalledWith(600_000);
    expect(ledger.read().filter(({ kind }) => kind === 'budget.free-work')).toHaveLength(1);
  } finally {
    budget.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

it('uses free time until paid work can resume, then goes back to the queue', async () => {
  let now = 0;
  const blocked = () => now < 30 ? { allowed: false as const, reason: 'cooldown' as const, next: 'free-work' as const, retryAt: 30 } : undefined;
  const paid = vi.fn(async () => blocked()?.reason ?? 'queue exhausted');
  const free = vi.fn(async () => { now += 5; });
  const idle = vi.fn(async (ms: number) => { now += ms; });
  expect(await nightSchedule({ deadline: 100, paid, blocked, free, log: vi.fn(), now: () => now, idle })).toBe('queue exhausted');
  expect(paid).toHaveBeenCalledTimes(2);
  expect(free).toHaveBeenCalledTimes(2);
  expect(idle.mock.calls).toEqual([[25], [65]]);
});

it('preserves a failed preflight and allows a fresh trial window before any paid work', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'deja-preflight-'));
  try {
    const log = vi.fn();
    expect(await runNight(directory, 'trial', log)).toBe(1);
    expect(await runNight(directory, 'trial', log)).toBe(1);
    const rendered = showNightReport(directory, 'trial');
    expect(rendered.match(/night\.preflight-error/g)).toHaveLength(2);
    expect(rendered).toContain('Settled spend: $0.000000');
    const ledger = Ledger.open(nightLedger(directory, 'trial'));
    ledger.append('night.started', {});
    ledger.close();
    expect(showNightReport(directory, 'trial')).toContain('End: in progress or interrupted');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it('uses isolated ledger receipts for resume and reports, including costs and failed gate PRs', () => {
  const directory = mkdtempSync(join(tmpdir(), 'deja-reports-'));
  mkdirSync(join(directory, 'runs'));
  const trial = Ledger.open(nightLedger(directory, 'trial'));
  const night = Ledger.open(nightLedger(directory, 'night'));
  try {
    trial.append('night.started', {}, 1);
    trial.append('night.queue', { ids: ['item'] }, 2);
    trial.append('repeat.suspect', { runId: 'run', id: 'suspect', function: 'normalize', source: 'test contract' }, 3);
    trial.append('repeat.stage', { runId: 'run', stage: 'fix', status: 'fixed', elapsedMs: 5, micros: 500_000 }, 4);
    trial.append('budget.settled', { micros: 500_000, known: true }, 5);
    trial.append('night.item-result', { question: 'promise', status: 'gate-unavailable', reason: 'Scan failed.', pr: 3 }, 6);
    expect(outstandingNight(directory)).toBe('trial');
    expect(showNightReport(directory, 'trial')).toMatch(/\$0\.500000[\s\S]+normalize[\s\S]+Scan failed\. \(PR #3\)/);
    expect(showNightReport(directory, 'night')).not.toContain('normalize');
    trial.append('night.result', {}, 7);
    expect(outstandingNight(directory)).toBeUndefined();
    night.append('night.started', {}, 8);
    expect(outstandingNight(directory)).toBe('night');
  } finally {
    trial.close();
    night.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
