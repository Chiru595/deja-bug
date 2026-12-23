import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import type { LocalCommand } from '../src/local-command.js';
import { dockerProofAdapter } from '../src/proof/docker.js';

it('uses the local pinned image offline and distinguishes setup, proof, infrastructure and cleanup', async () => {
  const base = mkdtempSync(join(tmpdir(), 'deja docker '));
  const [root, git, common] = ['linked tree', 'worktree admin', 'git common'].map((path) => join(base, path)) as [string, string, string];
  for (const path of [root, git, common]) mkdirSync(path);
  const command = vi.fn<LocalCommand>().mockResolvedValue({ exitCode: 0, stdout: '', stderr: '' });
  command.mockResolvedValueOnce({ exitCode: 0, stdout: `${root}\n${git}\n${common}\n`, stderr: '' });
  try {
    const adapter = await dockerProofAdapter(root, command);
    const target = 'tests/test_guard.py::test_guard';
    command.mockResolvedValueOnce({ exitCode: 1, stdout: 'DEJA_PYTEST_RESULT {"kind":"setup"}', stderr: '' });
    expect(await adapter.case(target, { value: 'contains spaces' })).toEqual({ kind: 'setup' });
    expect(command.mock.calls[1]).toEqual(['docker', expect.arrayContaining([
      'dejabug-feasibility', '--network', 'none', '--pull', 'never', '--memory', '1200m',
      'PRODUCTION=False', 'TESTING=True', 'DATA_DIR=/tmp/deja-data',
      `type=bind,src=${root},dst=/deja-source,readonly`, target, '{"value":"contains spaces"}',
    ]), { cwd: root, timeout: 120_000 }]);
    const name = command.mock.calls[1]?.[1][2];
    expect(command).toHaveBeenCalledWith('docker', ['rm', '-f', name], { cwd: root, timeout: 10_000 });
    const proof = { kind: 'proof', line: 2, setup: 'build', observed: 0, expected: 1 };
    command.mockResolvedValueOnce({ exitCode: 1, stdout: `DEJA_PYTEST_RESULT ${JSON.stringify(proof)}`, stderr: '' });
    expect(await adapter.case(target, true)).toEqual(proof);
    command.mockResolvedValueOnce({ exitCode: null, stdout: '', stderr: '' });
    expect(await adapter.case(target, true)).toMatchObject({ kind: 'invalid' });
    expect(await adapter.related(['tests/test_related.py'])).toBe(true);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
