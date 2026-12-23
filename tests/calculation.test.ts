import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it, vi } from 'vitest';
import { calculationId, classifyCalculation, readCalculations } from '../src/detectors/calculation.js';
import { checkCalculationBody, inspectCalculation } from '../src/detectors/calculation-ast.js';
import { readApprovedScope } from '../src/detectors/reviewed-functions.js';
import { localCommand } from '../src/local-command.js';
import { prove, verifyFix } from '../src/proof/runner.js';
import type { ProofAdapter } from '../src/proof/runner.js';
import { writeCalculationGuard } from '../src/workflow/calculation-guard.js';

const scope = await readCalculations('calculation-functions.json', await readApprovedScope('reviewed-functions.json'));
const representatives = [...new Map(Array.from(scope.functions.values(), (item) => [item.path, item])).values()];
const source = '012345678';

it('loads all approved calculation pairs and requires exact names and data-only claims', () => {
  expect(scope.functions.size).toBe(29);
  expect(representatives).toHaveLength(8);
  const item = scope.names.get('parse_fraction');
  if (!item) throw new Error('Missing fixture calculation.');
  const id = calculationId(item);
  const batch = [{ commit: source, title: 'Functional amount', date: '2026-10-01', before: '', after: '', changes: { [id]: { before: 'old', after: 'new' } } }];
  const candidate = { classification: 'functional', function: item.function, source, reason: 'Wrong recipe amount; checked the conversion.',
    proof: ['2/4'], control: ['1/2'], predictedWrong: 1, expected: 0.5 };
  expect(classifyCalculation(candidate, scope, batch, new Set([id]))).toMatchObject({ classification: 'functional' });
  for (const [input, reasonCode] of [
    [{ function: 'other' }, 'function-out-of-scope'], [{ proof: ['https://example.invalid'] }, 'data-unsafe'],
    [{ proof: ['1/2'] }, 'arguments-not-one-difference'], [{ expected: 1 }, 'results-identical'],
    [{ proof: { value: '3/4' } }, 'arguments-invalid'], [{ proof: ['1/2', '3/4'] }, 'arguments-arity'],
    [{ reason: 'x'.repeat(501) }, 'reason-too-long'], [{ reason: 'Result < expected' }, 'reason-format'],
    [{ reason: '  ' }, 'reason-missing'], [{ source: 'incorrect-id' }, 'source-invalid'], [{ expected: undefined }, 'result-missing'],
    [{ expected: { text: 'x'.repeat(601) } }, 'data-too-large'],
    [{ expected: Object.fromEntries(Array.from({ length: 8 }, (_, i) => [i, 'x'.repeat(500)])) }, 'data-too-large'],
    [{ classification: 'unlikely' }, 'classification-invalid'],
  ] as const) {
    expect(classifyCalculation({ ...candidate, ...input }, scope, batch, new Set([id]))).toMatchObject({ classification: 'unclear', reasonCode });
  }
  expect(classifyCalculation(candidate, scope, batch, new Set())).toEqual({ classification: 'unclear', reasonCode: 'function-unread' });
  expect(classifyCalculation({ ...candidate, reason: 'Reads another household’s secrets.' }, scope, batch, new Set([id]))).toEqual({ classification: 'security', reasonCode: 'security' });
});

