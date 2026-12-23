import { execFile } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import { resolve } from 'node:path';

export interface CommandResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

export type LocalCommand = (file: string, args: readonly string[], options: {
  cwd?: string;
  timeout: number;
  env?: NodeJS.ProcessEnv;
}) => Promise<CommandResult>;

export const localCommand: LocalCommand = (file, args, options) => new Promise((done) => {
  execFile(file, args, {
    ...options, shell: false, windowsHide: true, killSignal: 'SIGKILL', maxBuffer: 2 * 1024 * 1024,
    env: options.env ?? localEnvironment(['HOME', 'USERPROFILE', 'DOCKER_CONFIG', 'DOCKER_CONTEXT', 'DOCKER_HOST']),
  }, (error, stdout, stderr) => done({
    exitCode: error === null ? 0 : typeof error.code === 'number' && !error.killed ? error.code : null,
    stdout, stderr,
  }));
});

export function localEnvironment(extra: readonly string[] = []): NodeJS.ProcessEnv {
  const allowed = new Set(['PATH', 'PATHEXT', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'TEMP', 'TMP', 'TMPDIR', ...extra]);
  return Object.fromEntries(Object.entries(process.env).filter(([name]) => allowed.has(name.toUpperCase())));
}

/** Accept only a linked worktree root, not the primary checkout or a path inside it. */
export async function linkedWorktree(path: string, command = localCommand): Promise<string> {
  const root = await realpath(path);
  const result = await command('git', ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-dir', '--git-common-dir'], {
    cwd: root, timeout: 10_000,
  });
  const [top, git, common] = result.stdout.trimEnd().split(/\r?\n/);
  if (result.exitCode !== 0 || !top || !git || !common || await realpath(resolve(root, top)) !== root ||
      await realpath(git) === await realpath(common)) throw new Error('Expected a linked Git worktree root.');
  return root;
}
