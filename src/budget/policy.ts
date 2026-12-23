const USD = 1_000_000;

export const AI_POLICY = Object.freeze({
  model: 'gpt-6.2-sol',
  routing: false,
  effort: 'medium',
  retryEffort: 'high',
  permissionMode: 'fail-on-ask',
  maxModelRequests: 40,
  maxScoutItems: 3,
  timeoutMs: 15 * 60_000,
  maxInputTokensPerRequest: 271_999,
} as const);

export const LIMITS = Object.freeze({
  night: 40 * USD,
  ceiling: 50 * USD,
  perBug: 3 * USD,
  perCall: 2 * USD,
  stopAfterCall: 6 * USD,
  hourly: 7 * USD,
  failures: 5,
  pauseMs: 20 * 60_000,
  maxPauses: 3,
  hourMs: 60 * 60_000,
});

export interface OmegaRequestUsage {
  /** Uncached input; cached and cache-write tokens are separate, non-overlapping counts. */
  input: number;
  cachedInput: number;
  cacheWrite: number;
  output: number;
}

export type Usage =
  | { source: 'tirion'; estimatedUsdMicros: number }
  | { source: 'omega'; requests: readonly OmegaRequestUsage[] };

function count(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

/** Returns integer USD micros, or undefined when the cost cannot be measured at these rates. */
export function usageCost(usage: Usage | undefined): number | undefined {
  if (usage === undefined) return undefined;
  if (usage.source === 'tirion') return count(usage.estimatedUsdMicros) ? usage.estimatedUsdMicros : undefined;
  if (usage.requests.length === 0) return undefined;
  let tenths = 0n;
  for (const { input, cachedInput, cacheWrite, output } of usage.requests) {
    if (![input, cachedInput, cacheWrite, output].every(count) ||
        input + cachedInput + cacheWrite > AI_POLICY.maxInputTokensPerRequest) return undefined;
    tenths += 20n * BigInt(input) + BigInt(cachedInput) + 25n * BigInt(cacheWrite) + 100n * BigInt(output);
  }
  const micros = (tenths + 9n) / 10n;
  return micros <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(micros) : undefined;
}
