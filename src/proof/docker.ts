import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { linkedWorktree, localCommand } from '../local-command.js';
import type { LocalCommand } from '../local-command.js';
import type { Json } from '../ledger/ledger.js';
import type { Observation, ProofAdapter } from './runner.js';

const harness = fileURLToPath(new URL('../../adapters/python-pytest/', import.meta.url));
const image = 'dejabug-feasibility';
let active = 0;

function mount(path: string, target: string, writable = false): string {
  if (/[\r\n,"]/.test(path)) throw new Error('Docker bind path contains an unsupported separator.');
  return `type=bind,src=${path},dst=${target}${writable ? '' : ',readonly'}`;
}

type DockerProof = ProofAdapter & { coverage(guard: string): Promise<boolean>; fullSuite(): Promise<boolean> };
export async function dockerProofAdapter(worktree: string, command: LocalCommand = localCommand): Promise<DockerProof> {
  const root = await linkedWorktree(worktree, command);
  const run = async (args: string[], reportDir?: string, timeout = 120_000): Promise<{ output: string; exitCode: number | null }> => {
    if (active >= 3) throw new Error('No Docker test container slots are available.');
    active += 1;
    const name = `deja-proof-${randomUUID()}`;
    try {
      const result = await command('docker', [
        'run', '--name', name, '--rm', '--pull', 'never', '--memory', '1200m', '--network', 'none',
        '--mount', mount(root, '/deja-source'), '--mount', mount(harness, '/deja-adapter'),
        ...(reportDir ? ['--mount', mount(reportDir, '/deja-reports', true)] : []),
        '--workdir', '/deja-source', '--env', 'PYTHONPATH=/deja-source', '--env', 'PYTHONDONTWRITEBYTECODE=1',
        // Calculation guards skip Mealie's conftest; supply only non-secret runtime settings.
        '--env', 'PRODUCTION=False', '--env', 'TESTING=True', '--env', 'DATA_DIR=/tmp/deja-data',
        image, 'uv', 'run', '--project', '/app', '--no-sync', '--offline', ...args,
      ], { cwd: root, timeout });
      return { output: result.stdout, exitCode: result.exitCode };
    } finally {
      try {
        // A killed Docker client does not necessarily stop the container it started.
        await command('docker', ['rm', '-f', name], { cwd: root, timeout: 10_000 });
      } finally {
        active -= 1;
      }
    }
  };
  return {
    root,
    async coverage(guard) {
      if (!/^tests\/test_deja_calculation_[0-9a-f]{16}\.py$/.test(guard)) throw new Error('Invalid calculation coverage guard.');
      const report = join(root, '.scannerwork', 'deja-coverage');
      await mkdir(report, { recursive: true });
      return (await run(['python', '/deja-adapter/calculation_coverage.py', guard], report)).exitCode === 0;
    },
    async fullSuite() {
      return (await run(['pytest', 'tests', '-q', '--tb=short', '-p', 'no:cacheprovider'], undefined, 1_800_000)).exitCode === 0;
    },
    async case(nodeId: string, condition: Json): Promise<Observation> {
      const { output, exitCode } = await run(['python', '/deja-adapter/probe.py', nodeId, JSON.stringify(condition)]);
      if (exitCode !== 0 && exitCode !== 1) return { kind: 'invalid', reason: 'Docker or pytest did not complete normally.' };
      const records = output.split(/\r?\n/).filter((line) => line.startsWith('DEJA_PYTEST_RESULT '));
      try {
        if (records.length !== 1) throw new Error('Expected one pytest result.');
        const value: unknown = JSON.parse(records[0]?.slice('DEJA_PYTEST_RESULT '.length) ?? '');
        if (typeof value !== 'object' || value === null || !('kind' in value)) throw new Error('Missing pytest result.');
        if (value.kind === 'setup' && exitCode === 1) return { kind: 'setup' };
        if ((value.kind === 'proof' && exitCode === 1) || (value.kind === 'pass' && exitCode === 0)) {
          if ('line' in value && typeof value.line === 'number' && 'setup' in value && typeof value.setup === 'string' &&
              'observed' in value && 'expected' in value) {
            return { kind: value.kind, line: value.line, setup: value.setup, observed: value.observed as Json, expected: value.expected as Json };
          }
        }
      } catch {
        // Tool output is not proof without the adapter's complete, consistent observation.
      }
      return { kind: 'invalid', reason: 'Missing or inconsistent pytest proof observation.' };
    },
    async related(targets: readonly string[]): Promise<boolean> {
      const options = targets.length > 0 && targets.every((target) => target.startsWith('tests/test_deja_calculation_')) ? ['--noconftest'] : [];
      return (await run(['pytest', ...targets, '-q', '-rA', '--tb=short', '-p', 'no:cacheprovider', ...options])).exitCode === 0;
    },
  };
}
