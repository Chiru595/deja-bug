import type { ModelProvider, ModelRequest, ModelUsage } from '@future-agi/omega-core';
import { AI_POLICY, LIMITS, usageCost } from '../budget/policy.js';
import type { OmegaRequestUsage } from '../budget/policy.js';

function tokens(usage: ModelUsage | undefined): OmegaRequestUsage | undefined {
  if (usage?.inputTokens === undefined || usage.outputTokens === undefined) return undefined;
  const cachedInput = usage.cacheReadInputTokens ?? 0;
  const cacheWrite = usage.cacheWriteInputTokens ?? 0;
  const reasoning = usage.reasoningTokens ?? 0;
  if (![usage.inputTokens, usage.outputTokens, cachedInput, cacheWrite, reasoning].every((n) => Number.isSafeInteger(n) && n >= 0)) return undefined;
  return { input: usage.inputTokens - cachedInput - cacheWrite, cachedInput, cacheWrite, output: usage.outputTokens + reasoning };
}

export function meterProvider(base: ModelProvider, onRequest: (micros: number | null) => void) {
  const requests: OmegaRequestUsage[] = [];
  let inFlight = false;
  let attempts = 0;
  let unknown = false;
  const generate = async (request: ModelRequest) => {
    const cap = Math.min(request.maxOutputTokens ?? 1_500, 1_500);
    const bounded = { ...request, maxOutputTokens: cap };
    const input = base.hardBudget?.estimateInputTokens(bounded, { requiresUsdPricing: true });
    const spent = requests.length === 0 ? 0 : usageCost({ source: 'omega', requests });
    if (unknown || inFlight || attempts >= AI_POLICY.maxModelRequests || !base.honorsMaxOutputTokens ||
        !Number.isSafeInteger(cap) || cap < 1 || input === undefined || !Number.isSafeInteger(input) ||
        input < 0 || input > AI_POLICY.maxInputTokensPerRequest || spent === undefined ||
        spent + Math.ceil(input * 2.5 + cap * 10) > LIMITS.perCall) {
      throw new Error('Paid model request denied by the hard per-call budget.');
    }
    attempts += 1;
    inFlight = true;
    try {
      const result = await base.generate(bounded);
      const usage = tokens(result.usage);
      const cost = usage === undefined ? undefined : usageCost({ source: 'omega', requests: [usage] });
      if (usage === undefined || cost === undefined) {
        unknown = true;
        if (result.decline) {
          // Omega terminates on this receipt. The caller still settles the full reservation.
          onRequest(null);
          return result;
        }
        throw new Error('Model usage could not be measured.');
      }
      requests.push(usage);
      onRequest(cost);
      const total = usageCost({ source: 'omega', requests });
      if (total === undefined || total > LIMITS.perCall) throw new Error('Provider usage exceeded the call cap.');
      return result;
    } catch (error) {
      if (requests.length < attempts) {
        unknown = true;
        onRequest(null);
      }
      throw error;
    } finally {
      inFlight = false;
    }
  };
  // Do not expose an unmetered stream path. Preserve registry and billing declarations.
  const provider: ModelProvider = new Proxy(base, {
    get(target, key) {
      if (key === 'generate') return generate;
      if (key === 'stream') return undefined;
      return Reflect.get(target, key, target) as unknown;
    },
  });
  const zero = { input: 0, cachedInput: 0, cacheWrite: 0, output: 0 };
  return { provider, usage: () => unknown || inFlight ? undefined : { source: 'omega' as const, requests: attempts === 0 ? [zero] : requests } };
}
