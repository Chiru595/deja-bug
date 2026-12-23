import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Budget } from '../src/budget/budget.js';
import type { Call, Decision } from '../src/budget/budget.js';
import { LIMITS } from '../src/budget/policy.js';
import { Ledger, readLedger } from '../src/ledger/ledger.js';

const usd = 1_000_000;
let directory: string;
let path: string;
let now: number;
let budget: Budget;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'deja budget '));
  path = join(directory, 'night.lock');
  now = 1_000;
  budget = Budget.open(path, () => now);
});
afterEach(() => {
  budget.close();
  rmSync(directory, { recursive: true, force: true });
});

function allowed(decision: Decision): Extract<Decision, { allowed: true }> {
  if (!decision.allowed) throw new Error(`Expected a reservation, got ${decision.reason}.`);
  return decision;
}

function reserve(call: Call = { agent: 'prover', bugId: 'test' }) {
  return allowed(budget.reserve(call));
}

function settle(id: string, micros: number, outcome: 'success' | 'failure' = 'success') {
  budget.settle(id, { outcome, usage: { source: 'tirion', estimatedUsdMicros: micros } });
}

function resume() {
  budget.close();
  budget = Budget.open(path, () => now);
}

describe('spending limits', () => {
  it('never admits a paid call past $40, and logs real free work after reaching it', () => {
    now += 5 * LIMITS.hourMs;
    for (let index = 0; index < 20; index += 1) {
      const { id } = reserve({ agent: 'prover', bugId: `bug-${index}` });
      const { spentMicros, reservedMicros } = budget.summary();
      expect(spentMicros + reservedMicros).toBeLessThanOrEqual(40 * usd);
      expect(spentMicros + reservedMicros).toBeLessThanOrEqual(50 * usd);
      settle(id, 2 * usd);
    }
    resume();
    expect(budget.summary()).toEqual({ spentMicros: 40 * usd, reservedMicros: 0, pauses: 0 });
    const decision = budget.reserve({ agent: 'scout' });
    expect(decision).toEqual({ allowed: false, reason: 'night-budget', next: 'free-work' });
    const rerunGuards = vi.fn();
    if (!decision.allowed && decision.next === 'free-work') {
      rerunGuards();
      budget.recordFreeWork('rerun-guards');
    }
    expect(rerunGuards).toHaveBeenCalledOnce();
    expect(readLedger(path).at(-1)).toMatchObject({ kind: 'budget.free-work', data: { task: 'rerun-guards' } });
    expect(budget.summary().spentMicros).toBe(40 * usd);
  });

  it('refuses a new reservation that would cross the independent $50 ceiling', () => {
    // Simulate a provider violating its per-call bound. Never erase the actual reported spend.
    settle(reserve().id, 48 * usd + 1);
    expect(budget.summary().spentMicros).toBe(48 * usd + 1);
    expect(budget.reserve({ agent: 'scout' })).toMatchObject({ allowed: false, reason: 'absolute-ceiling' });
    expect(budget.summary().reservedMicros).toBe(0);
  });

  it('halts on a provider overrun even below either night limit', () => {
    settle(reserve().id, 2 * usd + 1);
    resume();
    expect(budget.reserve({ agent: 'scout' })).toMatchObject({ allowed: false, reason: 'cost-overrun' });
  });

  it('allows exactly $3 for a bug across roles, including after restart', () => {
    settle(reserve().id, usd);
    const skeptic = reserve({ agent: 'skeptic', bugId: 'test' });
    budget.settle(skeptic.id, { outcome: 'success', usage: { source: 'omega', requests: [
      { input: 0, cachedInput: 0, cacheWrite: 0, output: 200_000 },
    ] } });
    resume();
    expect(budget.reserve({ agent: 'fixer', bugId: 'test' })).toMatchObject({ allowed: false, reason: 'over budget', next: 'drop' });
    expect(budget.reserve({ agent: 'fixer', bugId: 'different' }).allowed).toBe(true);
  });

  it('paces across started hours without resetting the clock on resume', () => {
    for (const bugId of ['a', 'b', 'c']) settle(reserve({ agent: 'prover', bugId }).id, 2 * usd);
    const retryAt = now + LIMITS.hourMs;
    now = retryAt - 1;
    resume();
    expect(budget.reserve({ agent: 'scout' })).toEqual({ allowed: false, reason: 'hourly-pace', next: 'free-work', retryAt });
    now = retryAt;
    expect(budget.reserve({ agent: 'scout' }).allowed).toBe(true);
  });
});

