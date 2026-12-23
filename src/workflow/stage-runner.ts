import type { Budget, Call, Decision } from '../budget/budget.js';
import type { Json, Ledger } from '../ledger/ledger.js';
import type { FakeWorker, Stage, WorkflowInput, WorkerResult, WorkflowStatus } from './fake-workers.js';

type StageResult = {
  status: WorkflowStatus;
  reason: string;
  evidence: string | null;
  gateFailure: string | null;
};

const initial: StageResult = { status: 'pending', reason: 'Fake workflow started.', evidence: null, gateFailure: null };
const ordinary: Record<Exclude<Stage, 'report' | 'free-work' | 'fix-retry' | 'verify-retry' | 'gate-retry'>, WorkflowStatus> = {
  scout: 'pending', refute: 'suspected', prove: 'suspected', 'prove-result': 'suspected', skeptic: 'proven',
  fix: 'accepted', verify: 'accepted', gate: 'fixed', merge: 'gated',
};
const next: Partial<Record<Stage, WorkflowStatus>> = {
  scout: 'suspected', 'prove-result': 'proven', skeptic: 'accepted', verify: 'fixed', 'verify-retry': 'fixed',
  gate: 'gated', 'gate-retry': 'gated', merge: 'merged',
};

function shouldRun(stage: Stage, state: StageResult): boolean {
  switch (stage) {
    case 'report': return true;
    case 'free-work': return state.status === 'deferred';
    case 'fix-retry': return state.status === 'fixed' && state.gateFailure !== null;
    case 'verify-retry': return state.status === 'accepted' && state.gateFailure !== null;
    case 'gate-retry': return state.status === 'fixed' && state.gateFailure !== null;
    default: return state.status === ordinary[stage];
  }
}

function budgetCall(stage: Stage, input: WorkflowInput): Call | undefined {
  const { suspectId: bugId } = input;
  switch (stage) {
    case 'scout': return { agent: 'scout', itemCount: input.sourceIds.length };
    case 'prove': return { agent: 'prover', bugId };
    case 'skeptic': return { agent: 'skeptic', bugId };
    case 'fix': return { agent: 'fixer', bugId };
    case 'fix-retry': return { agent: 'fixer', bugId, highEffortRetry: true };
    default: return undefined;
  }
}

function transition(stage: Stage, before: StageResult, result: WorkerResult): StageResult {
  if (stage === 'report' || stage === 'free-work') {
    if (result.verdict !== 'pass') throw new Error(`Fake ${stage} did not complete.`);
    return before;
  }
  if (result.verdict !== 'pass') {
    if (stage === 'gate') return { ...before, gateFailure: result.reason, reason: result.reason };
    const status = stage === 'skeptic' && result.verdict === 'unsure' ? 'needs_you' : 'dropped';
    return { ...before, status, reason: result.reason };
  }
  if (stage === 'prove-result' && !result.evidence) throw new Error('Fake proof did not produce evidence.');
  return {
    status: stage === 'fix-retry' ? 'accepted' : next[stage] ?? before.status,
    reason: result.reason,
    evidence: stage === 'prove-result' ? result.evidence ?? null : before.evidence,
    gateFailure: stage === 'gate-retry' ? null : before.gateFailure,
  };
}

function object(data: Json | undefined): data is { [key: string]: Json } {
  return typeof data === 'object' && data !== null && !Array.isArray(data);
}

const statuses = new Set<string>(['pending', 'suspected', 'proven', 'accepted', 'fixed', 'gated', 'merged', 'dropped', 'needs_you', 'deferred']);

function fromReceipt(value: Json | undefined): StageResult {
  if (!object(value)) throw new Error('Invalid workflow receipt.');
  const { status, reason, evidence, gateFailure } = value;
  if (typeof status !== 'string' || !statuses.has(status) || typeof reason !== 'string' ||
      (evidence !== null && typeof evidence !== 'string') || (gateFailure !== null && typeof gateFailure !== 'string')) {
    throw new Error('Invalid workflow receipt.');
  }
  return { status: status as WorkflowStatus, reason, evidence, gateFailure };
}

export function createStageRunner(ledger: Ledger, budget: Budget, input: WorkflowInput, worker: FakeWorker) {
  return async (stage: Stage): Promise<StageResult> => {
    // The journal transaction and its receipt also cover the gap between settlement and the Omega checkpoint.
    let before = initial;
    for (const { kind, data } of ledger.read()) {
      if (kind !== 'workflow.step' || !object(data) || data.runId !== input.runId) continue;
      before = fromReceipt(data.result);
      if (data.stage === stage) return before;
    }
    if (!shouldRun(stage, before)) return before;

    function record(result: StageResult): void {
      ledger.append('workflow.step', { runId: input.runId, suspectId: input.suspectId, stage, result });
    }
    const call = budgetCall(stage, input);
    const decision = call === undefined ? undefined : budget.reserve(call);
    if (decision !== undefined && !decision.allowed) {
      const result: StageResult = { ...before, status: decision.next === 'drop' ? 'dropped' : 'deferred', reason: decision.reason };
      record(result);
      return result;
    }
    const reservation: Extract<Decision, { allowed: true }> | undefined = decision;
    let reply: WorkerResult;
    let failed = false;
    try {
      reply = await worker({
        stage, idempotencyKey: `${input.runId}:${stage}`, suspectId: input.suspectId,
        ...(stage === 'scout' ? { sourceIds: input.sourceIds } : {}),
        ...(stage === 'skeptic' && before.evidence !== null ? { evidence: before.evidence } : {}),
        ...(stage === 'fix-retry' && before.gateFailure !== null ? { gateFailure: before.gateFailure } : {}),
        ...(stage === 'report' ? { status: before.status } : {}),
        ...(reservation === undefined ? {} : { reservation }),
      });
    } catch {
      failed = true;
      reply = { verdict: 'fail', reason: `Fake ${stage} worker failed.` };
    }
    const result = transition(stage, before, reply);
    ledger.transaction(() => {
      if (reservation !== undefined) budget.settle(reservation.id, {
        outcome: failed ? 'failure' : 'success', ...(reply.usage === undefined ? {} : { usage: reply.usage }),
      });
      if (stage === 'free-work') budget.recordFreeWork('rebuild-report');
      record(result);
    });
    return result;
  };
}
