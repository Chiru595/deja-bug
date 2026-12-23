import { closeSync, fsyncSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { platform } from 'node:os';
import { dirname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const windowsRenameErrors = new Set(['EPERM', 'EACCES', 'EBUSY']);

async function replaceCheckpoint(temp: string, path: string): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      renameSync(temp, path);
      return;
    } catch (error) {
      if (attempt >= 30 || platform() !== 'win32' || !(error instanceof Error) ||
          !('code' in error) || typeof error.code !== 'string' || !windowsRenameErrors.has(error.code)) throw error;
      await delay(100);
    }
  }
}

/** The caller holds the run's writer lock. A stale temporary file is never read on resume. */
export async function saveCheckpoint(path: string, value: object): Promise<void> {
  const temp = `${path}.tmp`;
  try {
    const fd = openSync(temp, 'w', 0o600);
    try {
      writeFileSync(fd, `${JSON.stringify(value)}\n`, 'utf8');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    await replaceCheckpoint(temp, path);
    if (platform() !== 'win32') {
      const directory = openSync(dirname(path), 'r');
      try {
        fsyncSync(directory);
      } finally {
        closeSync(directory);
      }
    }
  } finally {
    rmSync(temp, { force: true });
  }
}

export function readCheckpoint(path: string): unknown {
  return JSON.parse(readFileSync(path, 'utf8')) as unknown;
}
