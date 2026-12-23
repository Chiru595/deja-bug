import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Budget, FreeWork } from '../budget/budget.js';
import type { Ledger } from '../ledger/ledger.js';
import { object } from '../detectors/repeat.js';
import { dockerProofAdapter } from '../proof/docker.js';
import { writeNightReport } from './night-report.js';
import type { NightMode } from './night-report.js';
import { fetchNightHead } from './night-target.js';
import type { NightTarget } from './night-target.js';

export function nightFree(cwd: string, mode: NightMode, target: NightTarget, ledger: Ledger, budget: Budget, log: (line: string) => void) {
  const { repo, fork, command } = target;
  function record(task: FreeWork, status: string, reason: string, commit?: string) {
    ledger.append('night.free', { task, status, reason, ...(commit ? { commit } : {}) });
    if (status !== 'not-run') budget.recordFreeWork(task);
    log(`${new Date().toISOString()} | free | ${task} | ${status}: ${reason}`);
  }
  return async () => {
    const receipts = ledger.read();
    const scans = receipts.filter(({ kind }) => kind === 'gate.scan');
    const prs = receipts.filter(({ kind }) => kind === 'gate.published');
    record('check-sonar', 'checked', `${scans.length} scan verdict(s) for ${prs.length} published head receipt(s); no merge without a passing exact-head result.`);
    try {
      const commit = await fetchNightHead(repo, fork, command);
      if (receipts.some(({ kind, data }) => kind === 'night.free' && object(data) && data.commit === commit && data.task === 'full-suite')) return;
      const area = join(cwd, 'worktrees');
      await mkdir(area, { recursive: true });
      const root = join(area, `free-${randomUUID()}`);
      const added = await command('git', ['worktree', 'add', '--detach', root, commit], { cwd: repo, timeout: 30_000 });
      if (added.exitCode !== 0) throw new Error('Could not create a detached worktree for latest merged guards.');
      try {
        const adapter = await dockerProofAdapter(root, command);
        const listed = await command('git', ['ls-tree', '-r', '--name-only', 'HEAD', '--', 'tests'], { cwd: root, timeout: 10_000 });
        if (listed.exitCode !== 0) throw new Error('Could not enumerate merged guards.');
        const guards = listed.stdout.split(/\r?\n/).filter((name) => /^tests\/test_deja_calculation_[0-9a-f]{16}\.py$/.test(name));
        if (guards.length === 0) {
          record('rerun-guards', 'not-run', 'No calculation guards on the latest merged head.', commit);
          record('check-flakes', 'not-run', 'No calculation guards to repeat.', commit);
        } else {
          const results = guards.map((guard) => ({ guard, passed: false }));
          for (const result of results) result.passed = await adapter.related([result.guard]);
          record('rerun-guards', results.every(({ passed }) => passed) ? 'passed' : 'failed', `${guards.length} guard(s) checked.`, commit);
          const varied: string[] = [];
          for (const { guard, passed } of results) {
            const twice = [await adapter.related([guard]), await adapter.related([guard])];
            if (twice.some((value) => value !== passed)) varied.push(guard);
          }
          record('check-flakes', varied.length ? 'variable' : 'consistent', varied.length ? varied.join(', ') : 'Repeated outcome was consistent; a consistent failure is not a pass.', commit);
        }
        const passed = await adapter.fullSuite();
        record('full-suite', passed ? 'passed' : 'failed', passed ? 'Offline pytest completed.' : 'Offline pytest failed or did not complete.', commit);
      } finally {
        const removed = await command('git', ['worktree', 'remove', root], { cwd: repo, timeout: 30_000 });
        if (removed.exitCode !== 0) log(`${new Date().toISOString()} | free | left detached worktree at ${root}`);
      }
    } catch (error) {
      ledger.append('night.source-error', { reason: error instanceof Error ? error.message : 'Free tests could not start.' });
      log(`${new Date().toISOString()} | free | could not complete latest-head validation`);
    } finally {
      await writeNightReport(cwd, mode);
      record('rebuild-report', 'done', 'Rebuilt the report from the isolated ledger.');
    }
  };
}
