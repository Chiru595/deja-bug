import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { AI_POLICY, LIMITS, usageCost } from '../src/budget/policy.js';

it('matches the spending limits declared in deja.config.json', () => {
  const config = JSON.parse(readFileSync(new URL('../deja.config.json', import.meta.url), 'utf8')) as { limits: unknown };
  expect(config.limits).toMatchObject({
    nightUsd: LIMITS.night / 1_000_000,
    absoluteUsd: LIMITS.ceiling / 1_000_000,
    perBugUsd: LIMITS.perBug / 1_000_000,
    perCallUsd: LIMITS.perCall / 1_000_000,
    stopAfterCallUsd: LIMITS.stopAfterCall / 1_000_000,
    maxScoutItems: AI_POLICY.maxScoutItems,
    modelRequestsPerCall: AI_POLICY.maxModelRequests,
    callTimeoutSeconds: AI_POLICY.timeoutMs / 1000,
    hourlyUsd: LIMITS.hourly / 1_000_000,
    consecutiveFailures: LIMITS.failures,
    pauseMinutes: LIMITS.pauseMs / 60_000,
    maxPauses: LIMITS.maxPauses,
  });
});

it('computes Omega token costs in integer micros and rounds once across requests', () => {
  const requests = [
    { input: 120, cachedInput: 22, cacheWrite: 5, output: 16 },
    { input: 1, cachedInput: 3, cacheWrite: 0, output: 1 },
  ];
  expect(usageCost({ source: 'omega', requests })).toBe(427);
  expect(usageCost({ source: 'tirion', estimatedUsdMicros: 0 })).toBe(0);
});

it('does not apply standard input rates at or above the per-request input limit', () => {
  const below = { input: 270_000, cachedInput: 1000, cacheWrite: 999, output: 0 };
  expect(usageCost({ source: 'omega', requests: [below, below] })).toBe(1_085_195);
  expect(usageCost({ source: 'omega', requests: [{ ...below, cacheWrite: 1000 }] })).toBeUndefined();
});

it.each([[], [{ input: -1, cachedInput: 0, cacheWrite: 0, output: 0 }],
  [{ input: 0, cachedInput: 0, cacheWrite: 0, output: Number.MAX_SAFE_INTEGER }]])('rejects unpriceable usage %j', (...requests) => {
  expect(usageCost({ source: 'omega', requests })).toBeUndefined();
});
