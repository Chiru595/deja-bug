import { existsSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { platform, tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, expect, it, vi } from 'vitest';

vi.mock('node:fs', { spy: true });
vi.mock('node:os', { spy: true });
vi.mock('node:timers/promises', { spy: true });
afterEach(() => vi.restoreAllMocks());
import { readCheckpoint, saveCheckpoint } from '../src/workflow/checkpoints.js';

it('reads only the last renamed checkpoint and replaces it over a stale temporary file', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'deja atomic checkpoint '));
  const path = join(directory, 'latest.json');
  try {
    await saveCheckpoint(path, { round: 1 });
    writeFileSync(`${path}.tmp`, '{ incomplete');
    expect(readCheckpoint(path)).toEqual({ round: 1 });
    await saveCheckpoint(path, { round: 2 });
    expect(readCheckpoint(path)).toEqual({ round: 2 });
    expect(existsSync(`${path}.tmp`)).toBe(false);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it.each(['EPERM', 'EACCES', 'EBUSY'])('retries Windows %s without replacing the old checkpoint prematurely', async (code) => {
  const directory = mkdtempSync(join(tmpdir(), 'deja rename retry '));
  const path = join(directory, 'latest.json');
  try {
    await saveCheckpoint(path, { round: 1 });
    vi.mocked(platform).mockReturnValue('win32');
    vi.mocked(renameSync).mockClear().mockImplementationOnce(() => {
      throw Object.assign(new Error('locked'), { code });
    });
    vi.mocked(delay).mockImplementationOnce(async () => {
      expect(readCheckpoint(path)).toEqual({ round: 1 });
    });
    await saveCheckpoint(path, { round: 2 });
    expect(renameSync).toHaveBeenCalledTimes(2);
    expect(readCheckpoint(path)).toEqual({ round: 2 });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it('keeps the previous checkpoint when serialization fails', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'deja atomic checkpoint '));
  const path = join(directory, 'latest.json');
  try {
    await saveCheckpoint(path, { round: 1 });
    await expect(saveCheckpoint(path, { invalid: 1n })).rejects.toThrow(TypeError);
    expect(readCheckpoint(path)).toEqual({ round: 1 });
    expect(existsSync(`${path}.tmp`)).toBe(false);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
