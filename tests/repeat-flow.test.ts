import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ModelDeclined } from '../src/agents/decline.js';
import { Budget } from '../src/budget/budget.js';
import { classify, parserFile, parserSymbol, rank, readAllowlist } from '../src/detectors/repeat.js';
import type { ReviewPart } from '../src/detectors/repeat.js';
import { Ledger } from '../src/ledger/ledger.js';
import type { Observation } from '../src/proof/runner.js';
import { runRepeatFlow } from '../src/workflow/repeat-flow.js';
import type { RepeatWorkers } from '../src/workflow/repeat-flow.js';
import { inFormulaScope } from '../src/workflow/repeat-guard.js';

const fix = { commit: '012345678', date: '2026-10-01', title: 'Normalize note confidence', before: 'old', after: 'new' };
const scope = { has: (file: string, symbol: string) => file === parserFile && symbol === parserSymbol };
const reads = new Set<ReviewPart>(['current', 'caller', 'related-test']);
const caseData = { note: 'chopped', noteScore: 0.8, extra: '30 ml', extraScore: 0.2 };
const draft = { classification: 'functional', source: fix.commit, location: parserSymbol, effect: 'note-confidence',
  cause: 'note confidence formula', lesson: 'Keep ingredient note confidence when adding a measurement.', refutation: 'The caller still uses the shared averaging formula.',
  harm: 'wrong-result', proof: caseData, control: { ...caseData, extra: null }, predictedWrong: 0.5, expected: 0.8 };
const original = 'class NLPParser(ABCIngredientParser):\n    def _extract_note(self):\n        confidence = sum(confidences) / len(confidences) if confidences else 0\n        return confidence\n';
let cwd: string;
let ledger: Ledger;
let budget: Budget;
beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'deja bounded repeat '));
  ledger = Ledger.open(join(cwd, 'run.lock'));
  budget = Budget.fromLedger(ledger);
  mkdirSync(join(cwd, 'output'));
  mkdirSync(dirname(join(cwd, parserFile)), { recursive: true });
  mkdirSync(join(cwd, 'tests/unit_tests/services_tests/ingredient_parser'), { recursive: true });
  writeFileSync(join(cwd, parserFile), original);
});
afterEach(() => {
  budget.close();
  rmSync(cwd, { recursive: true, force: true });
});

function setup(suspects: unknown[]) {
  const scout = vi.fn<RepeatWorkers['scout']>(async () => ({ suspects, reads, fixReads: new Set([fix.commit]) }));
  const prover = vi.fn<NonNullable<RepeatWorkers['prover']>>(async () => 'namespace');
  const skeptic = vi.fn<RepeatWorkers['skeptic']>(async () => ({ verdict: 'accepted', reason: 'Reviewed note fix.', basis: 'past-fix', reference: fix.commit }));
  const fixer = vi.fn<RepeatWorkers['fixer']>(async () => {
    writeFileSync(join(cwd, parserFile), original.replace('sum(confidences) / len(confidences)', 'max(confidences)'));
  });
  const inspect = vi.fn<RepeatWorkers['adapter']['case']>(async (node, condition) => {
    const file = node.split('::')[0] ?? '';
    const line = readFileSync(join(cwd, file), 'utf8').split('\n').findIndex((row) => row.includes('# PROOF')) + 1;
    const hasBug = typeof condition === 'object' && condition && 'extra' in condition && condition.extra !== null && fixer.mock.calls.length === 0;
    return { kind: hasBug ? 'proof' : 'pass', line, setup: 'build', observed: hasBug ? 0.5 : 0.8, expected: 0.8 };
  });
  const related = vi.fn<RepeatWorkers['adapter']['related']>(async () => true);
  const progress = vi.fn();
  const workers: RepeatWorkers = { scout, prover, skeptic, fixer, adapter: { root: cwd, case: inspect, related } };
  const run = () => runRepeatFlow({ ledger, budget, batch: [fix], runId: 'test-run', outputs: join(cwd, 'output'),
    checkpoint: join(cwd, 'checkpoint.json'), privateDir: join(cwd, 'private'), workers, progress, scope });
  return { run, scout, prover, skeptic, fixer, inspect, related, progress };
}

it('blocks both classifications before the Prover and emits no public location or reproduction', async () => {
  const trial = setup([
    { ...draft, classification: 'security' }, { ...draft, lesson: 'Account permissions are wrong.' },
    { ...draft, location: 'unreviewed' }, { ...draft, classification: 'unclear' },
  ]);
  expect(await trial.run()).toMatchObject({ status: 'needs_you', blocked: 4 });
  expect(trial.prover).not.toHaveBeenCalled();
  expect(trial.inspect).not.toHaveBeenCalled();
  expect(trial.fixer).not.toHaveBeenCalled();
  expect(readdirSync(join(cwd, 'output'))).toEqual([]);
  expect(JSON.stringify(ledger.read().filter(({ kind }) => kind === 'repeat.screened'))).not.toContain(parserSymbol);
});

