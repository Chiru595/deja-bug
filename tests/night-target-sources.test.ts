import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { readCalculations } from '../src/detectors/calculation.js';
import { readApprovedScope } from '../src/detectors/reviewed-functions.js';
import { Ledger } from '../src/ledger/ledger.js';
import type { LocalCommand } from '../src/local-command.js';
import { nightHistory, promiseSources } from '../src/workflow/night-sources.js';
import { boundedCommand, fetchNightHead, nightTarget } from '../src/workflow/night-target.js';

const fork = 'owner/mealie';
const sha = 'a'.repeat(40);
const url = `https://github.com/${fork}`;
const scope = await readCalculations('calculation-functions.json', await readApprovedScope('reviewed-functions.json'));
const [key, calculation] = [...scope.functions.entries()][0]!;
const current = { [key]: 'def reviewed(value):\n    return value' };
const ok = (stdout = '') => ({ exitCode: 0, stdout, stderr: '' });
const fail = (stderr = '') => ({ exitCode: 1, stdout: '', stderr });

it('pins the one fork branch without updating other refs, and validates the returned commit', async () => {
  const command = vi.fn<LocalCommand>().mockResolvedValueOnce(ok()).mockResolvedValueOnce(ok(`${sha}\n`));
  expect(await fetchNightHead('checkout', fork, command)).toBe(sha);
  expect(command.mock.calls[0]).toEqual(['git', ['fetch', '--no-tags', '--no-recurse-submodules', '--refmap=', url, 'refs/heads/dejabug-night'],
    expect.objectContaining({ cwd: 'checkout', env: expect.objectContaining({ GIT_TERMINAL_PROMPT: '0' }) })]);
  command.mockResolvedValueOnce(fail());
  await expect(fetchNightHead('checkout', fork, command)).rejects.toThrow('Could not fetch owner/mealie:dejabug-night');
  command.mockResolvedValueOnce(ok()).mockResolvedValueOnce(ok('bad revision'));
  await expect(fetchNightHead('checkout', fork, command)).rejects.toThrow('Could not identify');
});

it('bounds potentially slow work, but still lets Docker clean up a timed-out container', async () => {
  const command = vi.fn<LocalCommand>().mockResolvedValue(ok());
  const live = boundedCommand(command, Date.now() + 20_000);
  await live('git', ['status'], { timeout: 50_000 });
  expect(command.mock.calls[0]?.[2].timeout).toBeLessThanOrEqual(20_000);
  const expired = boundedCommand(command, 0);
  expect(await expired('git', ['status'], { timeout: 10 })).toMatchObject({ exitCode: null });
  expect(command).toHaveBeenCalledTimes(1);
  await expired('docker', ['rm', '-f', 'owned-container'], { timeout: 10 });
  expect(command).toHaveBeenLastCalledWith('docker', ['rm', '-f', 'owned-container'], { timeout: 10 });
});

