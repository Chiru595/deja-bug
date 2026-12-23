import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { readCheckpoint, saveCheckpoint } from '../src/workflow/checkpoints.js';

it('reads only the last renamed checkpoint and replaces it over a stale temporary file', () => {
  const directory = mkdtempSync(join(tmpdir(), 'deja atomic checkpoint '));
  const path = join(directory, 'latest.json');
  try {
    saveCheckpoint(path, { round: 1 });
    writeFileSync(`${path}.tmp`, '{ incomplete');
    expect(readCheckpoint(path)).toEqual({ round: 1 });
    saveCheckpoint(path, { round: 2 });
    expect(readCheckpoint(path)).toEqual({ round: 2 });
    expect(existsSync(`${path}.tmp`)).toBe(false);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it('keeps the previous checkpoint when serialization fails', () => {
  const directory = mkdtempSync(join(tmpdir(), 'deja atomic checkpoint '));
  const path = join(directory, 'latest.json');
  try {
    saveCheckpoint(path, { round: 1 });
    expect(() => saveCheckpoint(path, { invalid: 1n })).toThrow(TypeError);
    expect(readCheckpoint(path)).toEqual({ round: 1 });
    expect(existsSync(`${path}.tmp`)).toBe(false);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
