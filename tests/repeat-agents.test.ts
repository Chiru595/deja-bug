import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ModelProvider } from '@future-agi/omega-core';
import { expect, it, vi } from 'vitest';
import { ModelDeclined } from '../src/agents/decline.js';
import { repeatAgents } from '../src/agents/repeat-agents.js';
import { calculationId, readCalculations } from '../src/detectors/calculation.js';
import { readApprovedScope } from '../src/detectors/reviewed-functions.js';
import { Budget } from '../src/budget/budget.js';
import { Ledger } from '../src/ledger/ledger.js';

it('runs an Omega Scout with only the reviewed tools and collects real tool-read receipts and metered fake usage', async () => {
  const temp = mkdtempSync(join(tmpdir(), 'repeat agent '));
  const ledger = Ledger.open(join(temp, 'trial.lock'));
  const budget = Budget.fromLedger(ledger);
  const generate = vi.fn<ModelProvider['generate']>();
  generate.mockResolvedValueOnce({ content: '', usage: { inputTokens: 20, outputTokens: 10 }, toolCalls: [
    { id: 'history', name: 'show_reviewed_fix', arguments: { commit: '012345678' } },
    { id: 'unreviewed', name: 'show_reviewed_fix', arguments: { commit: 'deadbeef0' } },
    { id: 'current', name: 'read_reviewed_excerpt', arguments: { part: 'current' } },
    { id: 'caller', name: 'read_reviewed_excerpt', arguments: { part: 'caller' } },
    { id: 'tests', name: 'read_reviewed_excerpt', arguments: { part: 'related-test' } },
  ] }).mockResolvedValue({ content: '{"suspects":[]}', usage: { inputTokens: 200, outputTokens: 10 } });
  const provider: ModelProvider = {
    id: 'fake', generate, supports: ['text'], honorsMaxOutputTokens: true, hardBudget: { estimateInputTokens: () => 400 },
  };
  try {
    const result = await repeatAgents(provider, ledger, budget).scout([
      { commit: '012345678', title: 'note confidence', date: '2026-10-01', before: 'before', after: 'after' },
    ], { current: 'calculation', caller: 'calls calculation', 'related-test': 'assert confidence' });
    expect(result).toEqual({ suspects: [], reads: new Set(['current', 'caller', 'related-test']), fixReads: new Set(['012345678']) });
    expect(generate.mock.calls[0]?.[0].tools.map(({ name }) => name).sort()).toEqual([
      'list_reviewed_fixes', 'read_reviewed_excerpt', 'search_reviewed_excerpts', 'show_reviewed_fix',
    ]);
    expect(generate).toHaveBeenCalledTimes(2);
    expect(ledger.read().filter(({ kind }) => kind === 'repeat.model')).toHaveLength(2);
    expect(budget.summary().spentMicros).toBe(640);
    const scout = () => repeatAgents(provider, ledger, budget).scout([
      { commit: '012345678', title: 'note confidence', date: '2026-10-01', before: 'before', after: 'after' },
    ], { current: 'calculation', caller: 'calls calculation', 'related-test': 'assert confidence' });
    const usage = { inputTokens: 20, outputTokens: 10 };
    generate.mockResolvedValueOnce({ content: '', usage, decline: { kind: 'content_blocked', providerReason: 'content_filter' } });
    await expect(scout()).rejects.toThrow('Provider blocked the response.');
    generate.mockResolvedValueOnce({ content: 'I cannot help with this.', usage });
    await expect(scout()).rejects.toThrow(ModelDeclined);
    generate.mockResolvedValueOnce({ content: '{"status":"declined"}', usage });
    await expect(scout()).rejects.toThrow(ModelDeclined);
    generate.mockResolvedValueOnce({ content: 'broken JSON', usage });
    await expect(scout()).rejects.toThrow('Agent failed or returned invalid JSON.');
    expect(budget.summary()).toMatchObject({ reservedMicros: 0, spentMicros: 1_200 });
    generate.mockResolvedValueOnce({ content: '', decline: { kind: 'classifier_refusal', providerReason: 'refusal' } });
    await expect(scout()).rejects.toThrow('Provider reported a model refusal.');
    expect(budget.summary()).toMatchObject({ reservedMicros: 0, spentMicros: 2_001_200, pauses: 0 });
    expect(ledger.read().at(-1)).toMatchObject({ kind: 'budget.settled', data: { known: false, reason: 'declined' } });
    const scope = await readCalculations('calculation-functions.json', await readApprovedScope('reviewed-functions.json'));
    const target = scope.names.get('parse_fraction');
    if (!target) throw new Error('Missing approved fixture.');
    const id = calculationId(target);
    const changes = { [id]: { before: 'old', after: 'new' } };
    const commit = '012345678';
    const batch = [{ commit, title: 'Normalize fractions', date: '2026-10-01', before: '', after: '', changes }];
    const runner = repeatAgents(provider, ledger, budget);
    generate.mockResolvedValueOnce({ content: '', usage, toolCalls: [
      { id: 'list', name: 'list_calculations', arguments: {} },
      { id: 'fixes', name: 'list_reviewed_fixes', arguments: {} },
      { id: 'allowed', name: 'read_calculation', arguments: { name: target.function } },
      { id: 'denied', name: 'read_calculation', arguments: { name: 'out_of_scope' } },
      { id: 'history', name: 'show_reviewed_fix', arguments: { commit } },
      { id: 'other', name: 'show_reviewed_fix', arguments: { commit: 'deadbeef0' } },
    ] }).mockResolvedValueOnce({ content: '{"suspects":[]}', usage });
    await expect(runner.calculationScout(batch, scope, { [id]: 'reviewed code' })).resolves.toEqual({
      suspects: [], reads: new Set(), fixReads: new Set([commit]), functionReads: new Set([id]),
    });
    generate.mockResolvedValueOnce({ content: '{"suspects":false}', usage });
    await expect(runner.calculationScout(batch, scope, {})).rejects.toThrow('Invalid calculation Scout result.');
    const suspect = { id: 'test', source: commit, cause: 'wrong amount', lesson: 'preserve recipe fraction', refutation: 'checked both paths',
      harm: 'wrong-result' as const, calculation: target, proof: ['1/2'], control: ['2/4'], predictedWrong: 0, expected: 0.5 };
    generate.mockResolvedValueOnce({ content: '{"verdict":"accepted","reason":"Reviewed conversion fix."}', usage });
    await expect(runner.skeptic(suspect, {})).resolves.toMatchObject({ verdict: 'accepted', basis: 'past-fix', reference: commit });
    generate.mockResolvedValueOnce({ content: '{"verdict":"rejected","reason":"Intended output."}', usage });
    await expect(runner.skeptic(suspect, {})).resolves.toMatchObject({ verdict: 'rejected' });
    generate.mockResolvedValueOnce({ content: '{"verdict":"accepted"}', usage });
    await expect(runner.skeptic(suspect, {})).resolves.toMatchObject({ verdict: 'unsure' });
    const evidence = {
      item: { id: 'item', calculation: target, question: 'promise' as const, round: 1 as const },
      code: { [id]: 'reviewed code' }, batch, claims: [{ id: 'contract', text: 'Exact conversion contract.' }],
    };
    generate.mockResolvedValueOnce({ content: '', usage, toolCalls: [
      { id: 'list', name: 'list_evidence', arguments: {} },
      { id: 'code', name: 'read_function', arguments: { id } },
      { id: 'denied-code', name: 'read_function', arguments: { id: 'unreviewed' } },
      { id: 'claim', name: 'read_source', arguments: { id: 'contract' } },
      { id: 'fix', name: 'read_source', arguments: { id: commit } },
      { id: 'denied-source', name: 'read_source', arguments: { id: 'unreviewed' } },
    ] }).mockResolvedValueOnce({ content: '{"suspects":[]}', usage });
    await expect(runner.nightScout(evidence)).resolves.toEqual({
      suspects: [], reads: new Set(), fixReads: new Set(['contract', commit]), functionReads: new Set([id]),
    });
    generate.mockResolvedValueOnce({ content: '{"suspects":[]}', usage });
    await runner.nightScout(evidence, 'quote-not-found');
    const correctionCall = JSON.stringify(generate.mock.calls.at(-1)?.[0]);
    for (const text of ['quote-not-found', 'under 400', 'full IDs', 'exact verbatim quote', 'exactly one top-level argument', '3500']) {
      expect(correctionCall).toContain(text);
    }
    generate.mockResolvedValueOnce({ content: '{"suspects":[{},{}]}', usage });
    await expect(runner.nightScout({ ...evidence, batch: [] })).rejects.toThrow('Invalid night Scout result.');
    generate.mockResolvedValueOnce({ content: '{"suspects":[{}, {"classification":"security"}]}', usage });
    await expect(runner.nightScout({ ...evidence, batch: [] })).resolves.toMatchObject({ suspects: [{ classification: 'security' }] });
    await expect(repeatAgents(provider, ledger, budget, 0).nightScout(evidence)).rejects.toThrow('Night deadline reached.');
  } finally {
    budget.close();
    rmSync(temp, { recursive: true, force: true });
  }
});
