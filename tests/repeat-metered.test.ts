import { expect, it, vi } from 'vitest';
import type { ModelProvider, ModelRequest } from '@future-agi/omega-core';
import { meterProvider } from '../src/agents/metered.js';

const request: ModelRequest = { agent: { id: 'scout', name: 'Scout', model: 'fake', instructions: 'Read approved snippets.' }, messages: [], tools: [], modalities: ['text'] };

it('meters each provider request including reasoning and denies the next request before exceeding $2', async () => {
  const generate = vi.fn(async () => ({ content: 'ok', usage: { inputTokens: 260_000, outputTokens: 1_000, reasoningTokens: 500 } }));
  const provider: ModelProvider = {
    id: 'fake', supports: ['text'], honorsMaxOutputTokens: true, hardBudget: { estimateInputTokens: () => 260_000 }, generate,
  };
  const costs = vi.fn();
  const metered = meterProvider(provider, costs);
  for (let count = 0; count < 3; count += 1) await metered.provider.generate(request);
  await expect(metered.provider.generate(request)).rejects.toThrow('denied');
  expect(generate).toHaveBeenCalledTimes(3);
  expect(costs.mock.calls).toEqual([[535_000], [535_000], [535_000]]);
  expect(metered.usage()?.requests).toHaveLength(3);
});

it('disables paid dispatch without a hard estimator or after a response with missing usage', async () => {
  const generate = vi.fn(async () => ({ content: 'ok' }));
  const provider: ModelProvider = { id: 'fake', supports: ['text'], honorsMaxOutputTokens: true, generate };
  const costs = vi.fn();
  await expect(meterProvider(provider, costs).provider.generate(request)).rejects.toThrow('denied');
  expect(generate).not.toHaveBeenCalled();
  const metered = meterProvider({ ...provider, hardBudget: { estimateInputTokens: () => 100 } }, costs);
  await expect(metered.provider.generate(request)).rejects.toThrow('usage could not be measured');
  await expect(metered.provider.generate(request)).rejects.toThrow('denied');
  expect(generate).toHaveBeenCalledOnce();
  expect(costs.mock.calls).toEqual([[null]]);
  expect(metered.usage()).toBeUndefined();
});
