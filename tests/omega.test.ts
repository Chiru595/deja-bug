import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { fakeWorker } from '../src/workflow/fake-workers.js';
import { resumeFakeWorkflow, runFakeWorkflow } from '../src/workflow/omega.js';

const input = { runId: 'fake-night', suspectId: 'example-suspect', sourceIds: ['example-fix'] };
let directory: string;
let paths: { ledgerPath: string; checkpointPath: string };

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'deja omega '));
  paths = { ledgerPath: join(directory, 'night.lock'), checkpointPath: join(directory, 'checkpoint.json') };
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));

it('runs all eligible steps with fake workers, with no provider or remote target', async () => {
  const worker = vi.fn(fakeWorker);
  const result = await runFakeWorkflow({ ...paths, worker }, input);
  expect(result).toMatchObject({ status: 'succeeded', output: { status: 'merged' }, budget: { spentMicros: 1_000_000 } });
  expect(worker.mock.calls.map(([request]) => request.stage)).toEqual([
    'scout', 'refute', 'prove', 'prove-result', 'skeptic', 'fix', 'verify', 'gate', 'merge', 'report',
  ]);
  await expect(runFakeWorkflow(paths, input)).rejects.toThrow('use resume');
  await expect(resumeFakeWorkflow({ ...paths, ledgerPath: join(directory, 'other.lock') }))
    .rejects.toThrow('no matching run in this ledger');
}, 15_000);

it('rejects checkpoint paths that would overwrite the ledger', async () => {
  await expect(runFakeWorkflow({ ...paths, checkpointPath: paths.ledgerPath }, input)).rejects.toThrow('separate paths');
});

it('rejects a malformed checkpoint and an oversized Scout batch before inviting a worker', async () => {
  const worker = vi.fn(fakeWorker);
  await expect(runFakeWorkflow({ ...paths, worker }, { ...input, sourceIds: ['a', 'b', 'c', 'd'] })).rejects.toThrow('one to three');
  writeFileSync(paths.checkpointPath, JSON.stringify({ version: 0 }));
  await expect(resumeFakeWorkflow({ ...paths, worker })).rejects.toThrow('Invalid fake workflow checkpoint');
  expect(worker).not.toHaveBeenCalled();
});
