import { object } from '../detectors/repeat.js';
import { linkedWorktree, localCommand, localEnvironment } from '../local-command.js';
import type { LocalCommand } from '../local-command.js';
import { gitSnapshot, isGitPath } from '../workers/git-diff.js';
import { nightBase, validPull } from './sonar.js';
import type { PullHead } from './sonar.js';

const fields = 'number,headRefName,headRefOid,baseRefName,isCrossRepository,state';
export interface GateTarget { root: string; fork: string; id: string; product: string; guard: string }

export function forkPublisher(target: GateTarget, command: LocalCommand = localCommand, deadline = Number.POSITIVE_INFINITY) {
  const { root, fork, id, product, guard } = target;
  if (!/^[\w-]+\/[\w-]+$/.test(fork) || fork.toLowerCase() === 'mealie-recipes/mealie' || !/^[0-9a-f]{16}$/.test(id) ||
      !isGitPath(product) || !/^mealie\/.+\.py$/.test(product) || guard !== `tests/test_deja_calculation_${id}.py`) {
    throw new Error('Invalid fork publication scope.');
  }
  const branch = `deja-fix-${id}`;
  const env = { ...localEnvironment(['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'GH_CONFIG_DIR', 'GH_TOKEN', 'GITHUB_TOKEN']),
    GH_PROMPT_DISABLED: '1', GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' };
  function timeout() {
    const left = deadline - Date.now();
    if (left <= 0) throw new Error('Night deadline reached.');
    return Math.min(30_000, left);
  }
  async function run(program: string, args: string[]) {
    const result = await command(program, args, { cwd: root, timeout: timeout(), env });
    if (result.exitCode !== 0) throw new Error(`${program} could not complete the scoped fork operation.`);
    return result.stdout.trim();
  }
  const gh = (args: string[]) => run('gh', [...args, '--repo', fork]);
  function pull(raw: unknown): PullHead & { state: string } {
    if (!object(raw) || raw.isCrossRepository !== false || raw.headRefName !== branch || raw.baseRefName !== nightBase ||
        typeof raw.number !== 'number' || typeof raw.headRefOid !== 'string' || typeof raw.state !== 'string') {
      throw new Error('PR does not belong to the exact fork head and base.');
    }
    const result = { fork, number: raw.number, branch, base: nightBase, sha: raw.headRefOid, state: raw.state };
    if (!validPull(result)) throw new Error('Invalid PR identity.');
    return result;
  }
  async function checkFork() {
    await linkedWorktree(root, (file, args, options) => command(file, args, { ...options, timeout: timeout(), env }));
    const urls = await Promise.all([run('git', ['remote', 'get-url', 'origin']), run('git', ['remote', 'get-url', '--push', '--all', 'origin'])]);
    if (urls.some((url) => url.replace(/\.git$/, '') !== `https://github.com/${fork}`)) throw new Error('Fetch and push origins must be the exact configured fork.');
    const repo: unknown = JSON.parse(await run('gh', ['repo', 'view', fork, '--json', 'nameWithOwner,isFork,defaultBranchRef']));
    if (!object(repo) || repo.nameWithOwner !== fork || repo.isFork !== true || !object(repo.defaultBranchRef) || repo.defaultBranchRef.name !== nightBase) {
      throw new Error('GitHub did not verify the configured fork and default night branch.');
    }
  }
  async function existing() {
    const raw: unknown = JSON.parse(await gh(['pr', 'list', '--state', 'all', '--head', branch, '--json', fields]));
    if (!Array.isArray(raw) || raw.length > 1) throw new Error('Cannot identify a single scoped PR.');
    return raw.length === 0 ? undefined : pull(raw[0]);
  }
  return {
    async publish(repair = false): Promise<PullHead> {
      await checkFork();
      const previous = await existing();
      const snapshot = await gitSnapshot(root, (program, args, options) => command(program, args, { ...options, timeout: timeout(), env }));
      const paths = repair ? [product] : [product, guard];
      if (previous && previous.sha === snapshot.head && snapshot.files.size === 0) return previous;
      if (previous && (!repair || previous.state !== 'OPEN' || previous.sha !== snapshot.head)) throw new Error('PR head moved before publication.');
      if (snapshot.staged.length > 0 || snapshot.files.size !== paths.length || paths.some((path) => !snapshot.files.get(path)?.startsWith('file:'))) {
        throw new Error('Git changes do not exactly match the verified product file and guard scope.');
      }
      await run('git', ['add', '--', ...paths]);
      await run('git', ['commit', '-m', repair ? 'Address SonarQube findings for calculation guard' : 'Fix verified recipe calculation regression']);
      const sha = await run('git', ['rev-parse', '--verify', 'HEAD']);
      if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error('Could not identify the verified commit.');
      await run('git', ['push', '--no-follow-tags', '--recurse-submodules=no', 'origin', `HEAD:refs/heads/${branch}`]);
      if (!previous) await gh(['pr', 'create', '--base', nightBase, '--head', branch, '--title', 'Fix verified recipe calculation regression',
        '--body', 'Adds the fixed-template regression guard and its verified calculation fix.']);
      const published = await existing();
      if (!published || published.sha !== sha || published.state !== 'OPEN') throw new Error('Published PR head did not match the verified commit.');
      return published;
    },
    async merge(verified: PullHead): Promise<void> {
      await checkFork();
      const opened = pull(JSON.parse(await gh(['pr', 'view', String(verified.number), '--json', fields])) as unknown);
      if (!validPull(verified) || verified.fork !== fork || opened.number !== verified.number || opened.sha !== verified.sha) {
        throw new Error('PR identity or head changed after the quality gate.');
      }
      if (opened.state === 'MERGED') return;
      if (opened.state !== 'OPEN') throw new Error('The verified PR is no longer open.');
      await gh(['pr', 'merge', String(verified.number), '--squash', '--match-head-commit', verified.sha]);
    },
  };
}
