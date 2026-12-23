import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { SubagentRunInput } from '@future-agi/omega-core';
import { Budget } from '../src/budget/budget.js';
import { localCommand } from '../src/local-command.js';
import { createTirionWorker } from '../src/workers/tirion.js';

let base: string;
let root: string;
let budget: Budget;
const guard = 'tests/test_guard.py';
const product = 'mealie/example.py';
const reply = (cost = 24_000) => JSON.stringify({
  session_id: 'session_1', exit_classification: 'success', final_text: 'Not trusted as a diff',
  usage: { turn: { estimated_usd_micros: cost } },
});

async function git(cwd: string, ...args: string[]) {
  const result = await localCommand('git', args, { cwd, timeout: 10_000 });
  expect(result.exitCode, result.stderr).toBe(0);
}

beforeEach(async () => {
  base = mkdtempSync(join(tmpdir(), 'deja tirion tests '));
  const repo = join(base, 'repo');
  root = join(base, 'linked worktree');
  mkdirSync(repo);
  mkdirSync(join(repo, 'mealie'));
  writeFileSync(join(repo, product), 'original\n');
  await git(repo, 'init', '--quiet');
  await git(repo, 'add', '--', product);
  await git(repo, '-c', 'user.name=Deja test', '-c', 'user.email=deja@example.invalid', 'commit', '--quiet', '-m', 'fixture');
  await git(repo, 'worktree', 'add', '--quiet', '--detach', root);
  mkdirSync(join(root, 'tests'));
  budget = Budget.open(join(base, 'budget.lock'));
});
afterEach(() => {
  budget.close();
  rmSync(base, { force: true, recursive: true });
});

it('passes literal arguments through the Omega runner interface and accounts for reported micros', async () => {
  const prompt = 'Create the guard (path has spaces); do not open other paths.';
  const launch = vi.fn(async (input: SubagentRunInput) => {
    expect(budget.summary().reservedMicros).toBe(2_000_000);
    expect(input.profile.args).toEqual([
      '--prompt', prompt, '--build-provider-profile', 'openai', '--build-base-model', 'gpt-6.2-sol',
      '--reasoning-effort', 'medium', '--max-model-requests', '40', '--prompt-permission-mode', 'fail-on-ask',
      '--format', 'result-json', '--timeout', '900', '--cd', root,
    ]);
    expect(input.profile.env).toMatchObject({ TIRION_ROUTING_ENABLED: 'false' });
    expect(input.profile.env).not.toHaveProperty('OPENAI_API_KEY');
    expect(input.timeoutMs).toBe(900_000);
    writeFileSync(join(root, guard), 'guard\n');
    return { exitCode: 0, status: 'succeeded', stdout: reply() } as const;
  });
  const run = createTirionWorker(budget, { launch });
  expect(await run({ worktree: root, agent: 'prover', bugId: 'bug', prompt, allowedFiles: [guard] })).toMatchObject({
    status: 'succeeded', changedFiles: [guard], sessionId: 'session_1',
  });
  expect(budget.summary()).toMatchObject({ spentMicros: 24_000, reservedMicros: 0 });
});

it('detects a modified pre-existing guard even when Tirion says it only fixed product code', async () => {
  writeFileSync(join(root, guard), 'guard\n');
  const launch = vi.fn(async () => {
    writeFileSync(join(root, product), 'product fix\n');
    writeFileSync(join(root, guard), 'changed guard\n');
    return { exitCode: 0, status: 'succeeded', stdout: reply() } as const;
  });
  const run = createTirionWorker(budget, { launch });
  expect(await run({ worktree: root, agent: 'fixer', bugId: 'bug', prompt: 'Fix product.', allowedFiles: [product] })).toMatchObject({
    status: 'scope-violation', changedFiles: [product, guard],
  });
  expect(budget.summary().spentMicros).toBe(24_000);
});

it('charges unknown connection-loss usage and blocks retries while the partial diff remains', async () => {
  const launch = vi.fn(async () => {
    writeFileSync(join(root, product), 'partial fix\n');
    return { exitCode: 75, status: 'failed', stdout: 'not JSON' } as const;
  });
  const run = createTirionWorker(budget, { launch });
  const request = { worktree: root, agent: 'fixer', bugId: 'bug', prompt: 'Fix product.', allowedFiles: [product] } as const;
  expect(await run(request)).toMatchObject({ status: 'reset-required', changedFiles: [product], exitCode: 75 });
  expect(await run(request)).toMatchObject({ status: 'reset-required' });
  expect(launch).toHaveBeenCalledOnce();
  expect(budget.summary().spentMicros).toBe(2_000_000);
});

it('rejects staging even when the modified file is allowed', async () => {
  const launch = vi.fn(async () => {
    writeFileSync(join(root, guard), 'guard\n');
    await git(root, 'add', '--', guard);
    return { exitCode: 0, status: 'succeeded', stdout: reply() } as const;
  });
  const run = createTirionWorker(budget, { launch });
  expect(await run({ worktree: root, agent: 'prover', bugId: 'bug', prompt: 'Add guard.', allowedFiles: [guard] })).toMatchObject({
    status: 'scope-violation', changedFiles: [guard],
  });
});

it('reports a decline only after checking that Tirion left the worktree unchanged', async () => {
  const response = { exitCode: 1, status: 'failed', stdout: JSON.stringify({
    exit_classification: 'failed', final_text: 'DECLINED: I cannot help with this.',
    usage: { turn: { estimated_usd_micros: 24_000 } },
  }) } as const;
  const launch = vi.fn(async () => response);
  const run = createTirionWorker(budget, { launch });
  const request = { worktree: root, agent: 'prover', bugId: 'bug', prompt: 'Add guard.', allowedFiles: [guard] } as const;
  expect(await run(request)).toMatchObject({ status: 'declined', changedFiles: [], reason: 'Tirion explicitly declined the task.' });
  launch.mockImplementationOnce(async () => {
    writeFileSync(join(root, product), 'not allowed\n');
    return response;
  });
  expect(await run(request)).toMatchObject({ status: 'scope-violation', changedFiles: [product] });
  expect(budget.summary().spentMicros).toBe(48_000);
});

it('does not invoke Tirion when the budget declines a reservation', async () => {
  const launch = vi.fn();
  const reservation = budget.reserve({ agent: 'prover', bugId: 'bug' });
  if (!reservation.allowed) throw new Error('Expected first reservation.');
  budget.settle(reservation.id, { outcome: 'success', usage: { source: 'tirion', estimatedUsdMicros: 3_000_000 } });
  const run = createTirionWorker(budget, { launch });
  expect(await run({ worktree: root, agent: 'fixer', bugId: 'bug', prompt: 'Fix product.', allowedFiles: [product] })).toMatchObject({
    status: 'blocked', decision: { reason: 'over budget' },
  });
  expect(launch).not.toHaveBeenCalled();
});
