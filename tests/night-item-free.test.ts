import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Budget } from '../src/budget/budget.js';
import { calculationId } from '../src/detectors/calculation.js';
import type { Calculation } from '../src/detectors/calculation.js';
import type { Suspect } from '../src/detectors/repeat.js';
import { forkPublisher } from '../src/gate/fork.js';
import { nightBase, sonarGate } from '../src/gate/sonar.js';
import type { PullHead } from '../src/gate/sonar.js';
import { Ledger } from '../src/ledger/ledger.js';
import type { LocalCommand } from '../src/local-command.js';
import { dockerProofAdapter } from '../src/proof/docker.js';
import type { SkepticFinding } from '../src/proof/runner.js';
import { createTirionWorker } from '../src/workers/tirion.js';
import { nightFree } from '../src/workflow/night-free.js';
import { nightExecutor } from '../src/workflow/night-item.js';
import type { NightItem } from '../src/workflow/night-queue.js';
import { nightLedger } from '../src/workflow/night-report.js';
import { promiseSources } from '../src/workflow/night-sources.js';
import { runRepeatFlow } from '../src/workflow/repeat-flow.js';

vi.mock('../src/workers/tirion.js', () => ({ createTirionWorker: vi.fn() }));
vi.mock('../src/gate/fork.js', () => ({ forkPublisher: vi.fn() }));
vi.mock('../src/gate/sonar.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/gate/sonar.js')>(), sonarGate: vi.fn(),
}));
vi.mock('../src/proof/docker.js', () => ({ dockerProofAdapter: vi.fn() }));
vi.mock('../src/workflow/night-sources.js', () => ({ promiseSources: vi.fn() }));
vi.mock('../src/workflow/repeat-flow.js', () => ({ runRepeatFlow: vi.fn() }));

const calculation: Calculation = {
  path: 'mealie/recipe.py', module: 'mealie.recipe', function: 'normalize',
  exampleArgs: ['soup'], instance: false, normalization: 'json',
};
const key = calculationId(calculation);
const commit = 'a'.repeat(40);
const latest = 'b'.repeat(40);
const fork = 'example/recipes';
const item: NightItem = { id: '0123456789abcdef', calculation, question: 'promise', round: 1 };
const runId = 'fixture-run';
const flowId = `${runId}-${item.id}`;
const suspectId = 'fedcba9876543210';
const guard = `tests/test_deja_calculation_${suspectId}.py`;
const pull: PullHead = { fork, number: 7, branch: `deja-fix-${suspectId}`, base: nightBase, sha: 'c'.repeat(40) };
const verdict = { status: 'passed', analysisId: 'fixture-analysis' } as const;
const commandResult = (stdout = '', exitCode = 0) => ({ stdout, stderr: '', exitCode });

let cwd: string;
let ledger: Ledger;
let budget: Budget;

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(createTirionWorker).mockReturnValue(vi.fn().mockRejectedValue(new Error('Unexpected fixer call')));
  cwd = mkdtempSync(join(tmpdir(), 'deja-item-free-'));
  mkdirSync(join(cwd, 'runs'));
  ledger = Ledger.open(nightLedger(cwd, 'trial'));
  budget = Budget.fromLedger(ledger);
});

afterEach(() => {
  try { budget.close(); }
  finally { rmSync(cwd, { recursive: true, force: true }); }
});

function receipts(kind: string) {
  return ledger.read().filter((entry) => entry.kind === kind).map(({ data }) => data);
}

function target(command: LocalCommand) {
  return {
    command, repo: join(cwd, 'source'), fork, commit, env: {}, key: 'unused-test-key',
    scope: { digest: 'fixture', has: (path: string, name: string) => path === calculation.path && name === calculation.function },
    calculations: { digest: 'fixture', functions: new Map([[key, calculation]]), names: new Map([[calculation.function, calculation]]) },
    current: { [key]: 'def normalize(value):\n    return value' },
  };
}

function executorOptions(command: LocalCommand) {
  return { ...target(command), cwd, runId, deadline: Date.now() + 60_000, mergeAllowed: false, ledger, budget,
    history: [], agents: { scout: vi.fn(), calculationScout: vi.fn(), nightScout: vi.fn(), skeptic: vi.fn() }, progress: vi.fn() };
}

