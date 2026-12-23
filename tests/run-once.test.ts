import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ModelDeclined } from '../src/agents/decline.js';
import { BudgetDenied } from '../src/budget/denied.js';
import { readLedger } from '../src/ledger/ledger.js';
import { runOnce } from '../src/workflow/run-once.js';

const fake = vi.hoisted(() => ({ scout: vi.fn(), command: vi.fn(), batch: vi.fn(), tirion: vi.fn(), test: vi.fn() }));
vi.mock('../src/local-command.js', () => ({ localCommand: fake.command }));
vi.mock('../src/detectors/calculation.js', async (original) => ({
  ...await original<typeof import('../src/detectors/calculation.js')>(), takeCalculationBatch: fake.batch,
}));
vi.mock('../src/detectors/calculation-ast.js', () => ({
  inspectCalculation: async () => ({ [id]: 'def parse_fraction(x): return 0' }), checkCalculationBody: async () => true,
}));
vi.mock('../src/agents/repeat-agents.js', () => ({
  openAIProvider: vi.fn(), repeatAgents: () => ({ calculationScout: fake.scout,
    skeptic: async (suspect: { source: string }) => ({ verdict: 'accepted', basis: 'past-fix', reference: suspect.source, reason: 'Checked the reviewed fix.' }),
  }),
}));
vi.mock('../src/proof/docker.js', () => ({
  dockerProofAdapter: (root: string) => ({ root, case: (node: string, args: unknown) => fake.test(root, node, args), related: vi.fn() }),
}));
vi.mock('../src/workers/tirion.js', () => ({ createTirionWorker: () => fake.tirion }));

const path = 'mealie/services/parser_services/brute/process.py';
const name = 'parse_fraction';
const id = `${path}:${name}`;
const fix = { commit: '012345678', title: 'Recipe fraction', date: '2026-10-01', before: '', after: '', changes: { [id]: { before: 'old', after: 'new' } } };
let cwd: string;
beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'deja run once '));
  vi.resetAllMocks();
  writeFileSync(join(cwd, 'reviewed-functions.json'), JSON.stringify({ ownerApproved: true, files: [{ path, functions: [name] }] }));
  writeFileSync(join(cwd, 'calculation-functions.json'), JSON.stringify({ functions: [{ path, module: path.slice(0, -3).replaceAll('/', '.'), function: name, exampleArgs: ['1/2'] }] }));
  writeFileSync(join(cwd, '.env'), 'OPENAI_API_KEY=fixture\n');
  writeFileSync(join(cwd, 'deja.config.json'), JSON.stringify({ target: { path: 'fixture', startCommit: '012345678', fork: 'owner/fixture' } }));
  writeFileSync(join(cwd, 'fixes.allowlist.json'), JSON.stringify({ fixes: [fix] }));
  fake.batch.mockResolvedValueOnce([fix]).mockResolvedValue([]);
  fake.command.mockImplementation(async (program: string, args: string[]) => {
    if (program === 'git' && args[0] === 'rev-parse') return { exitCode: 0, stdout: '012345678'.padEnd(40, '0') };
    if (program === 'git' && args[0] === 'remote') return { exitCode: 0, stdout: 'https://github.com/owner/fixture.git\n' };
    if (program === 'git' && args[0] === 'worktree' && args[3]) {
      const root = args[3];
      mkdirSync(join(root, 'tests'), { recursive: true });
      return { exitCode: 0 };
    }
    if (program === 'docker' && args[1] === 'inspect') return { exitCode: 0 };
    throw new Error('Unexpected local command.');
  });
});
afterEach(() => rmSync(cwd, { recursive: true, force: true }));

const ledger = () => readLedger(join(cwd, 'runs', 'repeat-calculation.lock'));

it('closes a declined bounded run and skips proof without reporting a failure', async () => {
  const out = vi.fn();
  fake.scout.mockRejectedValueOnce(new ModelDeclined());
  expect(await runOnce(cwd, out)).toBe(0);
  expect(out).toHaveBeenCalledWith(expect.stringContaining('result | skipped: Model explicitly declined the task.'));
  expect(ledger()).toContainEqual(expect.objectContaining({ kind: 'repeat.result', data: expect.objectContaining({ status: 'skipped', micros: 0 }) }));
  expect(fake.tirion).not.toHaveBeenCalled();
  expect(fake.test).not.toHaveBeenCalled();
});