describe('reservations and accounting', () => {
  it('reserves on disk before returning and settles a reservation at most once', () => {
    const reservation = reserve();
    expect(reservation).toMatchObject({
      reservedMicros: 2 * usd,
      deadline: now + 900_000,
      policy: { model: 'gpt-6.2-sol', routing: false, effort: 'medium', maxModelRequests: 40, permissionMode: 'fail-on-ask' },
    });
    expect(readLedger(path).at(-1)).toMatchObject({ kind: 'budget.reserved', data: { id: reservation.id, micros: 2 * usd } });
    expect(budget.reserve({ agent: 'scout' })).toMatchObject({ allowed: false, reason: 'in-flight' });
    expect(() => settle('wrong-id', 0)).toThrow('No matching budget reservation');
    settle(reservation.id, 24_000);
    expect(() => settle(reservation.id, 0)).toThrow('No matching budget reservation');
    expect(budget.summary()).toEqual({ spentMicros: 24_000, reservedMicros: 0, pauses: 0 });
    expect(reserve({ agent: 'fixer', bugId: 'retry', highEffortRetry: true }).policy.effort).toBe('high');
  });

  it.each(['missing', 'wrong-meter', 'malformed', 'timeout'] as const)('charges $2 for %s usage', (scenario) => {
    const { id, deadline } = reserve();
    if (scenario === 'wrong-meter') {
      budget.settle(id, { outcome: 'success', usage: { source: 'omega', requests: [] } });
    } else if (scenario === 'malformed') {
      settle(id, -1);
    } else {
      if (scenario === 'timeout') now = deadline;
      budget.settle(id, { outcome: 'success' });
    }
    expect(budget.summary()).toEqual({ spentMicros: 2 * usd, reservedMicros: 0, pauses: 0 });
    expect(readLedger(path).at(-1)).toMatchObject({ kind: 'budget.settled', data: {
      known: false, failed: true, micros: 2 * usd, reason: scenario === 'timeout' ? 'timeout' : 'success',
    } });
  });

  it('uses known actual cost for a timed-out call but counts it as a failure', () => {
    const { id, deadline } = reserve();
    now = deadline;
    settle(id, 800);
    expect(readLedger(path).at(-1)).toMatchObject({ kind: 'budget.settled', data: {
      known: true, failed: true, micros: 800, reason: 'timeout',
    } });
  });

  it('charges an outstanding reservation on clean shutdown without double charging on another restart', () => {
    reserve();
    resume();
    expect(budget.summary().spentMicros).toBe(2 * usd);
    resume();
    expect(budget.summary().spentMicros).toBe(2 * usd);
    expect(readLedger(path).filter(({ kind }) => kind === 'budget.settled')).toHaveLength(1);
  });

  it('meters Scout and Skeptic Omega usage instead of treating those calls as free', () => {
    const { id } = reserve({ agent: 'scout' });
    const requests = [{ input: 1000, cachedInput: 10, cacheWrite: 100, output: 100 }];
    budget.settle(id, { outcome: 'success', usage: { source: 'omega', requests } });
    const skeptic = reserve({ agent: 'skeptic', bugId: 'test' });
    budget.settle(skeptic.id, { outcome: 'success', usage: { source: 'omega', requests } });
    expect(budget.summary().spentMicros).toBe(6_502);
  });

  it('blocks paid work on an invalid history and releases the writer lock', () => {
    const broken = join(directory, 'invalid.lock');
    const writer = Ledger.open(broken);
    writer.append('budget.started', {}, 1);
    writer.append('budget.settled', { id: 'not-reserved', micros: 0 }, 2);
    writer.close();
    expect(() => Budget.open(broken)).toThrow('Invalid budget history');
    Ledger.open(broken).close();
  });
});

describe('failure circuit breaker', () => {
  function fail() {
    settle(reserve().id, 0, 'failure');
  }

  it('resets the failure streak after success and preserves pauses across restarts', () => {
    for (let index = 0; index < 4; index += 1) fail();
    settle(reserve().id, 0);
    for (let index = 0; index < 4; index += 1) fail();
    expect(budget.summary().pauses).toBe(0);
    fail();
    const retryAt = now + 20 * 60_000;
    resume();
    expect(budget.reserve({ agent: 'scout' })).toEqual({ allowed: false, reason: 'cooldown', next: 'free-work', retryAt });
    now = retryAt - 1;
    expect(budget.reserve({ agent: 'scout' })).toMatchObject({ allowed: false, reason: 'cooldown' });
    now = retryAt;
    expect(budget.reserve({ agent: 'scout' }).allowed).toBe(true);
  });

  it('stops paid work for the night after three pauses without stopping free work', () => {
    for (let pause = 0; pause < 3; pause += 1) {
      for (let index = 0; index < 5; index += 1) fail();
      now += LIMITS.pauseMs;
    }
    now += 6 * LIMITS.hourMs;
    resume();
    expect(budget.summary().pauses).toBe(3);
    expect(budget.reserve({ agent: 'scout' })).toEqual({ allowed: false, reason: 'failure-limit', next: 'free-work' });
    budget.recordFreeWork('full-suite');
    expect(readLedger(path).at(-1)).toMatchObject({ kind: 'budget.free-work', data: { task: 'full-suite' } });
  });
});