function fakeAdapter() {
  const adapter = {
    case: vi.fn(), related: vi.fn<(targets: readonly string[]) => Promise<boolean>>(),
    coverage: vi.fn<(path: string) => Promise<boolean>>().mockResolvedValue(true),
    fullSuite: vi.fn<() => Promise<boolean>>().mockResolvedValue(true),
  };
  vi.mocked(dockerProofAdapter).mockImplementation(async (root) => ({ root, ...adapter }));
  return adapter;
}

function recordVerified(invocation: string) {
  // The repeat-flow boundary returns a status but hands off the actual proof through the ledger.
  const chosen = { id: suspectId, source: 'declared-contract', cause: 'Returns untrimmed text', lesson: 'Trim text',
    refutation: 'Contract requires trimmed text', harm: 'wrong-result', calculation: { ...calculation },
    proof: [' soup '], control: ['soup'], predictedWrong: ' soup ', expected: 'soup' } satisfies Suspect;
  const review = { verdict: 'accepted', basis: 'pr-claim', reference: 'Always trim surrounding spaces.',
    reason: 'The result contradicts the declared contract.' } satisfies SkepticFinding;
  const before = { status: 'ready-for-skeptic', line: 8, hash: 'fixture', setup: 'normalize',
    plan: { nodeId: `${guard}::test_deja_calculation`, proof: chosen.proof, control: chosen.control,
      predictedWrong: chosen.predictedWrong, expected: chosen.expected } };
  ledger.append('repeat.stage', { runId: flowId, invocation, stage: 'fix', status: 'fixed', state: { chosen, before, review } });
}

function fakeGate() {
  const publish = vi.fn().mockResolvedValue(pull);
  const merge = vi.fn().mockResolvedValue(undefined);
  const scan = vi.fn().mockResolvedValue(verdict);
  vi.mocked(forkPublisher).mockReturnValue({ publish, merge });
  vi.mocked(sonarGate).mockReturnValue(scan);
  return { publish, merge, scan };
}

