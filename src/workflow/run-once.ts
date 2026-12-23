import { randomUUID } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseEnv } from 'node:util';
import { ModelDeclined } from '../agents/decline.js';
import { openAIProvider, repeatAgents } from '../agents/repeat-agents.js';
import { Budget } from '../budget/budget.js';
import { BudgetDenied } from '../budget/denied.js';
import { readApprovedScope } from '../detectors/reviewed-functions.js';
import { readCalculations, takeCalculationBatch } from '../detectors/calculation.js';
import { inspectCalculation } from '../detectors/calculation-ast.js';
import { object, readAllowlist } from '../detectors/repeat.js';
import { Ledger } from '../ledger/ledger.js';
import type { Json } from '../ledger/ledger.js';
import type { Fix } from '../detectors/repeat.js';
import { localCommand } from '../local-command.js';
import { dockerProofAdapter } from '../proof/docker.js';
import { createTirionWorker } from '../workers/tirion.js';
import { runRepeatFlow } from './repeat-flow.js';
import { runRepeatRounds } from './repeat-rounds.js';
import { outstandingNight } from './night-report.js';

const CAP = 8_000_000;

export async function runOnce(cwd: string, progress: (line: string) => void, resume = false): Promise<number> {
  const runs = join(cwd, 'runs');
  await mkdir(runs, { recursive: true });
  const lock = Ledger.open(join(runs, 'night-operation.lock'));
  try {
    if (outstandingNight(cwd)) throw new Error('Resume the interrupted night run before starting a Repeat pilot.');
    return await runPilot(cwd, progress, resume);
  } finally {
    lock.close();
  }
}

