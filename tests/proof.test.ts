import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { prove, verifyFix } from '../src/proof/runner.js';
import type { Observation, ProofAdapter, ProofPlan } from '../src/proof/runner.js';

const plan: ProofPlan = { nodeId: 'tests/test_guard.py::test_guard', proof: true, control: false, predictedWrong: 0, expected: 42 };
const mismatch: Observation = { kind: 'proof', line: 2, setup: 'shared', observed: 0, expected: 42 };
const pass: Observation = { ...mismatch, kind: 'pass', observed: 42 };
const skeptic = { verdict: 'accepted', basis: 'past-fix', reference: 'example commit', reason: 'Previously fixed output.' } as const;
let root: string;
let test: string;
let prediction: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'deja proof '));
  mkdirSync(join(root, 'tests'));
  test = join(root, 'tests', 'test_guard.py');
  prediction = join(root, 'prediction.json');
  writeFileSync(test, 'def test_guard():\n    proof(setup(build), 42)  # PROOF\n');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function adapter() {
  return {
    root,
    case: vi.fn<ProofAdapter['case']>(async (_node, condition) => condition ? mismatch : pass),
    related: vi.fn<ProofAdapter['related']>(async () => true),
  };
}

it('writes the prediction first and checks 3/3 before, 3/3 after, nearby tests, and a cited Skeptic decision', async () => {
  const testAdapter = adapter();
  testAdapter.case.mockImplementation(async (_node, condition) => {
    expect(JSON.parse(readFileSync(prediction, 'utf8'))).toMatchObject({ plan, line: 2 });
    return condition ? mismatch : pass;
  });
  const before = await prove(testAdapter, plan, prediction);
  expect(testAdapter.case.mock.calls.map(([, condition]) => condition)).toEqual([true, true, true, false, false, false]);
  if (before.status !== 'ready-for-skeptic') throw new Error(before.reason);
  testAdapter.case.mockClear().mockResolvedValue(pass);
  expect(await verifyFix(testAdapter, before, skeptic, ['tests/test_related.py'])).toEqual({ status: 'confirmed', reason: skeptic.reason });
  expect(testAdapter.case.mock.calls.map(([, condition]) => condition)).toEqual([true, true, true, false, false, false]);
  expect(testAdapter.related).toHaveBeenCalledWith(['tests/test_related.py']);
});

it('never accepts a SETUP failure as proof, even after two matching failures', async () => {
  const testAdapter = adapter();
  testAdapter.case.mockResolvedValueOnce(mismatch).mockResolvedValueOnce(mismatch).mockResolvedValue({ kind: 'setup' });
  expect(await prove(testAdapter, plan, prediction)).toMatchObject({ status: 'dropped', reason: expect.stringMatching(/^SETUP:/) });
  expect(testAdapter.case).toHaveBeenCalledTimes(3);
  expect(testAdapter.related).not.toHaveBeenCalled();
});

it.each([
  { ...mismatch, line: 3 }, { ...mismatch, observed: 1 }, { ...mismatch, expected: 41 },
  { kind: 'invalid', reason: 'failed to collect' },
] as const)('rejects a wrong line, wrong values or missing observation (%j)', async (observation) => {
  const testAdapter = adapter();
  testAdapter.case.mockResolvedValue(observation);
  expect(await prove(testAdapter, plan, prediction)).toMatchObject({ status: 'dropped' });
});

it('rejects a passing control that did not use the same setup', async () => {
  const testAdapter = adapter();
  testAdapter.case.mockImplementation(async (_node, condition) => condition ? mismatch : { ...pass, setup: 'different' });
  expect(await prove(testAdapter, plan, prediction)).toMatchObject({ status: 'dropped', reason: expect.stringContaining('same setup') });
});

it('requires the Skeptic evidence, unchanged test bytes, and passing related tests', async () => {
  const testAdapter = adapter();
  const before = await prove(testAdapter, plan, prediction);
  if (before.status !== 'ready-for-skeptic') throw new Error(before.reason);
  testAdapter.case.mockClear().mockResolvedValue(pass);
  expect(await verifyFix(testAdapter, before, { verdict: 'unsure', reason: 'unclear' }, ['tests/test_related.py'])).toEqual({ status: 'needs_you', reason: 'unclear' });
  expect(await verifyFix(testAdapter, before, { ...skeptic, reference: '' }, ['tests/test_related.py'])).toMatchObject({ status: 'dropped' });
  expect(testAdapter.case).not.toHaveBeenCalled();
  testAdapter.related.mockResolvedValue(false);
  expect(await verifyFix(testAdapter, before, skeptic, ['tests/test_related.py'])).toEqual({ status: 'dropped', reason: 'Related tests failed.' });
  writeFileSync(test, 'different');
  expect(await verifyFix(testAdapter, before, skeptic, ['tests/test_related.py'])).toEqual({ status: 'dropped', reason: 'The fix changed the test file.' });
});

it('rejects multiple PROOF markers before Docker runs', async () => {
  const testAdapter = adapter();
  writeFileSync(test, 'proof(0, 42) # PROOF\nproof(1, 42) # PROOF\n');
  expect(await prove(testAdapter, plan, prediction)).toMatchObject({ status: 'dropped' });
  expect(testAdapter.case).not.toHaveBeenCalled();
});
