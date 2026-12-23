import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { localCommand } from '../../dist/local-command.js';

export async function scratchWorktree(run) {
  const temp = mkdtempSync(join(tmpdir(), 'deja smoke '));
  try {
    const repo = join(temp, 'repo');
    const root = join(temp, 'linked worktree');
    mkdirSync(repo);
    for (const args of [
      ['init', '--quiet'],
      ['-c', 'user.name=Deja smoke', '-c', 'user.email=deja-smoke@example.invalid', 'commit', '--quiet', '--allow-empty', '-m', 'Initialize smoke fixture'],
      ['worktree', 'add', '--quiet', '--detach', root],
    ]) {
      const result = await localCommand('git', args, { cwd: repo, timeout: 10_000 });
      if (result.exitCode !== 0) throw new Error(`Could not initialize the smoke-test worktree (${args[0]}).`);
    }
    return await run(root, temp);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}