it('fails closed for unread call path, non-allowlisted history, and several differing conditions', () => {
  expect(classify(draft, [fix], new Set(['current']), scope)).toEqual({ classification: 'unclear' });
  expect(classify(draft, [], reads, scope)).toEqual({ classification: 'unclear' });
  expect(classify({ ...draft, control: { ...caseData, note: null, extra: null } }, [fix], reads, scope)).toEqual({ classification: 'unclear' });
  const result = classify(draft, [fix], reads, scope);
  if (result.classification !== 'functional') throw new Error('Expected a functional candidate.');
  expect(rank([{ ...result.suspect, harm: 'wrong-error' }, result.suspect])).toEqual([result.suspect]);
  expect(rank([{ ...result.suspect, harm: 'wrong-error' }], [
    { cause: 'first family', harm: 'wrong-error' }, { cause: 'second family', harm: 'wrong-error' },
  ])).toEqual([]);
  expect(rank([result.suspect], [result.suspect])).toEqual([]);
});

it('checks exact membership and screens claims without treating everyday words as security', () => {
  expect(classify(draft, [fix], reads, { has: () => false })).toEqual({ classification: 'unclear' });
  expect(classify({ ...draft, refutation: 'A household recipe request still calculates the wrong token count.' }, [fix], reads, scope)).toMatchObject({ classification: 'functional' });
  for (const claim of ['account settings', 'wrong permissions', 'another household', 'a secret', 'SQL injection', 'unsafe file paths', 'network access']) {
    expect(classify({ ...draft, cause: claim }, [fix], reads, scope)).toEqual({ classification: 'security' });
  }
});

it('gives the Prover the error at most twice, keeping the same prediction and ID', async () => {
  const trial = setup([draft]);
  trial.inspect.mockResolvedValueOnce({ kind: 'setup' });
  trial.inspect.mockResolvedValueOnce({ kind: 'invalid', reason: 'collection failed' });
  trial.inspect.mockResolvedValueOnce({ kind: 'setup' });
  const result = await trial.run();
  expect(result.status).toBe('dropped');
  expect(trial.prover.mock.calls.map(([, error]) => error)).toEqual([
    undefined, expect.stringMatching(/^SETUP:/), expect.stringMatching(/collection failed/),
  ]);
  expect(trial.prover.mock.calls.map(([s]) => s.predictedWrong)).toEqual([0.5, 0.5, 0.5]);
  expect(trial.skeptic).not.toHaveBeenCalled();
  expect(existsSync(join(cwd, 'output', result.id ?? '', 'finding.json'))).toBe(true);
});

it('does not repair a wrong predicted value', async () => {
  const trial = setup([draft]);
  const wrong: Observation = { kind: 'proof', line: 42, setup: 'build', observed: 0.4, expected: 0.8 };
  trial.inspect.mockResolvedValue(wrong);
  expect(await trial.run()).toMatchObject({ status: 'dropped' });
  expect(trial.prover).toHaveBeenCalledOnce();
  expect(trial.fixer).not.toHaveBeenCalled();
});

it('uses real Omega stages with fake workers and verifies a portable guard without merging', async () => {
  const trial = setup([draft]);
  const result = await trial.run();
  expect(result.status).toBe('fixed');
  expect(trial.inspect).toHaveBeenCalledTimes(12);
  expect(trial.related).toHaveBeenCalledWith([expect.stringContaining('test_nlp_parser.py'), expect.stringContaining('::test_deja_repeat')]);
  expect(trial.progress.mock.calls[0]?.[0]).toMatch(/^\d{4}-\d\d-\d\dT.* \| scout \| start$/);
  expect(ledger.read()).toContainEqual(expect.objectContaining({ kind: 'repeat.scanned', data: { commit: fix.commit, runId: 'test-run' } }));
});

it.each(['scout', 'prover', 'skeptic', 'fixer'] as const)('records a %s decline without running dependent work', async (role) => {
  const trial = setup([draft]);
  trial[role].mockRejectedValueOnce(new ModelDeclined());
  expect(await trial.run()).toMatchObject({ status: 'skipped', reason: 'Model explicitly declined the task.' });
  const stage = role === 'prover' ? 'prove' : role === 'fixer' ? 'fix' : role;
  expect(ledger.read()).toContainEqual(expect.objectContaining({ kind: 'repeat.stage', data: expect.objectContaining({
    stage, status: 'skipped', reason: 'Model explicitly declined the task.',
  }) }));
  expect(trial[role]).toHaveBeenCalledOnce();
  if (role === 'scout') expect(trial.prover).not.toHaveBeenCalled();
  if (role === 'scout' || role === 'prover') expect(trial.skeptic).not.toHaveBeenCalled();
  if (role !== 'fixer') expect(trial.fixer).not.toHaveBeenCalled();
  expect(trial.related).not.toHaveBeenCalled();
});

it('does not hide an operational failure as a model decline', async () => {
  const trial = setup([draft]);
  trial.scout.mockRejectedValueOnce(new Error('Provider HTTP 503.'));
  expect(await trial.run()).toMatchObject({ status: 'failed', reason: 'Provider HTTP 503.' });
});

it('validates the reviewed data and forbids edits outside the exact formula', async () => {
  expect(await readAllowlist('fixes.allowlist.json')).toHaveLength(76);
  expect(inFormulaScope(original, original.replace('sum(confidences) / len(confidences)', 'max(confidences)'))).toBe(true);
  expect(inFormulaScope(original, `${original}unexpected()`)).toBe(false);
});
