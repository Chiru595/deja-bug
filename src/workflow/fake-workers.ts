import type { Decision } from '../budget/budget.js';
import type { Usage } from '../budget/policy.js';

export const stages = [
  'scout', 'refute', 'prove', 'prove-result', 'skeptic', 'fix', 'verify', 'gate',
  'fix-retry', 'verify-retry', 'gate-retry', 'merge', 'free-work', 'report',
] as const;
export type Stage = (typeof stages)[number];

export interface WorkflowInput {
  runId: string;
  suspectId: string;
  sourceIds: string[];
}

export type WorkflowStatus = 'pending' | 'suspected' | 'proven' | 'accepted' | 'fixed' | 'gated' | 'merged' |
  'dropped' | 'needs_you' | 'deferred';

export interface WorkerRequest {
  stage: Stage;
  idempotencyKey: string;
  suspectId: string;
  sourceIds?: readonly string[];
  evidence?: string;
  gateFailure?: string;
  status?: WorkflowStatus;
  reservation?: Extract<Decision, { allowed: true }>;
}

export interface WorkerResult {
  verdict: 'pass' | 'fail' | 'unsure';
  reason: string;
  evidence?: string;
  usage?: Usage;
}
export type FakeWorker = (request: WorkerRequest) => Promise<WorkerResult>;

/** Simulated outputs and costs only: no tools, models, git, Docker, or remote services. */
export const fakeWorker: FakeWorker = async ({ stage }) => ({
  verdict: 'pass',
  reason: `Fake ${stage} passed.`,
  ...(stage === 'prove-result' ? { evidence: 'fake-proof-evidence' } : {}),
  ...(stage === 'scout' || stage === 'skeptic' ? {
    usage: { source: 'omega', requests: [{ input: 0, cachedInput: 0, cacheWrite: 0, output: 10_000 }] },
  } : {}),
  ...(stage === 'prove' || stage === 'fix' || stage === 'fix-retry' ? {
    usage: { source: 'tirion', estimatedUsdMicros: 400_000 },
  } : {}),
});
