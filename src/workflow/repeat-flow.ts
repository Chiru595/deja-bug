import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createOmega, defineWorkflow, inputStep, outputStep, tool, toolStep } from '@future-agi/omega-core';
import type { AgentWorkflowStreamEvent } from '@future-agi/omega-core';
import { ModelDeclined } from '../agents/decline.js';
import type { ScoutResult } from '../agents/repeat-agents.js';
import type { Budget } from '../budget/budget.js';
import { AI_POLICY } from '../budget/policy.js';
import { classify, parserTest, publicRejection, rank } from '../detectors/repeat.js';
import type { ReviewFix, Suspect } from '../detectors/repeat.js';
import type { Json, Ledger } from '../ledger/ledger.js';
import { prove, verifyFix } from '../proof/runner.js';
import { localCommand } from '../local-command.js';
import { object, parserFile, parserSymbol } from '../detectors/repeat.js';
import type { ProofAdapter, SkepticFinding } from '../proof/runner.js';
import { saveCheckpoint } from './checkpoints.js';
import { guardPath, inFormulaScope, readParser, writeGuard } from './repeat-guard.js';
import type { Layout } from './repeat-guard.js';

export interface RepeatWorkers {
  scout(batch: readonly ReviewFix[]): Promise<ScoutResult>;
  prover(suspect: Suspect, error: string | undefined): Promise<Layout>;
  skeptic(suspect: Suspect): Promise<SkepticFinding>;
  fixer(suspect: Suspect): Promise<void>;
  adapter: ProofAdapter;
}

interface FlowOptions {
  ledger: Ledger; budget: Budget; batch: ReviewFix[]; runId: string; outputs: string; checkpoint: string;
  workers: RepeatWorkers; progress: (line: string) => void; privateDir?: string;
}

type Status = 'no-suspect' | 'suspected' | 'proven' | 'accepted' | 'fixed' | 'dropped' | 'needs_you' | 'failed' | 'skipped';
const retryable = (reason: string) => reason.startsWith('SETUP:') || reason.startsWith('Invalid ');