describe('nightExecutor', () => {
  it('records unavailable Promise evidence and stops without a contract or paid work', async () => {
    const command = vi.fn<LocalCommand>();
    const options = { ...executorOptions(command), current: { [key]: '    return value' } };
    vi.mocked(promiseSources).mockRejectedValue(new Error('Fixture evidence unavailable'));

    await expect(nightExecutor(options)(item, false)).resolves.toEqual({
      status: 'needs_you', reason: 'No exact functional contract available.',
    });
    expect(promiseSources).toHaveBeenCalledWith(options.repo, fork, commit, calculation, command);
    expect(receipts('night.source-error')).toEqual([
      { id: item.id, reason: 'Complete Promise PR or test evidence was unavailable.' },
    ]);
    expect(command).not.toHaveBeenCalled();
    expect(dockerProofAdapter).not.toHaveBeenCalled();
    expect(runRepeatFlow).not.toHaveBeenCalled();
    expect(forkPublisher).not.toHaveBeenCalled();
  });

  it('skips a missing pinned function and finishes a Repeat item without reviewed history', async () => {
    const command = vi.fn<LocalCommand>();
    const options = executorOptions(command);
    await expect(nightExecutor({ ...options, current: {} })(item, false)).resolves.toMatchObject({ status: 'skipped' });
    await expect(nightExecutor(options)({ ...item, question: 'repeat' }, false)).resolves.toMatchObject({ status: 'no-suspect' });
    expect(promiseSources).not.toHaveBeenCalled();
    expect(command).not.toHaveBeenCalled();
    expect(runRepeatFlow).not.toHaveBeenCalled();
  });

  it('publishes a freshly verified receipt and gates the exact head without merging in a trial', async () => {
    const command = vi.fn<LocalCommand>().mockResolvedValue(commandResult());
    const options = executorOptions(command);
    const adapter = fakeAdapter();
    const { publish, scan, merge } = fakeGate();
    vi.mocked(promiseSources).mockResolvedValue([]);
    vi.mocked(runRepeatFlow).mockImplementation(async ({ invocation }) => {
      if (!invocation) throw new Error('Expected a worktree invocation');
      expect(receipts('night.worktree')).toMatchObject([{ runId: flowId, invocation }]);
      expect(publish).not.toHaveBeenCalled();
      recordVerified(invocation);
      return { status: 'fixed', reason: 'Fixture verification passed', blocked: 0, id: suspectId, pending: [] };
    });

    await expect(nightExecutor(options)(item, false)).resolves.toMatchObject({ status: 'gated', pr: pull.number });
    const root = vi.mocked(dockerProofAdapter).mock.calls[0]?.[0];
    expect(root).toEqual(expect.any(String));
    expect(command).toHaveBeenCalledExactlyOnceWith('git', ['worktree', 'add', '--detach', root, commit], { cwd: options.repo, timeout: 30_000 });
    expect(runRepeatFlow).toHaveBeenCalledWith(expect.objectContaining({ runId: flowId, resume: false }));
    expect(forkPublisher).toHaveBeenCalledWith({ root, fork, product: calculation.path, guard, id: suspectId }, command, options.deadline);
    expect(publish).toHaveBeenCalledExactlyOnceWith(false);
    expect(adapter.coverage).toHaveBeenCalledExactlyOnceWith(guard);
    expect(adapter.coverage).toHaveBeenCalledBefore(scan);
    expect(scan).toHaveBeenCalledExactlyOnceWith(root, pull, options.deadline);
    expect(receipts('gate.scan')).toEqual([{ key: item.id, sha: pull.sha, verdict }]);
    expect(merge).not.toHaveBeenCalled();
  });

  it.each([true, false])('reuses a durable verified worktree on resume (coverage passes: %s)', async (coveragePassed) => {
    const command = vi.fn<LocalCommand>();
    const options = { ...executorOptions(command), current: {}, mergeAllowed: true };
    const root = join(cwd, 'worktrees', 'saved');
    ledger.append('night.worktree', { runId: flowId, invocation: 'prior-attempt', root: join(cwd, 'worktrees', 'other') });
    ledger.append('night.worktree', { runId: flowId, invocation: 'verified-attempt', root });
    recordVerified('verified-attempt');
    const adapter = fakeAdapter();
    adapter.coverage.mockResolvedValue(coveragePassed);
    const { publish, scan, merge } = fakeGate();

    await expect(nightExecutor(options)(item, true)).resolves.toMatchObject({
      status: coveragePassed ? 'merged' : 'gate-unavailable', pr: pull.number,
    });
    expect(command).not.toHaveBeenCalled();
    expect(promiseSources).not.toHaveBeenCalled();
    expect(runRepeatFlow).not.toHaveBeenCalled();
    expect(dockerProofAdapter).toHaveBeenCalledExactlyOnceWith(root, command);
    expect(publish).toHaveBeenCalledExactlyOnceWith(false);
    if (coveragePassed) {
      expect(scan).toHaveBeenCalledExactlyOnceWith(root, pull, options.deadline);
      expect(scan).toHaveBeenCalledBefore(merge);
      expect(merge).toHaveBeenCalledExactlyOnceWith(pull);
    } else {
      expect(scan).not.toHaveBeenCalled();
      expect(merge).not.toHaveBeenCalled();
    }
  });
});

function freeCommand(listed: ReturnType<typeof commandResult>, removeExit = 0) {
  return vi.fn<LocalCommand>(async (program, args) => {
    if (program === 'git') {
      if (args[0] === 'fetch') return commandResult();
      if (args[0] === 'rev-parse') return commandResult(`${latest}\n`);
      if (args[0] === 'worktree' && args[1] === 'add') return commandResult();
      if (args[0] === 'ls-tree') return listed;
      if (args[0] === 'worktree' && args[1] === 'remove') return commandResult('', removeExit);
    }
    throw new Error(`Unexpected fixture command: ${program} ${args.join(' ')}`);
  });
}

