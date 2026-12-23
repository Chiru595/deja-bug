import { createHash } from 'node:crypto';
import { lstat, readFile, readlink, realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve } from 'node:path';
import type { LocalCommand } from '../local-command.js';

// Git paths are identities, so order by code units, independent of the host locale.
const comparePaths = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

export interface Snapshot {
  head: string;
  staged: string[];
  files: Map<string, string>;
}

export function isGitPath(path: string): boolean {
  return !/[\\:]/.test(path) && !Array.from(path).some((char) => char.charCodeAt(0) < 32) && !isAbsolute(path) &&
    path.split('/').every((item) => item !== '' && item !== '.' && item !== '..');
}

async function signature(root: string, path: string): Promise<string> {
  if (!isGitPath(path)) throw new Error('Unexpected path in Git diff.');
  const full = resolve(root, path);
  try {
    const info = await lstat(full);
    const hash = createHash('sha256').update(String(info.mode));
    if (info.isSymbolicLink()) return `link:${hash.update(await readlink(full)).digest('hex')}`;
    if (!info.isFile()) throw new Error('Unexpected file type in Git diff.');
    const actual = await realpath(full);
    const inside = relative(root, actual);
    if (isAbsolute(inside) || inside === '..' || inside.startsWith('../') || inside.startsWith('..\\')) {
      throw new Error('Git diff path resolved outside the worktree.');
    }
    return `file:${hash.update(await readFile(actual)).digest('hex')}`;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return 'deleted';
    throw error;
  }
}

export async function gitSnapshot(root: string, command: LocalCommand): Promise<Snapshot> {
  const git = async (args: string[]) => {
    const result = await command('git', args, { cwd: root, timeout: 10_000 });
    if (result.exitCode !== 0) throw new Error('Git could not verify the worktree diff.');
    return result.stdout;
  };
  const names = (text: string) => text.split('\0').filter(Boolean);
  const [head, tracked, staged, untracked] = await Promise.all([
    git(['rev-parse', '--verify', 'HEAD']),
    git(['diff', '--name-only', '-z', '--no-renames', '--no-ext-diff', 'HEAD', '--']),
    git(['diff', '--cached', '--name-only', '-z', '--no-renames', '--no-ext-diff', 'HEAD', '--']),
    git(['ls-files', '--others', '-z', '--']),
  ]);
  const paths = [...new Set([...names(tracked), ...names(untracked), ...names(staged)])].sort(comparePaths);
  const files = new Map<string, string>();
  for (const path of paths) files.set(path, await signature(root, path));
  return { head: head.trim(), staged: names(staged), files };
}

export function changedFiles(before: Snapshot, after: Snapshot): string[] {
  return [...new Set([...before.files.keys(), ...after.files.keys()])].sort(comparePaths)
    .filter((path) => before.files.get(path) !== after.files.get(path));
}
