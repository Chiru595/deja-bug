import { readFile, realpath } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { parseEnv } from 'node:util';
import { inspectCalculation } from '../detectors/calculation-ast.js';
import { readCalculations } from '../detectors/calculation.js';
import { object } from '../detectors/repeat.js';
import { readApprovedScope } from '../detectors/reviewed-functions.js';
import { nightBase } from '../gate/sonar.js';
import { localCommand, localEnvironment } from '../local-command.js';
import type { LocalCommand } from '../local-command.js';

export function boundedCommand(command: LocalCommand, deadline: number): LocalCommand {
  return (program, args, options) => {
    if (program === 'docker' && args[0] === 'rm') return command(program, args, options);
    const remaining = deadline - Date.now();
    if (remaining <= 0) return Promise.resolve({ exitCode: null, stdout: '', stderr: 'Night deadline reached.' });
    return command(program, args, { ...options, timeout: Math.min(options.timeout, remaining) });
  };
}

export async function fetchNightHead(repo: string, fork: string, command: LocalCommand): Promise<string> {
  const env = { ...localEnvironment(['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA']),
    GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' };
  const run = (args: string[]) => command('git', args, { cwd: repo, timeout: 45_000, env });
  const url = `https://github.com/${fork}`;
  const fetched = await run(['fetch', '--no-tags', '--no-recurse-submodules', '--refmap=', url, `refs/heads/${nightBase}`]);
  if (fetched.exitCode !== 0) throw new Error(`Could not fetch ${fork}:${nightBase}.`);
  const head = await run(['rev-parse', '--verify', 'FETCH_HEAD^{commit}']);
  const sha = head.stdout.trim();
  if (head.exitCode !== 0 || !/^[0-9a-f]{40}$/.test(sha)) throw new Error('Could not identify the fetched fork commit.');
  return sha;
}

export async function nightSourcePath(cwd: string, configured: string, owned?: string): Promise<string> {
  if (!owned) return resolve(cwd, configured);
  if (!/^[\w-]+$/.test(owned)) throw new Error('DEJA_OWNED_FORK must name one checkout under worktrees/.');
  const workspace = await realpath(cwd);
  const root = await realpath(join(workspace, 'worktrees', owned));
  if (dirname(root) !== join(workspace, 'worktrees')) throw new Error('The owned fork checkout resolves outside worktrees/.');
  return root;
}

export async function nightTarget(cwd: string, deadline: number, pinned?: string, local: LocalCommand = localCommand) {
  const command = boundedCommand(local, deadline);
  const config: unknown = JSON.parse(await readFile(join(cwd, 'deja.config.json'), 'utf8'));
  const target = object(config) ? config.target : undefined;
  if (!object(target) || typeof target.path !== 'string' || target.branch !== nightBase ||
      typeof target.fork !== 'string' || !/^[\w-]+\/[\w-]+$/.test(target.fork) || target.fork.toLowerCase() === 'mealie-recipes/mealie') {
    throw new Error('Invalid fork or night branch in deja.config.json.');
  }
  const { fork } = target;
  const repo = await nightSourcePath(cwd, target.path, process.env.DEJA_OWNED_FORK);
  const origin = await command('git', ['remote', 'get-url', 'origin'], { cwd: repo, timeout: 10_000 });
  if (origin.exitCode !== 0 || origin.stdout.trim().replace(/\.git$/, '') !== `https://github.com/${fork}`) {
    throw new Error('The local target origin does not match the configured fork.');
  }
  const scope = await readApprovedScope(join(cwd, 'reviewed-functions.json'));
  const calculations = await readCalculations(join(cwd, 'calculation-functions.json'), scope);
  if (calculations.functions.size !== 29) throw new Error('Night operation requires the 29 reviewed recipe calculations.');
  const commit = pinned ?? await fetchNightHead(repo, fork, command);
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error('Invalid pinned night commit.');
  const manifest = JSON.stringify([...calculations.functions.values()].map(({ path, function: name }) => [path, name]));
  const inspected = await inspectCalculation(repo, 'source', commit, manifest, command);
  const current: Record<string, string> = {};
  for (const [id, value] of Object.entries(inspected)) {
    if (!calculations.functions.has(id) || typeof value !== 'string') throw new Error('Invalid pinned calculation scope.');
    current[id] = value;
  }
  if (Object.keys(current).length === 0) throw new Error('No approved calculations are available on the pinned revision.');
  const env = parseEnv(await readFile(join(cwd, '.env'), 'utf8'));
  if (!env.OPENAI_API_KEY?.trim()) throw new Error('OPENAI_API_KEY is not configured in .env.');
  const image = await command('docker', ['image', 'inspect', 'dejabug-feasibility', '--format', '{{.Id}}'], { cwd: repo, timeout: 10_000 });
  if (image.exitCode !== 0) {
    if (/permission denied|access is denied/i.test(image.stderr)) throw new Error('The Docker engine denied access while inspecting dejabug-feasibility.');
    throw new Error('The prebuilt Docker proof image could not be inspected.');
  }
  return { command, repo, fork, commit, scope, calculations, current, env, key: env.OPENAI_API_KEY.trim() };
}

export type NightTarget = Awaited<ReturnType<typeof nightTarget>>;
