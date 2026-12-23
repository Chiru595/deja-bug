import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { AgentWorkflowRunner, createOmega, defineWorkflow, inputStep, outputStep, tool, toolStep } from '@future-agi/omega-core';
import type { AgentWorkflowCheckpoint, AgentWorkflowStreamEvent } from '@future-agi/omega-core';
import { ModelDeclined } from '../agents/decline.js';
import type { ScoutResult } from '../agents/repeat-agents.js';
import type { Budget } from '../budget/budget.js';
import { BudgetDenied } from '../budget/denied.js';
import { AI_POLICY } from '../budget/policy.js';
import { classify, parserTest, publicRejection, rank } from '../detectors/repeat.js';
import type { ReviewFix, Suspect } from '../detectors/repeat.js';
import { calculationId, classifyCalculation } from '../detectors/calculation.js';
import type { Calculations } from '../detectors/calculation.js';
import { checkCalculationBody } from '../detectors/calculation-ast.js';
import type { ApprovedScope } from '../detectors/reviewed-functions.js';
import type { Json, Ledger } from '../ledger/ledger.js';
import { prove, verifyFix } from '../proof/runner.js';
import { localCommand } from '../local-command.js';
import { object, parserFile, parserSymbol } from '../detectors/repeat.js';
import type { ProofAdapter, SkepticFinding } from '../proof/runner.js';
import { readCheckpoint, saveCheckpoint } from './checkpoints.js';
import { guardPath, inFormulaScope, readParser, writeGuard } from './repeat-guard.js';
import type { Layout } from './repeat-guard.js';
import { calculationGuardPath, writeCalculationGuard } from './calculation-guard.js';

export interface RepeatWorkers {
  scout(batch: readonly ReviewFix[]): Promise<ScoutResult>;
  prover?(suspect: Suspect, error: string | undefined): Promise<Layout>;
  skeptic(suspect: Suspect): Promise<SkepticFinding>;
  fixer(suspect: Suspect): Promise<void>;
  adapter: ProofAdapter;
}

interface FlowOptions {
  ledger: Ledger; budget: Budget; batch: ReviewFix[]; runId: string; outputs: string; checkpoint: string;
  workers: RepeatWorkers; progress: (line: string) => void; privateDir?: string;
  resume?: boolean;
  invocation?: string;
  round?: number;
  queued?: readonly Suspect[];
  scope: Pick<ApprovedScope, 'has'>;
  calculations?: Calculations;
  checkBody?: typeof checkCalculationBody;
  screen?: (candidate: unknown, reply: ScoutResult) => ReturnType<typeof classifyCalculation>;
}

type Status = 'budget-blocked' | 'no-suspect' | 'suspected' | 'proven' | 'accepted' | 'fixed' | 'dropped' | 'needs_you' | 'failed' | 'skipped';
const retryable = (reason: string) => reason.startsWith('SETUP:') || reason.startsWith('Invalid ');

interface StageState {
  status: Status; reason: string; blocked: number;
  chosen: Suspect | null; before: Awaited<ReturnType<typeof prove>> | null; review: SkepticFinding | null;
  layout: Layout | null;
  pending: Suspect[];
}