it.each(representatives)('proves and controls a calculation from $path using one fixed template', async (calculation) => {
  const root = mkdtempSync(join(tmpdir(), 'deja fixed calculation '));
  try {
    mkdirSync(join(root, 'tests'));
    const control = calculation.exampleArgs;
    const proof = ['recipe input variant', ...control.slice(1)];
    const id = '0123456789abcdef';
    const guard = await writeCalculationGuard(root, { id, source, cause: 'wrong result', refutation: 'checked original', lesson: 'keep the right value',
      harm: 'wrong-result', calculation, proof, control, predictedWrong: ['wrong'], expected: ['right'] }, false);
    expect(guard.source).not.toContain('recipe input variant');
    const line = guard.source.split('\n').findIndex((text) => text.endsWith('# PROOF')) + 1;
    expect(line).toBeGreaterThan(0);
    const [file] = guard.plan.nodeId.split('::');
    expect(readFileSync(join(root, file ?? ''), 'utf8')).toBe(guard.source);
    let fixed = false;
    const inspect = vi.fn<ProofAdapter['case']>(async (_node, condition) => {
      const isBug = !fixed && Array.isArray(condition) && condition[0] === proof[0];
      return { kind: isBug ? 'proof' : 'pass', line, setup: 'build', observed: [isBug ? 'wrong' : 'right'], expected: ['right'] };
    });
    const adapter = { root, case: inspect, related: vi.fn(async () => true) };
    const result = await prove(adapter, guard.plan, join(root, 'prediction.json'));
    if (result.status !== 'ready-for-skeptic') throw new Error(result.reason);
    expect(inspect.mock.calls.map(([, arg]) => arg)).toEqual([proof, proof, proof, control, control, control]);
    fixed = true;
    expect(await verifyFix(adapter, result, { verdict: 'accepted', basis: 'past-fix', reference: source, reason: 'functional result' },
      [guard.plan.nodeId])).toMatchObject({ status: 'confirmed' });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('blocks file opening and socket creation during an actual Python call to a fake calculation', async () => {
  const root = mkdtempSync(join(tmpdir(), 'deja audit '));
  try {
    mkdirSync(join(root, 'tests'));
    const guard = await writeCalculationGuard(root, { id: '0123456789abcdef', source, cause: 'wrong result', refutation: 'checked original', lesson: 'unit fixture',
      harm: 'wrong-result', proof: ['ordinary'], control: ['ordinary'], predictedWrong: 1, expected: 2,
      calculation: { path: 'fixture.py', module: 'fixture_calculation', function: 'calculate', exampleArgs: ['ordinary'], instance: false, normalization: 'json' } }, false);
    const path = join(root, guard.plan.nodeId.split('::')[0] ?? '');
    const fixture = fileURLToPath(new URL('./fixtures/calculation-audit.py', import.meta.url));
    const result = await localCommand('python', ['-I', '-B', fixture, path], { timeout: 10_000 });
    expect(result.exitCode, result.stderr).toBe(0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('uses Python AST receipts for exact function bodies and does not execute edited Python', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'deja AST '));
  const path = 'mealie/calculation.py';
  const original = 'def quantity(x):\n    return len(x)\n\ndef other():\n    return 1\n';
  const git = async (...args: string[]) => {
    const value = await localCommand('git', args, { cwd, timeout: 10_000 });
    expect(value.exitCode, value.stderr).toBe(0);
    return value.stdout.trim();
  };
  try {
    mkdirSync(dirname(join(cwd, path)));
    writeFileSync(join(cwd, path), original);
    await git('init', '--quiet');
    await git('add', '--', path);
    await git('-c', 'user.name=Deja test', '-c', 'user.email=deja@example.invalid', 'commit', '--quiet', '-m', 'fixture');
    const commit = await git('rev-parse', 'HEAD');
    const key = `${path}:quantity`;
    expect(await inspectCalculation(cwd, 'source', commit, JSON.stringify([[path, 'quantity']]))).toEqual({ [key]: original.split('\n\n')[0] });
    for (const [source, allowed] of [
      [original.replace('len(x)', 'len(x) + 1'), true],
      [original.replace('len(x)', 'open(x)'), false],
      [original.replace('    return len(x)', '    import math\n    return len(x)'), false],
      [original.replace('len(x)', 'eval(x)'), false],
      [original.replace('len(x)', 'exec(x)'), false],
      [original.replace('len(x)', 'x.socket()'), false],
      [original.replace('len(x)', 'x.run()'), false],
      [original.replace('return 1', 'return 2'), false],
      [original.replace('quantity(x)', 'quantity(x=1)'), false],
      [original.replace('len(x)', 'broken('), false],
    ] as const) {
      writeFileSync(join(cwd, path), source);
      expect(await checkCalculationBody(cwd, path, 'quantity')).toBe(allowed);
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}, 20_000);
