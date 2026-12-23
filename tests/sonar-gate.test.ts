import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { forkPublisher } from '../src/gate/fork.js';
import { sonarGate } from '../src/gate/sonar.js';
import type { GateVerdict, PullHead } from '../src/gate/sonar.js';
import { gateFix } from '../src/gate/workflow.js';
import type { GateWork } from '../src/gate/workflow.js';
import { Ledger } from '../src/ledger/ledger.js';
import type { LocalCommand } from '../src/local-command.js';

const id = '0123456789abcdef';
const pull: PullHead = { number: 17, fork: 'owner/mealie', branch: `deja-fix-${id}`, base: 'dejabug-night', sha: 'a'.repeat(40) };
const issue = { rule: 'python:S123', component: 'mealie/example.py', line: 7, message: 'Exact diagnostic' };

it('ties the Sonar verdict to this PR analysis, without placing the token on the command line', async () => {
  const root = mkdtempSync(join(tmpdir(), 'sonar receipt '));
  try {
    mkdirSync(join(root, '.scannerwork/deja-coverage'), { recursive: true });
    writeFileSync(join(root, '.scannerwork/deja-coverage/coverage.xml'), '<?xml version="1.0"?>');
    const command = vi.fn<LocalCommand>(async (_cli, args, options) => {
      expect(args.join(' ')).not.toContain('fixture-token');
      expect(options.env?.SONAR_TOKEN).toBe('fixture-token');
      expect(args.join(' ')).toContain('-Dsonar.pullrequest.base=dejabug-night');
      expect(args.join(' ')).toContain(`-Dsonar.scm.revision=${pull.sha}`);
      const working = /-Dsonar\.working\.directory=(\S+)/.exec(args.join(' '))?.[1];
      if (!working) throw new Error('No unique analysis path.');
      mkdirSync(join(root, working));
      writeFileSync(join(root, working, 'report-task.txt'), 'ceTaskId=task-for-17\n');
      return { exitCode: 1, stdout: '', stderr: '' };
    });
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ task: { status: 'SUCCESS', componentKey: 'project', analysisId: 'only-this-analysis' } }))
      .mockResolvedValueOnce(Response.json({ projectStatus: { status: 'ERROR' } }))
      .mockResolvedValueOnce(Response.json({ total: 1, issues: [issue] }));
    const scan = sonarGate({ token: 'fixture-token', organization: 'owner', project: 'project', command, fetch });
    expect(await scan(root, pull, Date.now() + 30_000)).toEqual({ status: 'failed', analysisId: 'only-this-analysis', issues: [issue] });
    expect(String(fetch.mock.calls[1]?.[0])).toContain('analysisId=only-this-analysis');
    expect(String(fetch.mock.calls[2]?.[0])).toContain('pullRequest=17');
    expect(await scan(root, { ...pull, base: 'main' }, Date.now() + 30_000)).toMatchObject({ status: 'gate-unavailable' });
    expect(command).toHaveBeenCalledOnce();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it.each(['passed', 'failed', 'gate-unavailable'] as const)('only merges a passing current head; %s', async (status) => {
  const root = mkdtempSync(join(tmpdir(), 'gate ledger '));
  const ledger = Ledger.open(join(root, 'gate.lock'));
  try {
    const repair = vi.fn(async () => true);
    const merge = vi.fn<NonNullable<GateWork['merge']>>(async () => {});
    const heads = ['a', 'b', 'c'].map((letter) => ({ ...pull, sha: letter.repeat(40) }));
    const publish = vi.fn<GateWork['publish']>(async () => heads.shift() ?? pull);
    const scan = vi.fn<GateWork['scan']>(async (): Promise<GateVerdict> => {
      if (status === 'gate-unavailable') return { status, reason: 'Free plan rejected PR analysis.' };
      if (status === 'passed' && publish.mock.calls.length > 1) return { status, analysisId: 'second-scan' };
      return { status: 'failed', analysisId: 'failed', issues: [issue] };
    });
    const result = await gateFix(ledger, id, pull.fork, { publish, scan, repair, merge });
    const gateState = status === 'passed' ? 'merged' : status === 'failed' ? 'dropped' : status;
    expect(result).toMatchObject({ status: gateState, pr: 17 });
    expect(repair).toHaveBeenCalledTimes(status === 'passed' ? 1 : status === 'failed' ? 2 : 0);
    if (status === 'passed') {
      expect(repair).toHaveBeenCalledWith([issue]);
      expect(merge).toHaveBeenCalledExactlyOnceWith({ ...pull, sha: 'b'.repeat(40) });
    } else expect(merge).not.toHaveBeenCalled();
    const count = publish.mock.calls.length;
    expect(await gateFix(ledger, id, pull.fork, { publish, scan, repair, merge })).toEqual(result);
    expect(publish).toHaveBeenCalledTimes(count);
  } finally {
    ledger.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it('records a passed trial gate without merging', async () => {
  const root = mkdtempSync(join(tmpdir(), 'trial gate '));
  const ledger = Ledger.open(join(root, 'trial.lock'));
  try {
    expect(await gateFix(ledger, id, pull.fork, {
      publish: async () => pull,
      scan: async () => ({ status: 'passed', analysisId: 'trial' }),
      repair: async () => { throw new Error('No repair needed'); },
    })).toMatchObject({ status: 'gated', pr: pull.number });
  } finally {
    ledger.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it('rejects the original repository and non-scoped guard names before spawning commands', () => {
  const command = vi.fn<LocalCommand>();
  const target = { root: '.', fork: 'mealie-recipes/mealie', id, product: 'mealie/example.py', guard: `tests/test_deja_calculation_${id}.py` };
  expect(() => forkPublisher(target, command)).toThrow('Invalid fork publication scope.');
  expect(() => forkPublisher({ ...target, fork: pull.fork, guard: 'tests/another_test.py' }, command)).toThrow('Invalid fork publication scope.');
  expect(command).not.toHaveBeenCalled();
});