export async function runRepeatFlow({ ledger, budget, batch, runId, outputs, checkpoint, workers, progress, privateDir,
  resume = false, invocation = runId, scope, round = 0, queued = [], calculations, checkBody = checkCalculationBody, screen }: FlowOptions) {
  let status: Status = 'no-suspect';
  let reason = 'No functional suspect survived refutation.';
  let chosen: Suspect | undefined;
  let before: Awaited<ReturnType<typeof prove>> | undefined;
  let review: SkepticFinding | undefined;
  let blocked = 0;
  let attemptKey = 0;
  let discovered: Suspect[] = [];
  let screened: Json[] = [];
  let layout: Layout | null = null;
  let pending: Suspect[] = [];
  const capture = (): StageState => ({ status, reason, blocked, chosen: chosen ?? null, before: before ?? null, review: review ?? null, layout, pending });
  const restore = (state: StageState) => {
    ({ status, reason, blocked } = state);
    chosen = state.chosen ?? undefined;
    before = state.before ?? undefined;
    review = state.review ?? undefined;
    layout = state.layout;
    pending = state.pending;
  };
  const records = (kind: string) => ledger.read().flatMap((entry) =>
    entry.kind === kind && object(entry.data) && entry.data.runId === runId && entry.data.round === round ? [{ ...entry, data: entry.data }] : []);
  const write = (id: string, name: string, content: string) => writeFile(join(outputs, id, name), content);
  const finding = (suspect: Suspect, state: Status, why: string) => write(suspect.id, 'finding.json',
    `${JSON.stringify({ id: suspect.id, source: suspect.source, function: suspect.calculation?.function, status: state, reason: why, runId }, null, 2)}\n`);
  const drop = (why: string) => { status = 'dropped'; reason = why; };
  const mark = async () => { if (chosen) await finding(chosen, status, reason); };
  const admittedLocation = (suspect: Suspect) => suspect.calculation
    ? scope.has(suspect.calculation.path, suspect.calculation.function) && isDeepStrictEqual(calculations?.functions.get(calculationId(suspect.calculation)), suspect.calculation)
    : calculations === undefined && scope.has(parserFile, parserSymbol);
  const writeTest = (suspect: Suspect, style: Layout, replacing: boolean) => suspect.calculation
    ? writeCalculationGuard(workers.adapter.root, suspect, replacing)
    : writeGuard(workers.adapter.root, suspect, style, replacing);

  const operations = {
    scout: async () => {
      if (queued.length > 0) {
        [chosen, ...pending] = queued;
        if (chosen && admittedLocation(chosen)) {
          status = 'suspected';
          reason = 'Selected next ranked functional suspect.';
          await mark();
        }
        return;
      }
      if (batch.length === 0 && !screen) return;
      const reply = await workers.scout(batch);
      const admitted = new Map<string, Suspect>();
      for (const item of reply.suspects) {
        const readFixes = batch.filter(({ commit }) => reply.fixReads.has(commit));
        const result = screen ? screen(item, reply) : calculations
          ? classifyCalculation(item, calculations, readFixes, reply.functionReads ?? new Set())
          : classify(item, readFixes, reply.reads, scope);
        if (result.classification !== 'functional') {
          const rejection = publicRejection(result.classification);
          screened.push('reasonCode' in result && object(rejection) ? { ...rejection, reasonCode: result.reasonCode } as Json : rejection);
          blocked += 1;
          if (privateDir && object(item) && item.location === parserSymbol) {
            await mkdir(privateDir, { recursive: true });
            await writeFile(join(privateDir, `${runId}-${round}-${blocked}.json`), JSON.stringify({
              classification: result.classification, location: parserSymbol,
            }), { mode: 0o600 });
          }
        } else admitted.set(result.suspect.id, result.suspect);
      }
      const alreadySeen = new Set(ledger.read().flatMap(({ kind, data }) =>
        kind === 'repeat.suspect' && data !== null && typeof data === 'object' && 'id' in data ? [data.id] : []));
      const pool = [...admitted.values()].filter(({ id }) => !alreadySeen.has(id));
      discovered = pool;
      const ranked = ledger.read().flatMap(({ kind, data }): Pick<Suspect, 'cause' | 'harm'>[] =>
        kind === 'repeat.ranked' && object(data) && typeof data.cause === 'string' &&
        (data.harm === 'wrong-result' || data.harm === 'broken-feature' || data.harm === 'wrong-error')
          ? [{ cause: data.cause, harm: data.harm }] : []);
      [chosen, ...pending] = rank(pool, ranked);
      for (const suspect of pool) {
        await mkdir(join(outputs, suspect.id), { recursive: true });
        const ranked = suspect === chosen || pending.includes(suspect);
        await finding(suspect, ranked ? 'suspected' : 'dropped', suspect === chosen
          ? 'Selected after functional screening.' : ranked ? 'Queued in ranked order.' : 'Duplicate cause or error-code family limit.');
        await write(suspect.id, 'sonar.json', '{"status":"not-run","reason":"No gate or merge in --once."}\n');
      }
      if (chosen) status = 'suspected';
      else if (blocked > 0) { status = 'needs_you'; reason = 'Outside the functional scope; no test generated.'; }
    },
    prove: async () => {
      if (!chosen || status !== 'suspected' || !admittedLocation(chosen)) return;
      const locked = structuredClone(chosen);
      await write(locked.id, 'prediction.json', JSON.stringify({ proof: locked.proof, control: locked.control, predictedWrong: locked.predictedWrong, expected: locked.expected }));
      let error: string | undefined;
      const notes: string[] = [];
      for (let attempt = 1; attempt <= (locked.calculation ? 1 : 3); attempt += 1) {
        if (!locked.calculation && !workers.prover) throw new Error('The legacy note proof requires a fixture worker.');
        layout = locked.calculation ? 'namespace' : (await workers.prover?.(structuredClone(locked), error)) ?? 'namespace';
        const guard = await writeTest(locked, layout, attempt > 1);
        const lines = guard.source.trimEnd().split('\n');
        const file = guard.plan.nodeId.split('::')[0];
        await write(locked.id, 'test.patch', `--- /dev/null\n+++ b/${file}\n@@ -0,0 +1,${lines.length} @@\n${lines.map((line) => `+${line}`).join('\n')}\n`);
        before = await prove(workers.adapter, guard.plan, join(outputs, locked.id, `attempt-${attemptKey}-${attempt}.json`));
        error = before.status === 'ready-for-skeptic' ? undefined : before.reason;
        notes.push(`Attempt ${attempt}: ${error ?? 'Marked failure and control verified 3/3.'}`);
        await write(locked.id, 'before.log', `${notes.join('\n')}\n`);
        if (!error || !retryable(error)) break;
      }
      if (before?.status === 'ready-for-skeptic') {
        status = 'proven'; reason = 'Marked failure and control verified.';
      }
      else drop(error ?? 'No proof result.');
      await mark();
    },
    skeptic: async () => {
      if (!chosen || status !== 'proven') return;
      review = await workers.skeptic(chosen);
      await write(chosen.id, 'skeptic.md', `${review.verdict}: ${review.reason}\n`);
      if (review.verdict === 'accepted') { status = 'accepted'; reason = review.reason; }
      else { status = review.verdict === 'unsure' ? 'needs_you' : 'dropped'; reason = review.reason; }
      await mark();
    },
    fix: async () => {
      if (!chosen || status !== 'accepted' || before?.status !== 'ready-for-skeptic' || !review || !admittedLocation(chosen)) return;
      const calculation = chosen.calculation;
      const old = calculation ? '' : await readParser(workers.adapter.root);
      await workers.fixer(chosen);
      const valid = calculation ? await checkBody(workers.adapter.root, calculation.path, calculation.function)
        : inFormulaScope(old, await readParser(workers.adapter.root));
      if (!valid) {
        drop('Proposed edit exceeded the admitted function-body rules. No changed code was executed.');
        await mark();
        return;
      }
      const patch = await localCommand('git', ['diff', '--no-ext-diff', '--no-textconv', 'HEAD', '--', calculation?.path ?? parserFile], {
        cwd: workers.adapter.root, timeout: 10_000,
      });
      if (patch.exitCode === 0 && patch.stdout) await write(chosen.id, 'fix.patch', patch.stdout);
      const related = calculation ? [before.plan.nodeId, `${calculationGuardPath(chosen.id)}::test_deja_example`]
        : [parserTest, `${guardPath(chosen.id)}::test_deja_repeat`];
      const verified = await verifyFix(workers.adapter, before, review, related);
      await write(chosen.id, 'after.log', `${verified.status}: ${verified.reason}\n`);
      if (verified.status === 'confirmed') { status = 'fixed'; reason = 'Verified before and after; portable pytest guard passed.'; }
      else { status = verified.status; reason = verified.reason; }
      await mark();
    },
  };
  const stages = Object.entries(operations).map(([stage, run]) => toolStep(stage, tool({
    name: `repeat_${stage}`, description: `Run one bounded Repeat ${stage} stage.`, inputSchema: {},
    execute: async () => {
      const completed = records('repeat.stage');
      const receipt = completed.find(({ data }) => data.stage === stage);
      if (receipt) {
        const state = receipt.data.state as unknown as StageState;
        return { status: state.status, blocked: state.blocked };
      }
      const previous = completed.at(-1);
      if (previous) restore(previous.data.state as unknown as StageState);
      const start = Date.now();
      const spent = budget.summary().spentMicros;
      const interrupted = records('repeat.stage-started').findLast(({ data }) => data.stage === stage);
      if (interrupted && typeof interrupted.data.spent === 'number') {
        const micros = spent - interrupted.data.spent;
        ledger.append('repeat.stage-interrupted', { runId, round, stage, micros, elapsedMs: start - interrupted.at });
        progress(`${new Date(start).toISOString()} | ${stage} | interrupted | $${(micros / 1_000_000).toFixed(6)} recorded before retry`);
      }
      ledger.append('repeat.stage-started', { runId, round, stage, spent }, start);
      attemptKey = records('repeat.stage-started').at(-1)?.sequence ?? 0;
      progress(`${new Date(start).toISOString()} | ${stage} | start`);
      try {
        const proof = completed.find(({ data }) => data.stage === 'prove');
        if (resume && chosen && layout && stage === 'fix' && status === 'accepted' && proof?.data.invocation !== invocation) {
          if (!admittedLocation(chosen)) throw new Error('Checkpoint calculation is no longer admitted.');
          await writeTest(chosen, layout, false);
        }
        if (status !== 'failed' && status !== 'skipped' && status !== 'budget-blocked') await run();
      } catch (error) {
        status = error instanceof ModelDeclined ? 'skipped' : error instanceof BudgetDenied
          ? error.decision.next === 'drop' ? 'dropped' : 'budget-blocked' : 'failed';
        reason = error instanceof Error ? error.message.slice(0, 300) : 'The stage failed.';
        await mark();
      } finally {
        const elapsedMs = Date.now() - start;
        const micros = budget.summary().spentMicros - spent;
        ledger.transaction(() => {
          if (stage === 'scout') {
            if (status !== 'budget-blocked' && status !== 'failed') {
              for (const { commit } of batch) ledger.append('repeat.scanned', { commit, runId });
            }
            for (const suspect of discovered) {
              const ranked = suspect === chosen || pending.includes(suspect);
              ledger.append('repeat.suspect', { id: suspect.id, source: suspect.source, runId, round, ranked,
                ...(suspect.calculation ? { function: suspect.calculation.function, reason: suspect.lesson } : {}),
              });
              if (ranked) ledger.append('repeat.ranked', { runId, cause: suspect.cause, harm: suspect.harm });
            }
            for (const rejection of screened) ledger.append('repeat.screened', rejection);
            discovered = [];
            screened = [];
          }
          ledger.append('repeat.stage', { runId, round, invocation, stage, status, elapsedMs, micros, state: capture() as unknown as Json,
            ...(status === 'skipped' ? { reason } : {}),
          });
        });
        progress(`${new Date().toISOString()} | ${stage} | ${status} | ${elapsedMs} ms | $${(micros / 1_000_000).toFixed(6)}`);
      }
      // Carry only neutral progress through Omega; proof state is journaled in the ledger.
      return { status, blocked };
    },
  }), { arguments: {}, config: { timeout: AI_POLICY.timeoutMs * 3 }, failOnError: true }));
  const workflow = defineWorkflow({ id: 'deja-repeat-once', name: 'Bounded Repeat',
    steps: [inputStep(), ...stages, outputStep('final', { inputFrom: 'nodes.fix.content' })] });
  const onEvent = async (event: AgentWorkflowStreamEvent) => {
    if (event.kind === 'workflow.checkpointed' && event.checkpoint) await saveCheckpoint(checkpoint, event.checkpoint);
  };
  let saved: AgentWorkflowCheckpoint | undefined;
  if (resume) {
    try {
      const value = readCheckpoint(checkpoint);
      if (!object(value) || !object(value.state) || !object(value.state.input) || (value.state.input.runId !== runId || value.state.input.round !== round)) {
        throw new Error('Repeat checkpoint does not match the ledger run.');
      }
      saved = value as unknown as AgentWorkflowCheckpoint;
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT') || records('repeat.stage-started').length > 0) throw error;
    }
  }
  const result = saved === undefined
    ? await createOmega().runWorkflow(workflow, { runId, round }, { onEvent })
    : await new AgentWorkflowRunner({ runtime: createOmega({ tools: workflow.tools }).runtime, onEvent }).resume(
      workflow.workflow, { input: { runId, round } }, { checkpoint: saved },
    );
  if (result.status !== 'succeeded') throw new Error(`Omega returned ${result.status}.`);
  const final = records('repeat.stage').find(({ data }) => data.stage === 'fix');
  if (!final) throw new Error('Repeat completed without a final stage receipt.');
  restore(final.data.state as unknown as StageState);
  return { status: status as Status, reason, blocked, id: chosen?.id, pending };
}
