import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { forkPublisher } from '../src/gate/fork.js';
import type { LocalCommand } from '../src/local-command.js';

const id = '0123456789abcdef';
const fork = 'fixture-owner/mealie';
const branch = `deja-fix-${id}`;
const base = 'dejabug-night';
const product = 'mealie/example.py';
const guard = `tests/test_deja_calculation_${id}.py`;
const origin = `https://github.com/${fork}.git`;
const oldSha = 'a'.repeat(40);
const newSha = 'b'.repeat(40);
const fields = 'number,headRefName,headRefOid,baseRefName,isCrossRepository,state';
const pull = (sha: string) => ({ number: 17, headRefName: branch, headRefOid: sha, baseRefName: base, isCrossRepository: false, state: 'OPEN' });
const verified = { fork, number: 17, branch, base, sha: newSha };
const push = ['git', 'push', '--no-follow-tags', '--recurse-submodules=no', 'origin', `HEAD:refs/heads/${branch}`];
const create = ['gh', 'pr', 'create', '--base', base, '--head', branch, '--title', 'Fix verified recipe calculation regression',
  '--body', 'Adds the fixed-template regression guard and its verified calculation fix.', '--repo', fork];
const merge = ['gh', 'pr', 'merge', '17', '--squash', '--match-head-commit', newSha, '--repo', fork];
const list = ['gh', 'pr', 'list', '--state', 'all', '--head', branch, '--json', fields, '--repo', fork];
const view = ['gh', 'pr', 'view', '17', '--json', fields, '--repo', fork];
const fetchOrigin = ['git', 'remote', 'get-url', 'origin'];
const pushOrigin = ['git', 'remote', 'get-url', '--push', '--all', 'origin'];

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture({
  untracked = [] as string[], staged = [] as string[], listed = [] as ReturnType<typeof pull>[][],
  viewed = [] as ReturnType<typeof pull>[], fetchUrl = origin, pushUrl = origin, defaultBranch = base,
  allowedWrites = [] as string[][],
} = {}) {
  const temp = mkdtempSync(join(tmpdir(), 'fork publisher '));
  tempDirs.push(temp);
  const dir = realpathSync(temp);
  const root = join(dir, 'linked checkout');
  const common = join(dir, 'main', '.git');
  const gitDir = join(common, 'worktrees', 'linked checkout');
  mkdirSync(gitDir, { recursive: true });
  mkdirSync(join(root, 'mealie'), { recursive: true });
  mkdirSync(join(root, 'tests'));
  writeFileSync(join(root, '.git'), `gitdir: ${gitDir}\n`);
  writeFileSync(join(gitDir, 'commondir'), '../..\n');
  writeFileSync(join(root, product), 'verified product change\n');
  for (const path of untracked) writeFileSync(join(root, path), 'fixture change\n');

  const key = (argv: readonly string[]) => JSON.stringify(argv);
  const names = (paths: string[]) => paths.map((path) => `${path}\0`).join('');
  const replies = new Map<string, string>([
    [key(['git', 'rev-parse', '--path-format=absolute', '--show-toplevel', '--git-dir', '--git-common-dir']), `${root}\n${gitDir}\n${common}\n`],
    [key(fetchOrigin), `${fetchUrl}\n`],
    [key(pushOrigin), `${pushUrl}\n`],
    [key(['gh', 'repo', 'view', fork, '--json', 'nameWithOwner,isFork,defaultBranchRef']),
      JSON.stringify({ nameWithOwner: fork, isFork: true, defaultBranchRef: { name: defaultBranch } })],
    [key(['git', 'diff', '--name-only', '-z', '--no-renames', '--no-ext-diff', 'HEAD', '--']), names([product])],
    [key(['git', 'diff', '--cached', '--name-only', '-z', '--no-renames', '--no-ext-diff', 'HEAD', '--']), names(staged)],
    [key(['git', 'ls-files', '--others', '-z', '--']), names(untracked)],
  ]);
  const lists = [...listed];
  const views = [...viewed];
  let head = oldSha;
  // No subprocess is launched, including for Git's worktree and index checks.
  const command = vi.fn<LocalCommand>(async (program, args, options) => {
    expect(options.cwd).toBe(root);
    const argv = [program, ...args];
    const call = key(argv);
    const ok = (stdout = '') => ({ exitCode: 0, stdout, stderr: '' });
    const reply = replies.get(call);
    if (reply !== undefined) return ok(reply);
    if (call === key(['git', 'rev-parse', '--verify', 'HEAD'])) return ok(`${head}\n`);
    if (call === key(list) && lists.length) return ok(JSON.stringify(lists.shift()));
    if (call === key(view) && views.length) return ok(JSON.stringify(views.shift()));
    if (allowedWrites.some((expected) => key(expected) === call)) {
      if (program === 'git' && args[0] === 'commit') head = newSha;
      return ok();
    }
    throw new Error(`Unexpected fixture command: ${call}`);
  });
  const calls = () => command.mock.calls.map(([program, args]) => [program, ...args]);
  const effects = () => calls().filter(([program, verb, action]) =>
    program === 'git' ? verb === 'add' || verb === 'commit' || verb === 'push' : verb === 'pr' && (action === 'create' || action === 'merge'));
  return { publisher: forkPublisher({ root, fork, id, product, guard }, command), calls, effects };
}