export async function runRepeatFlow({ ledger, budget, batch, runId, outputs, checkpoint, workers, progress, privateDir }: FlowOptions) {
  let status: Status = 'no-suspect';
  let reason = 'No functional suspect survived refutation.';
  let chosen: Suspect | undefined;
  let before: Awaited<ReturnType<typeof prove>> | undefined;
  let review: SkepticFinding | undefined;
  let blocked = 0;
  const write = (id: string, name: string, content: string) => writeFile(join(outputs, id, name), content);
  const finding = (suspect: Suspect, state: Status, why: string) => write(suspect.id, 'finding.json',
    `${JSON.stringify({ id: suspect.id, source: suspect.source, status: state, reason: why, runId }, null, 2)}\n`);
  const drop = (why: string) => { status = 'dropped'; reason = why; };
  const mark = async () => { if (chosen) await finding(chosen, status, reason); };

  const operations = {
    scout: async () => {
      if (batch.length === 0) return;
      for (const { commit } of batch) ledger.append('repeat.scanned', { commit, runId });
      const reply = await workers.scout(batch);
      const admitted = new Map<string, Suspect>();
      for (const item of reply.suspects) {
        const result = classify(item, batch.filter(({ commit }) => reply.fixReads.has(commit)), reply.reads);
        if (result.classification !== 'functional') {
          ledger.append('repeat.screened', publicRejection(result.classification));
          blocked += 1;
          if (privateDir && object(item) && item.location === parserSymbol) {
            await mkdir(privateDir, { recursive: true });
            await writeFile(join(privateDir, `${runId}-${blocked}.json`), JSON.stringify({
              classification: result.classification, location: parserSymbol,
            }), { flag: 'wx', mode: 0o600 });
          }
        } else admitted.set(result.suspect.id, result.suspect);
      }
      const alreadySeen = new Set(ledger.read().flatMap(({ kind, data }) =>
        kind === 'repeat.suspect' && data !== null && typeof data === 'object' && 'id' in data ? [data.id] : []));
      const pool = [...admitted.values()].filter(({ id }) => !alreadySeen.has(id));
      [chosen] = rank(pool);
      for (const suspect of pool) {
        await mkdir(join(outputs, suspect.id), { recursive: true });
        ledger.append('repeat.suspect', { id: suspect.id, source: suspect.source, runId });
        await finding(suspect, suspect === chosen ? 'suspected' : 'dropped', suspect === chosen
          ? 'Selected after functional screening.' : 'Not selected for this one-suspect run.');
        await write(suspect.id, 'sonar.json', '{"status":"not-run","reason":"No gate or merge in --once."}\n');
      }
      if (chosen) status = 'suspected';
      else if (blocked > 0) { status = 'needs_you'; reason = 'Outside the functional scope; no test generated.'; }
    },
    prove: async () => {
      if (!chosen || status !== 'suspected') return;
      const locked = structuredClone(chosen);
      await write(locked.id, 'prediction.json', JSON.stringify({ proof: locked.proof, control: locked.control, predictedWrong: locked.predictedWrong, expected: locked.expected }));
      let error: string | undefined;
      const notes: string[] = [];
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        const layout = await workers.prover(structuredClone(locked), error);
        const guard = await writeGuard(workers.adapter.root, locked, layout, attempt > 1);
        const lines = guard.source.trimEnd().split('\n');
        const file = guardPath(locked.id);
        await write(locked.id, 'test.patch', `--- /dev/null\n+++ b/${file}\n@@ -0,0 +1,${lines.length} @@\n${lines.map((line) => `+${line}`).join('\n')}\n`);
        before = await prove(workers.adapter, guard.plan, join(outputs, locked.id, `attempt-${attempt}.json`));
        error = before.status === 'ready-for-skeptic' ? undefined : before.reason;
        notes.push(`Attempt ${attempt}: ${error ?? 'Marked failure and control verified 3/3.'}`);
        await write(locked.id, 'before.log', `${notes.join('\n')}\n`);
        if (!error || !retryable(error)) break;
      }
      if (before?.status === 'ready-for-skeptic') { status = 'proven'; reason = 'Marked failure and control verified.'; }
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
      if (!chosen || status !== 'accepted' || before?.status !== 'ready-for-skeptic' || !review) return;
      const old = await readParser(workers.adapter.root);
      await workers.fixer(chosen);
      if (!inFormulaScope(old, await readParser(workers.adapter.root))) {
        drop('Proposed edit was outside the approved note-confidence formula. No changed code was executed.');
        await mark();
        return;
      }
      const patch = await localCommand('git', ['diff', '--no-ext-diff', '--no-textconv', 'HEAD', '--', parserFile], {
        cwd: workers.adapter.root, timeout: 10_000,
      });
      if (patch.exitCode === 0 && patch.stdout) await write(chosen.id, 'fix.patch', patch.stdout);
      const verified = await verifyFix(workers.adapter, before, review, [parserTest, `${guardPath(chosen.id)}::test_deja_repeat`]);
      await write(chosen.id, 'after.log', `${verified.status}: ${verified.reason}\n`);
      if (verified.status === 'confirmed') { status = 'fixed'; reason = 'Verified before and after; portable pytest guard passed.'; }
      else { status = verified.status; reason = verified.reason; }
      await mark();
    },
  };
  const stages = Object.entries(operations).map(([stage, run]) => toolStep(stage, tool({
    name: `repeat_${stage}`, description: `Run one bounded Repeat ${stage} stage.`, inputSchema: {},
    execute: async () => {
      const start = Date.now();
      const spent = budget.summary().spentMicros;
      progress(`${new Date(start).toISOString()} | ${stage} | start`);
      try {
        if (status !== 'failed' && status !== 'skipped') await run();
      } catch (error) {
        status = error instanceof ModelDeclined ? 'skipped' : 'failed';
        reason = error instanceof Error ? error.message.slice(0, 300) : 'The stage failed.';
        await mark();
      } finally {
        const elapsedMs = Date.now() - start;
        const micros = budget.summary().spentMicros - spent;
        ledger.append('repeat.stage', { runId, stage, status, elapsedMs, micros,
          ...(status === 'skipped' ? { reason } : {}),
        });
        progress(`${new Date().toISOString()} | ${stage} | ${status} | ${elapsedMs} ms | $${(micros / 1_000_000).toFixed(6)}`);
      }
      return { status, reason, blocked, ...(chosen ? { id: chosen.id } : {}) } satisfies Json;
    },
  }), { arguments: {}, config: { timeout: AI_POLICY.timeoutMs * 3 }, failOnError: true }));
  const workflow = defineWorkflow({ id: 'deja-repeat-once', name: 'Bounded Repeat',
    steps: [inputStep(), ...stages, outputStep('final', { inputFrom: 'nodes.fix.content' })] });
  const result = await createOmega().runWorkflow(workflow, { runId }, { onEvent: async (event: AgentWorkflowStreamEvent) => {
    if (event.kind === 'workflow.checkpointed' && event.checkpoint) await saveCheckpoint(checkpoint, event.checkpoint);
  } });
  if (result.status !== 'succeeded') throw new Error(`Omega returned ${result.status}.`);
  return { status: status as Status, reason, blocked, id: chosen?.id };
}
