import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ModelDeclined } from '../src/agents/decline.js';
import { parserFile, parserTest } from '../src/detectors/repeat.js';
import { readLedger } from '../src/ledger/ledger.js';
import { runOnce } from '../src/workflow/run-once.js';

const fake = vi.hoisted(() => ({ scout: vi.fn(), command: vi.fn(), batch: vi.fn(), tirion: vi.fn(), test: vi.fn() }));
vi.mock('../src/local-command.js', () => ({ localCommand: fake.command }));
vi.mock('../src/detectors/repeat.js', async (original) => ({
  ...await original<typeof import('../src/detectors/repeat.js')>(), takeBatch: fake.batch,
}));
vi.mock('../src/agents/repeat-agents.js', () => ({
  openAIProvider: vi.fn(), repeatAgents: () => ({ scout: fake.scout }),
}));
vi.mock('../src/proof/docker.js', () => ({
  dockerProofAdapter: (root: string) => ({ root, case: fake.test, related: fake.test }),
}));
vi.mock('../src/workers/tirion.js', () => ({ createTirionWorker: () => fake.tirion }));

const fix = { commit: '012345678', title: 'Note confidence', date: '2026-10-01', before: 'before', after: 'after' };
let cwd: string;
beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'deja run once '));
  vi.resetAllMocks();
  writeFileSync(join(cwd, 'reviewed-functions.json'), JSON.stringify({ ownerApproved: true, files: [{ path: parserFile, functions: ['NLPParser._extract_note'] }] }));
  writeFileSync(join(cwd, '.env'), 'OPENAI_API_KEY=fixture\n');
  writeFileSync(join(cwd, 'deja.config.json'), JSON.stringify({ target: { path: 'fixture', startCommit: '012345678', fork: 'owner/fixture' } }));
  writeFileSync(join(cwd, 'fixes.allowlist.json'), JSON.stringify({ fixes: [fix] }));
  fake.batch.mockResolvedValue([fix]);
  fake.command.mockImplementation(async (program: string, args: string[]) => {
    if (program === 'git' && args[0] === 'rev-parse') return { exitCode: 0, stdout: '012345678'.padEnd(40, '0') };
    if (program === 'git' && args[0] === 'remote') return { exitCode: 0, stdout: 'https://github.com/owner/fixture.git\n' };
    if (program === 'git' && args[0] === 'worktree' && args[3]) {
      const root = args[3];
      mkdirSync(dirname(join(root, parserFile)), { recursive: true });
      mkdirSync(dirname(join(root, parserTest)), { recursive: true });
      writeFileSync(join(root, parserFile), 'class NLPParser(ABCIngredientParser):\n    def _extract_note(self):\n        return 0\n    def parse(self):\n        note = self._extract_note()\n');
      writeFileSync(join(root, parserTest), '    assert parsed.confidence == 0\n');
      return { exitCode: 0 };
    }
    if (program === 'docker' && args[1] === 'inspect') return { exitCode: 0 };
    throw new Error('Unexpected local command.');
  });
});
afterEach(() => rmSync(cwd, { recursive: true, force: true }));

const ledger = () => readLedger(join(cwd, 'runs', 'repeat-trial.lock'));

it('closes a declined bounded run and skips proof without reporting a failure', async () => {
  const out = vi.fn();
  fake.scout.mockRejectedValueOnce(new ModelDeclined());
  expect(await runOnce(cwd, out)).toBe(0);
  expect(out).toHaveBeenCalledWith(expect.stringContaining('result | skipped: Model explicitly declined the task.'));
  expect(ledger()).toContainEqual(expect.objectContaining({ kind: 'repeat.result', data: expect.objectContaining({ status: 'skipped', micros: 0 }) }));
  expect(fake.tirion).not.toHaveBeenCalled();
  expect(fake.test).not.toHaveBeenCalled();
});

it('does not start workers if the reviewed batch is empty', async () => {
  fake.batch.mockResolvedValueOnce([]);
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