it.each([
  { label: 'initial fix and guard', repair: false, message: 'Fix verified recipe calculation regression' },
  { label: 'product-only Sonar repair', repair: true, message: 'Address SonarQube findings for calculation guard' },
])('publishes the $label to the scoped branch and returns its new head', async ({ repair, message }) => {
  const writes = [
    ['git', 'add', '--', ...(repair ? [product] : [product, guard])],
    ['git', 'commit', '-m', message],
    push,
    ...(repair ? [] : [create]),
  ];
  const { publisher, calls, effects } = fixture({
    untracked: repair ? [] : [guard],
    listed: [repair ? [pull(oldSha)] : [], [pull(newSha)]],
    allowedWrites: writes,
  });

  expect(await publisher.publish(repair)).toMatchObject(verified);
  expect(effects()).toEqual(writes);
  expect(calls().filter((argv) => argv[0] === 'gh' && argv[1] === 'pr')).toEqual(repair ? [list, list] : [list, create, list]);
  expect(calls().at(-1)).toEqual(list);
});

it.each([
  { route: 'fetch', fetchUrl: 'https://github.com/other-owner/mealie.git' },
  { route: 'push', pushUrl: `${origin}\nhttps://github.com/other-owner/mealie.git` },
])('rejects a wrong $route origin before calling GitHub or writing', async ({ fetchUrl, pushUrl }) => {
  const { publisher, calls, effects } = fixture({ fetchUrl, pushUrl });
  await expect(publisher.publish()).rejects.toThrow('Fetch and push origins must be the exact configured fork.');
  expect(calls().filter(([program]) => program === 'gh')).toEqual([]);
  expect(effects()).toEqual([]);
});

it('rejects a fork whose default branch is not the night base', async () => {
  const { publisher, calls, effects } = fixture({ defaultBranch: 'main' });
  await expect(publisher.publish()).rejects.toThrow('GitHub did not verify the configured fork and default night branch.');
  expect(calls()).not.toContainEqual(list);
  expect(effects()).toEqual([]);
});

it('rejects repair when the existing PR targets the wrong base', async () => {
  const { publisher, effects } = fixture({ listed: [[{ ...pull(oldSha), baseRefName: 'main' }]] });
  await expect(publisher.publish(true)).rejects.toThrow('PR does not belong to the exact fork head and base.');
  expect(effects()).toEqual([]);
});

it.each([
  { reason: 'an unrelated file', untracked: [guard, 'unrelated.txt'], staged: [] },
  { reason: 'an already-staged product file', untracked: [guard], staged: [product] },
])('rejects initial publication with $reason before staging, committing or pushing', async ({ untracked, staged }) => {
  const { publisher, effects } = fixture({ untracked, staged, listed: [[]] });
  await expect(publisher.publish()).rejects.toThrow('Git changes do not exactly match the verified product file and guard scope.');
  expect(effects()).toEqual([]);
});

it('refuses a moved PR head and pins the squash merge to the exact verified SHA when it matches', async () => {
  const { publisher, calls, effects } = fixture({ viewed: [pull(oldSha), pull(newSha)], allowedWrites: [merge] });
  await expect(publisher.merge(verified)).rejects.toThrow('PR identity or head changed after the quality gate.');
  expect(effects()).toEqual([]);

  await expect(publisher.merge(verified)).resolves.toBeUndefined();
  expect(calls().filter((argv) => argv[0] === 'gh' && argv[1] === 'pr')).toEqual([view, view, merge]);
  expect(effects()).toEqual([merge]);
});