it('continues through ranked suspects after declines, then scans the next batch', async () => {
  const fixes = [fix, { ...fix, commit: '012345679' }];
  const later = { ...fix, commit: '01234567a' };
  fake.batch.mockReset().mockResolvedValueOnce(fixes).mockResolvedValueOnce([later]).mockResolvedValue([]);
  const functionReads = new Set([id]);
  fake.scout.mockResolvedValueOnce({ functionReads, fixReads: new Set(fixes.map(({ commit }) => commit)), suspects: fixes.map(({ commit }, i) => ({
    classification: 'functional', source: commit, function: name, reason: `Wrong recipe amount, after refuting case ${i}.`,
    proof: ['2/4'], control: ['1/2'], predictedWrong: 0, expected: 0.5,
  })) }).mockResolvedValueOnce({ functionReads, fixReads: new Set([later.commit]), suspects: [] });
  fake.test.mockImplementation(async (root: string, node: string, args: string[]) => {
    const file = node.split('::')[0] ?? '';
    const line = readFileSync(join(root, file), 'utf8').split('\n').findIndex((text) => text.endsWith('# PROOF')) + 1;
    const bug = args[0] === '2/4';
    return { kind: bug ? 'proof' : 'pass', line, setup: 'build', observed: bug ? 0 : 0.5, expected: 0.5 };
  });
  fake.tirion.mockResolvedValue({ status: 'declined', reason: 'Tirion explicitly declined the task.' });
  expect(await runOnce(cwd, vi.fn())).toBe(0);
  expect(fake.scout.mock.calls.map(([batch]) => batch)).toEqual([fixes, [later]]);
  expect(fake.tirion).toHaveBeenCalledTimes(2);
  expect(fake.tirion.mock.calls.map(([request]) => request.agent)).toEqual(['fixer', 'fixer']);
  expect(fake.test).toHaveBeenCalledTimes(12);
  const roundResults = ledger().filter(({ kind }) => kind === 'repeat.round-result');
  expect(roundResults.map(({ data }) => data)).toEqual([
    expect.objectContaining({ round: 0, result: expect.objectContaining({ status: 'skipped', pending: [expect.objectContaining({ source: fixes[1]?.commit })] }) }),
    expect.objectContaining({ round: 1, result: expect.objectContaining({ status: 'skipped', pending: [] }) }),
    expect.objectContaining({ round: 2, result: expect.objectContaining({ status: 'no-suspect' }) }),
  ]);
  expect(new Set(fake.tirion.mock.calls.map(([request]) => request.worktree)).size).toBe(2);
});

it('stops rather than fetching another batch when paid work is blocked', async () => {
  fake.scout.mockRejectedValueOnce(new BudgetDenied({ allowed: false, reason: 'absolute-ceiling', next: 'free-work' }));
  const out = vi.fn();
  expect(await runOnce(cwd, out)).toBe(0);
  expect(out).toHaveBeenCalledWith(expect.stringContaining('result | budget-blocked: Budget denied paid work: absolute-ceiling.'));
  expect(fake.batch).toHaveBeenCalledOnce();
});

it('does not start workers if the reviewed batch is empty', async () => {
  fake.batch.mockReset().mockResolvedValue([]);
  expect(await runOnce(cwd, vi.fn())).toBe(0);
  expect(ledger()).toContainEqual(expect.objectContaining({ kind: 'repeat.result', data: expect.objectContaining({ status: 'no-suspect' }) }));
  expect(fake.scout).not.toHaveBeenCalled();
});

it.each([false, 'true'])('refuses startup without explicit boolean owner approval: %s', async (ownerApproved) => {
  const out = vi.fn();
  writeFileSync(join(cwd, 'reviewed-functions.json'), JSON.stringify({ ownerApproved }));
  expect(await runOnce(cwd, out)).toBe(1);
  expect(out).toHaveBeenCalledWith(expect.stringContaining('requires ownerApproved: true'));
  expect(fake.command).not.toHaveBeenCalled();
  expect(fake.scout).not.toHaveBeenCalled();
});

it('reports missing local configuration as a failed run without contacting a worker', async () => {
  const out = vi.fn();
  rmSync(join(cwd, '.env'));
  expect(await runOnce(cwd, out)).toBe(1);
  expect(out).toHaveBeenCalledWith(expect.stringContaining('result | failed: A required local file is missing'));
  expect(fake.command).not.toHaveBeenCalled();
  expect(fake.scout).not.toHaveBeenCalled();
});
