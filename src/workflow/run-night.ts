import { randomUUID } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { openAIProvider, repeatAgents } from '../agents/repeat-agents.js';
import { Budget } from '../budget/budget.js';
import { LIMITS } from '../budget/policy.js';
import { object } from '../detectors/repeat.js';
import type { Fix } from '../detectors/repeat.js';
import { Ledger } from '../ledger/ledger.js';
import type { Json } from '../ledger/ledger.js';
import { nightFree } from './night-free.js';
import { nightExecutor } from './night-item.js';
import { buildNightQueue, readNightFixes, runNightQueue } from './night-queue.js';
import { nightStem, nightLedger, outstandingNight, writeNightReport } from './night-report.js';
import type { NightMode } from './night-report.js';
import { nightHistory } from './night-sources.js';
import { nightTarget } from './night-target.js';

const plans = { night: { duration: 6 * 60 * 60_000, ceiling: LIMITS.ceiling }, trial: { duration: 10 * 60_000, ceiling: 5_000_000 } } as const;

interface Schedule {
  deadline: number;
  paid(): Promise<string>;
  blocked(): ReturnType<Budget['paidBlock']>;
  free(): Promise<void>;
  log(line: string): void;
  now?: () => number;
  idle?: (ms: number) => Promise<unknown>;
}

/** Idle is explicitly logged and never counted as free work. */
export async function nightSchedule({ deadline, paid, blocked, free, log, now = Date.now, idle = wait }: Schedule) {
  let terminal: string | undefined;
  while (now() < deadline) {
    const reason = terminal ?? await paid();
    if (now() >= deadline) return terminal ?? reason;
    const block = blocked();
    const retryAt = !terminal && reason === block?.reason && 'retryAt' in block ? block.retryAt : undefined;
    if (retryAt === undefined) terminal = reason;
    log(`${new Date(now()).toISOString()} | paid work | ${reason}`);
    await free();
    const until = Math.min(deadline, retryAt ?? deadline);
    const left = until - now();
    if (left > 0) {
      log(`${new Date(now()).toISOString()} | idle | no additional work scheduled until ${new Date(until).toISOString()}`);
      await idle(left);
    }
  }
  return terminal ?? 'deadline reached';
}

export async function runNight(cwd: string, mode: NightMode, print: (line: string) => void, resume = false): Promise<number> {
  const runs = join(cwd, 'runs');
  await mkdir(runs, { recursive: true });
  const lock = Ledger.open(join(runs, 'night-operation.lock'));
  try {
    const outstanding = outstandingNight(cwd);
    if (resume ? outstanding !== mode : outstanding !== undefined) {
      throw new Error(resume ? 'No interrupted run for the requested mode.' : 'An interrupted run exists; use deja resume.');
    }
    const ledger = Ledger.open(nightLedger(cwd, mode));
    const budget = Budget.fromLedger(ledger, Date.now, plans[mode].ceiling);
    const log = (line: string) => {
      appendFileSync(join(runs, `${nightStem(mode)}.log`), `${line}\n`, 'utf8');
      print(line);
    };
    try {
      const entries = ledger.read();
      const previous = entries.findLast(({ kind }) => kind === 'night.started');
      const lastResult = entries.findLast(({ kind }) => kind === 'night.result');
      const failedPreflight = mode === 'trial' && lastResult && object(lastResult.data) && lastResult.data.status === 'failed' &&
        !entries.some(({ kind }) => kind === 'night.prepared' || kind === 'budget.reserved');
      if (previous && !resume && !failedPreflight) throw new Error(`The ${mode} ledger already holds a completed run.`);
      const start = resume ? previous : undefined;
      const saved = start?.data;
      if (start && (!object(saved) || typeof saved.runId !== 'string' || !/^[a-f0-9-]{36}$/.test(saved.runId) ||
          saved.deadline !== start.at + plans[mode].duration)) throw new Error('Invalid durable night run identity.');
      const runId = object(saved) && typeof saved.runId === 'string' ? saved.runId : randomUUID();
      const at = start?.at ?? Date.now();
      const deadline = at + plans[mode].duration;
      const mergeAllowed = mode === 'night' || (process.env.DEJA_TRIAL_NO_MERGE !== '1' && (!start || (object(saved) && saved.mergeAllowed === true)));
      const trialPriority = mode === 'trial' && (!start || (object(saved) && saved.trialPriority === 'alternating')
        ? 'alternating' : object(saved) && saved.trialPriority === true);
      if (!start) ledger.append('night.started', { runId, mode, deadline, mergeAllowed, trialPriority }, at);
      if (!mergeAllowed) log(`${new Date().toISOString()} | trial | PR merges disabled`);
      log(`${new Date().toISOString()} | ${mode} | ${resume ? 'resume' : 'start'}`);
      let status = 'completed';
      let reason = 'deadline reached';
      try {
        if (Date.now() < deadline) {
          const prepared = entries.find(({ kind }) => kind === 'night.prepared')?.data;
          const target = await nightTarget(cwd, deadline, object(prepared) && typeof prepared.commit === 'string' ? prepared.commit : undefined);
          const { repo, command, calculations, current, fork, commit } = target;
          let fixes: Fix[];
          if (object(prepared)) {
            if (prepared.repo !== repo || prepared.fork !== fork || prepared.digest !== calculations.digest || !Array.isArray(prepared.fixes)) {
              throw new Error('The target or approved scope changed since this run started.');
            }
            fixes = prepared.fixes as unknown as Fix[];
          } else {
            fixes = await readNightFixes(cwd);
            ledger.append('night.prepared', { repo, fork, commit, digest: calculations.digest, fixes: fixes as unknown as Json });
          }
          log(`${new Date().toISOString()} | preflight | ${Object.keys(current).length}/29 functions available on ${commit}`);
          const history = await nightHistory(ledger, repo, fixes, calculations, current, command, deadline);
          const agents = repeatAgents(openAIProvider(target.key), ledger, budget, deadline);
          const queue = buildNightQueue(calculations, trialPriority);
          const execute = nightExecutor({ ...target, cwd, runId, ledger, budget, history, agents, deadline, mergeAllowed, progress: log });
          const blocked = () => budget.paidBlock();
          const paid = () => runNightQueue({ ledger, queue, execute, progress: log,
            spend: () => budget.summary().spentMicros, stop: () => Date.now() >= deadline ? 'deadline reached' : blocked()?.reason });
          reason = await nightSchedule({ deadline, paid, blocked, free: nightFree(cwd, mode, target, ledger, budget, log), log });
        }
      } catch (error) {
        status = 'failed';
        reason = error instanceof Error && 'code' in error && error.code === 'ENOENT' ? 'A required local file is missing.' :
          error instanceof Error ? error.message.slice(0, 300) : 'Night orchestration failed.';
        ledger.append('night.preflight-error', { status, reason });
      }
      const { spentMicros } = budget.summary();
      ledger.append('night.result', { status, reason, spentMicros, elapsedMs: Date.now() - at });
      await writeNightReport(cwd, mode);
      log(`${new Date().toISOString()} | result | ${status}: ${reason} | $${(spentMicros / 1e6).toFixed(6)}`);
      return status === 'completed' ? 0 : 1;
    } finally {
      budget.close();
    }
  } finally {
    lock.close();
  }
}