describe('nightFree', () => {
  it('reruns only latest-head guards, reports variable outcomes and a failed full suite, then avoids repeating that head', async () => {
    const other = 'tests/test_deja_calculation_1111111111111111.py';
    const command = freeCommand(commandResult(`${guard}\r\n${other}\r\ntests/test_unrelated.py\r\n`));
    const options = target(command);
    const adapter = fakeAdapter();
    adapter.related.mockResolvedValueOnce(true).mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true).mockResolvedValueOnce(false)
      .mockResolvedValueOnce(false).mockResolvedValueOnce(false);
    adapter.fullSuite.mockResolvedValue(false);
    ledger.append('gate.published', { pull: { ...pull } });
    ledger.append('gate.scan', { sha: pull.sha, verdict });
    const free = nightFree(cwd, 'trial', options, ledger, budget, vi.fn());

    await free();
    const root = vi.mocked(dockerProofAdapter).mock.calls[0]?.[0];
    expect(root).toEqual(expect.any(String));
    expect(command.mock.calls.map(([program, args]) => [program, args])).toEqual([
      ['git', ['fetch', '--no-tags', '--no-recurse-submodules', '--refmap=', `https://github.com/${fork}`, `refs/heads/${nightBase}`]],
      ['git', ['rev-parse', '--verify', 'FETCH_HEAD^{commit}']],
      ['git', ['worktree', 'add', '--detach', root, latest]],
      ['git', ['ls-tree', '-r', '--name-only', 'HEAD', '--', 'tests']],
      ['git', ['worktree', 'remove', root]],
    ]);
    expect(command.mock.calls.map(([, , { cwd: directory }]) => directory)).toEqual([options.repo, options.repo, options.repo, root, options.repo]);
    expect(adapter.related.mock.calls).toEqual([guard, other, guard, guard, other, other].map((path) => [[path]]));
    expect(adapter.fullSuite).toHaveBeenCalledOnce();
    expect(receipts('night.free')).toEqual([
      { task: 'check-sonar', status: 'checked', reason: '1 scan verdict(s) for 1 published head receipt(s); no merge without a passing exact-head result.' },
      { task: 'rerun-guards', status: 'failed', reason: '2 guard(s) checked.', commit: latest },
      { task: 'check-flakes', status: 'variable', reason: guard, commit: latest },
      { task: 'full-suite', status: 'failed', reason: 'Offline pytest failed or did not complete.', commit: latest },
      { task: 'rebuild-report', status: 'done', reason: 'Rebuilt the report from the isolated ledger.' },
    ]);

    await free();
    expect(command.mock.calls.slice(5).map(([, args]) => args[0])).toEqual(['fetch', 'rev-parse']);
    expect(dockerProofAdapter).toHaveBeenCalledOnce();
    expect(adapter.fullSuite).toHaveBeenCalledOnce();
    expect(receipts('night.free').slice(-2)).toMatchObject([
      { task: 'check-sonar', status: 'checked' }, { task: 'rebuild-report', status: 'done' },
    ]);
  });

  it('runs the full suite without guards and does not account skipped checks as work', async () => {
    const command = freeCommand(commandResult('tests/test_unrelated.py\n'));
    const adapter = fakeAdapter();
    await nightFree(cwd, 'trial', target(command), ledger, budget, vi.fn())();

    expect(adapter.related).not.toHaveBeenCalled();
    expect(adapter.fullSuite).toHaveBeenCalledOnce();
    expect(receipts('night.free').slice(1, 4)).toMatchObject([
      { task: 'rerun-guards', status: 'not-run', commit: latest },
      { task: 'check-flakes', status: 'not-run', commit: latest },
      { task: 'full-suite', status: 'passed', commit: latest },
    ]);
    expect(receipts('budget.free-work')).toEqual([{ task: 'check-sonar' }, { task: 'full-suite' }, { task: 'rebuild-report' }]);
  });

  it('logs enumeration and cleanup failures and still rebuilds the report', async () => {
    const command = freeCommand(commandResult('', 1), 1);
    const options = target(command);
    const adapter = fakeAdapter();
    const log = vi.fn();
    await nightFree(cwd, 'trial', options, ledger, budget, log)();

    const root = vi.mocked(dockerProofAdapter).mock.calls[0]?.[0];
    expect(command).toHaveBeenLastCalledWith('git', ['worktree', 'remove', root], { cwd: options.repo, timeout: 30_000 });
    expect(adapter.related).not.toHaveBeenCalled();
    expect(adapter.fullSuite).not.toHaveBeenCalled();
    expect(receipts('night.source-error')).toEqual([{ reason: 'Could not enumerate merged guards.' }]);
    expect(receipts('night.free')).toMatchObject([
      { task: 'check-sonar', status: 'checked' }, { task: 'rebuild-report', status: 'done' },
    ]);
    expect(log).toHaveBeenCalledWith(expect.stringContaining(`left detached worktree at ${root}`));
    expect(log).toHaveBeenCalledWith(expect.stringContaining('could not complete latest-head validation'));
    expect(readFileSync(join(cwd, 'runs', 'night-trial.report.md'), 'utf8')).toContain('Could not enumerate merged guards.');
  });
});