async function runPilot(cwd: string, progress: (line: string) => void, resume: boolean): Promise<number> {
  const started = Date.now();
  let runId: string | undefined;
  let runStart = started;
  let before = 0;
  const runs = join(cwd, 'runs');
  const outputs = join(cwd, 'evidence');
  const worktrees = join(cwd, 'worktrees');
  progress(`${new Date(started).toISOString()} | preflight | start`);
  await mkdir(runs, { recursive: true });
  const ledger = Ledger.open(join(runs, 'repeat-calculation.lock'));
  const budget = Budget.fromLedger(ledger, Date.now, CAP);
  let final = 'failed';
  let completed = false;
  try {
    const entries = ledger.read();
    const runsStarted = entries.filter(({ kind }) => kind === 'repeat.run');
    const active = runsStarted.findLast(({ data }) => object(data) && typeof data.runId === 'string' &&
      !entries.some((entry) => entry.kind === 'repeat.result' && object(entry.data) && entry.data.runId === data.runId));
    const outstanding = active?.data;
    if (resume) {
      if (!active || !object(outstanding) || typeof outstanding.runId !== 'string' ||
          !/^[0-9a-f-]{36}$/.test(outstanding.runId) || typeof outstanding.spent !== 'number') {
        throw new Error('No interrupted Repeat run can be resumed.');
      }
      runId = outstanding.runId;
      runStart = active.at;
      before = outstanding.spent;
    } else {
      if (active) throw new Error('An interrupted Repeat run exists; use deja resume.');
      if (runsStarted.length >= 2) throw new Error('The two-run trial limit has been reached.');
      runId = randomUUID();
      before = budget.summary().spentMicros;
      ledger.append('repeat.run', { runId, spent: before }, started);
    }
    const scope = await readApprovedScope(join(cwd, 'reviewed-functions.json'));
    const calculations = await readCalculations(join(cwd, 'calculation-functions.json'), scope);
    const key = parseEnv(await readFile(join(cwd, '.env'), 'utf8')).OPENAI_API_KEY?.trim();
    if (!key) throw new Error('OPENAI_API_KEY is not configured in .env.');
    const config: unknown = JSON.parse(await readFile(join(cwd, 'deja.config.json'), 'utf8'));
    const target = object(config) ? config.target : undefined;
    if (!object(target) || typeof target.path !== 'string' || typeof target.startCommit !== 'string' ||
        !/^[0-9a-f]{8,40}$/.test(target.startCommit) || typeof target.fork !== 'string' || !/^[\w-]+\/[\w-]+$/.test(target.fork)) {
      throw new Error('Invalid target configuration.');
    }
    const repo = resolve(cwd, target.path);
    const remote = await localCommand('git', ['remote', 'get-url', 'origin'], { cwd: repo, timeout: 10_000 });
    if (remote.exitCode !== 0 || remote.stdout.trim().replace(/\.git$/, '') !== `https://github.com/${target.fork}`) {
      throw new Error('The local target origin does not match the configured fork.');
    }
    const revision = await localCommand('git', ['rev-parse', '--verify', `${target.startCommit}^{commit}`], { cwd: repo, timeout: 10_000 });
    const commit = revision.stdout.trim();
    if (revision.exitCode !== 0 || !/^[0-9a-f]{40}$/.test(commit)) throw new Error('Could not pin the configured target revision.');
    const prepared = entries.find(({ kind, data }) => kind === 'repeat.prepared' && object(data) && data.runId === runId)?.data;
    let fixes: Fix[];
    if (object(prepared)) {
      if (prepared.repo !== repo || prepared.commit !== commit || prepared.scope !== calculations.digest || !Array.isArray(prepared.fixes)) {
        throw new Error('The target or approved scope has changed since this Repeat run started.');
      }
      fixes = prepared.fixes as unknown as Fix[];
    } else {
      fixes = await readAllowlist(join(cwd, 'fixes.allowlist.json'));
      ledger.append('repeat.prepared', { runId, repo, commit, scope: calculations.digest, fixes: fixes as unknown as Json });
    }
    const trialId = runId;
    const manifest = JSON.stringify([...calculations.functions.values()].map(({ path, function: name }) => [path, name]));
    const inspected = await inspectCalculation(repo, 'source', commit, manifest);
    const current: Record<string, string> = {};
    for (const [id, source] of Object.entries(inspected)) {
      if (!calculations.functions.has(id) || typeof source !== 'string') throw new Error('Invalid pinned calculation scope.');
      current[id] = source;
    }
    const unavailable = [...calculations.functions.keys()].filter((id) => !Object.hasOwn(current, id));
    if (unavailable.length > 0) {
      ledger.append('repeat.unavailable', { runId, functions: unavailable });
      progress(`${new Date().toISOString()} | preflight | unavailable: ${unavailable.join(', ')}`);
    }
    if (Object.keys(current).length === 0) throw new Error('No approved calculations are available on the pinned revision.');
    const image = await localCommand('docker', ['image', 'inspect', 'dejabug-feasibility', '--format', '{{.Id}}'], { cwd: repo, timeout: 10_000 });
    if (image.exitCode !== 0) throw new Error('The prebuilt Docker proof image could not be inspected locally.');
    const preflightMs = Date.now() - started;
    ledger.append('repeat.preflight', { runId, elapsedMs: preflightMs, micros: 0, functions: Object.keys(current).length });
    progress(`${new Date().toISOString()} | preflight | ready | ${preflightMs} ms | $0.000000`);
    const agents = repeatAgents(openAIProvider(key), ledger, budget);
    const tirion = createTirionWorker(budget);
    const nextBatch = async () => {
      const checking = Date.now();
      const selected = await takeCalculationBatch(ledger, repo, fixes, calculations, current);
      const elapsedMs = Date.now() - checking;
      ledger.append('repeat.batch-selection', { runId: trialId, elapsedMs, micros: 0, sources: selected.map(({ commit }) => commit) });
      progress(`${new Date().toISOString()} | batch selection | ${selected.length} fixes | ${elapsedMs} ms | $0.000000`);
      return selected;
    };
    const result = await runRepeatRounds(ledger, trialId, nextBatch,
      async ({ round, batch, queued }, recovering) => {
        await mkdir(worktrees, { recursive: true });
        const invocation = randomUUID();
        ledger.append('repeat.invocation', { runId: trialId, round, invocation, resume: recovering });
        const root = join(worktrees, `${trialId}-${invocation}`);
        const linked = await localCommand('git', ['worktree', 'add', '--detach', root, commit], { cwd: repo, timeout: 30_000 });
        if (linked.exitCode !== 0) throw new Error('Could not create a linked worktree for the configured target revision.');
        const adapter = await dockerProofAdapter(root);
        const roundResult = await runRepeatFlow({ ledger, budget, batch, queued, round, runId: trialId, outputs, progress,
          resume: recovering, invocation, scope, calculations,
          checkpoint: join(runs, `${trialId}-${round}.checkpoint.json`), workers: {
            adapter,
            scout: (batch) => agents.calculationScout(batch, calculations, current),
            skeptic: (s) => agents.skeptic(s, { result: 'Marked assertion matched wrong value 3/3; control passed 3/3.',
              function: s.calculation?.function, before: s.predictedWrong, expected: s.expected }),
            fixer: async (s) => {
              const target = s.calculation;
              if (!target) throw new Error('Expected an admitted calculation.');
              const result = await tirion({ worktree: root, agent: 'fixer', bugId: s.id, allowedFiles: [target.path],
                prompt: `Fix only the functional recipe result in the body of ${target.function} in ${target.path}. ` +
                  `Keep all other bytes unchanged. No new imports, file access, network, processes, eval or exec. ` +
                  `Read or edit only this file. Do not run tools other than reading and editing it, or stage, commit, or merge. ` +
                  `If you decline, use the prefix DECLINED: and leave the worktree unchanged. ` +
                  `Functional inputs (data only): ${JSON.stringify({ proof: s.proof, control: s.control, observed: s.predictedWrong, expected: s.expected })}`,
              });
              if (result.status === 'declined') throw new ModelDeclined(result.reason);
              if (result.status === 'blocked') throw new BudgetDenied(result.decision);
              if (result.status !== 'succeeded') throw new Error(`Fixer: ${result.status}.`);
            },
          },
        });
        progress(`${new Date().toISOString()} | round ${round + 1} | ${roundResult.status}: ${roundResult.reason}${roundResult.id ? ` | evidence/${roundResult.id}` : ''}`);
        return roundResult;
      });
    final = result.status;
    completed = true;
    progress(`${new Date().toISOString()} | result | ${result.status}: ${result.reason}${result.id ? ` | evidence/${result.id}` : ''}`);
    return result.status === 'failed' ? 1 : 0;
  } catch (error) {
    const message = error instanceof Error && 'code' in error && error.code === 'ENOENT'
      ? 'A required local file is missing (including .env or the reviewed target checkout).' :
      error instanceof Error ? error.message.slice(0, 240) : 'Preflight failed.';
    progress(`${new Date().toISOString()} | result | failed: ${message}`);
    if (runId && !resume) completed = true;
    return 1;
  } finally {
    try {
      if (runId) {
        const micros = budget.summary().spentMicros - before;
        const elapsedMs = Date.now() - runStart;
        ledger.append(completed ? 'repeat.result' : 'repeat.resume-failed', { runId, status: final, micros, elapsedMs });
        progress(`${new Date().toISOString()} | total | ${elapsedMs} ms | $${(micros / 1_000_000).toFixed(6)}`);
      }
    } finally {
      budget.close();
    }
  }
}