it('verifies target identity, pinned sources, approval and Docker availability before paid work', async () => {
  const root = await mkdtemp(join(tmpdir(), 'night-target-'));
  const settings = (owner = fork, branch = 'dejabug-night') => ({ target: { fork: owner, branch, path: 'checkout' } });
  const configure = (owner?: string, branch?: string) => writeFile(join(root, 'deja.config.json'), JSON.stringify(settings(owner, branch)));
  try {
    await configure();
    await Promise.all(['calculation-functions.json', 'reviewed-functions.json'].map((name) => copyFile(name, join(root, name))));
    const command = vi.fn<LocalCommand>(async (file, args) => {
      if (file === 'git' && args[0] === 'remote') return ok(`${url}.git\n`);
      if (file === 'git' && args[0] === 'fetch') return ok();
      if (file === 'git' && args[0] === 'rev-parse') return ok(sha);
      if (file === 'python') return ok(JSON.stringify(current));
      if (file === 'docker') return ok('image');
      throw new Error(`Unexpected command: ${file}`);
    });
    const deadline = Date.now() + 20_000;
    await writeFile(join(root, '.env'), 'OPENAI_API_KEY=test-fixture\n');
    expect(await nightTarget(root, deadline, undefined, command)).toMatchObject({ fork, commit: sha, current });
    command.mockClear();
    expect(await nightTarget(root, deadline, sha, command)).toHaveProperty('commit', sha);
    expect(command.mock.calls.some(([, args]) => args[0] === 'fetch')).toBe(false);
    await expect(nightTarget(root, deadline, 'bad', command)).rejects.toThrow('Invalid pinned night commit');
    command.mockResolvedValueOnce(ok('https://github.com/other/mealie'));
    await expect(nightTarget(root, deadline, sha, command)).rejects.toThrow('origin does not match');
    const inspect = (sources: unknown) => command.mockResolvedValueOnce(ok(url)).mockResolvedValueOnce(ok(JSON.stringify(sources)));
    inspect({ invalid: 'not approved' });
    await expect(nightTarget(root, deadline, sha, command)).rejects.toThrow('Invalid pinned calculation scope');
    inspect({});
    await expect(nightTarget(root, deadline, sha, command)).rejects.toThrow('No approved calculations');
    inspect(current).mockResolvedValueOnce(fail('permission denied'));
    await expect(nightTarget(root, deadline, sha, command)).rejects.toThrow('Docker engine denied access');
    inspect(current).mockResolvedValueOnce(fail('Image not found'));
    await expect(nightTarget(root, deadline, sha, command)).rejects.toThrow('proof image could not be inspected');
    await writeFile(join(root, '.env'), 'OPENAI_API_KEY=\n');
    await expect(nightTarget(root, deadline, sha, command)).rejects.toThrow('OPENAI_API_KEY is not configured');
    await configure(fork, 'main');
    await expect(nightTarget(root, deadline, sha, command)).rejects.toThrow('Invalid fork or night branch');
    await configure('mealie-recipes/mealie');
    await expect(nightTarget(root, deadline, sha, command)).rejects.toThrow('Invalid fork or night branch');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('replays only approved history receipts and does not inspect rejected historical claims', async () => {
  const root = await mkdtemp(join(tmpdir(), 'night-history-'));
  const ledger = Ledger.open(join(root, 'history.lock'));
  const fix = { commit: '012345678', title: 'Normalize half quantities', date: '2026-10-01' };
  const failing = { ...fix, commit: '012345679' };
  const screened = { ...fix, commit: '012345670', title: 'Fix permission checks' };
  const command = vi.fn<LocalCommand>()
    .mockResolvedValueOnce(ok(JSON.stringify({ [key]: { before: 'a'.repeat(4000), after: 'new' }, 'ignored:fn': { before: 'x', after: 'y' } })))
    .mockResolvedValueOnce(fail());
  try {
    const data = await nightHistory(ledger, root, [fix, failing, screened], scope, current, command, Date.now() + 10_000);
    expect(data).toEqual([{ ...fix, before: '', after: '', changes: { [key]: { before: 'a'.repeat(3500), after: 'new' } } }]);
    expect(command).toHaveBeenCalledTimes(2);
    expect(ledger.read().find(({ kind }) => kind === 'night.source-error')).toMatchObject({ data: { commit: failing.commit } });
    command.mockClear();
    expect(await nightHistory(ledger, root, [fix, screened], scope, current, command, Date.now() + 10_000)).toEqual(data);
    expect(command).not.toHaveBeenCalled();
    expect(await nightHistory(ledger, root, [failing], scope, current, command, 0)).toEqual([]);
  } finally {
    ledger.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('uses only bounded test evidence and a merged PR on the same fork for Promise', async () => {
  const evidence = { id: 'test', text: 'Exact expected quantity' };
  const retrieved = (last: string | null) => ok(JSON.stringify({ last, tests: [evidence, { id: 42, text: 'not valid' }] }));
  const right = { number: 42, merged_at: 'now', base: { repo: { full_name: fork } }, title: 'Contract', body: 'Always round half up.' };
  const command = vi.fn<LocalCommand>()
    .mockResolvedValueOnce(retrieved(sha)).mockResolvedValueOnce(ok(JSON.stringify([{ ...right, merged_at: null }, { ...right, base: { repo: { full_name: 'other/mealie' } } }, right])))
    .mockResolvedValueOnce(retrieved(null))
    .mockResolvedValueOnce(retrieved(sha)).mockResolvedValueOnce(fail())
    .mockResolvedValueOnce(retrieved(sha)).mockResolvedValueOnce(ok('{}'))
    .mockResolvedValueOnce(retrieved(sha)).mockResolvedValueOnce(ok('[]'))
    .mockResolvedValueOnce(ok('{}'));
  const read = () => promiseSources('checkout', fork, sha, calculation, command);
  expect(await read()).toEqual([evidence, { id: `PR ${fork}#42`, text: 'Contract\nAlways round half up.' }]);
  expect(command.mock.calls[1]?.slice(0, 2)).toEqual(['gh', ['api', `repos/${fork}/commits/${sha}/pulls`]]);
  for (let index = 0; index < 4; index += 1) expect(await read()).toEqual([evidence]);
  await expect(read()).rejects.toThrow('Invalid Promise evidence');
});
