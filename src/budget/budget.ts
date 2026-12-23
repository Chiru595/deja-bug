import { randomUUID } from 'node:crypto';
import { Ledger } from '../ledger/ledger.js';
import { AI_POLICY, LIMITS, usageCost } from './policy.js';
import type { Usage } from './policy.js';
import { replay } from './state.js';
import type { State } from './state.js';

export type Call =
  | { agent: 'scout'; itemCount: number; bugId?: string }
  | { agent: 'skeptic' | 'prover'; bugId: string }
  | { agent: 'fixer'; bugId: string; highEffortRetry?: boolean };

export type BlockReason = 'night-budget' | 'absolute-ceiling' | 'hourly-pace' |
  'in-flight' | 'cooldown' | 'failure-limit' | 'cost-overrun';

export type Decision =
  | { allowed: false; reason: BlockReason; next: 'free-work'; retryAt?: number }
  | { allowed: false; reason: 'over budget'; next: 'drop' }
  | {
    allowed: true;
    id: string;
    reservedMicros: number;
    deadline: number;
    policy: Omit<typeof AI_POLICY, 'effort' | 'retryEffort'> & { readonly effort: 'medium' | 'high' };
  };

export type FreeWork = 'rerun-guards' | 'full-suite' | 'check-flakes' | 'check-sonar' | 'rebuild-report';
export interface Settlement {
  outcome: 'success' | 'failure' | 'timeout' | 'declined';
  usage?: Usage;
}

function blocked(reason: BlockReason, retryAt?: number): Extract<Decision, { next: 'free-work' }> {
  return retryAt === undefined
    ? { allowed: false, reason, next: 'free-work' }
    : { allowed: false, reason, next: 'free-work', retryAt };
}

export class Budget {
  private constructor(private readonly ledger: Ledger, private readonly now: () => number, private readonly ceiling: number) {}

  static open(path: string, now = Date.now): Budget {
    return Budget.fromLedger(Ledger.open(path), now);
  }

  /** Start or recover a budget, taking ownership of the already locked ledger. */
  static fromLedger(ledger: Ledger, now = Date.now, ceiling: number = LIMITS.ceiling): Budget {
    const budget = new Budget(ledger, now, ceiling);
    try {
      if (!Number.isSafeInteger(ceiling) || ceiling < 1 || ceiling > LIMITS.ceiling) throw new Error('Invalid budget ceiling.');
      const state = budget.state();
      const at = budget.time(state);
      if (state.startedAt === undefined) ledger.append('budget.started', {}, at);
      if (state.pending !== undefined) {
        budget.writeSettlement(state.pending.id, at, true, undefined, 'interrupted');
      }
      return budget;
    } catch (error) {
      ledger.close();
      throw error;
    }
  }

  private state(): State {
    return replay(this.ledger.read());
  }

  private time(state: State): number {
    const now = this.now();
    if (!Number.isSafeInteger(now) || now < 0) throw new Error('Invalid budget clock.');
    return Math.max(state.lastAt, now);
  }

  summary(): { spentMicros: number; reservedMicros: number; pauses: number } {
    const { spentMicros, pending, pauses } = this.state();
    return { spentMicros, reservedMicros: pending === undefined ? 0 : LIMITS.perCall, pauses };
  }

  /** Check the global admission limits without reserving a model request. */
  paidBlock(): Extract<Decision, { allowed: false }> | undefined {
    const state = this.state();
    return this.globalBlock(state, this.time(state));
  }

  private globalBlock(state: State, at: number): Extract<Decision, { allowed: false }> | undefined {
    const projected = state.spentMicros + LIMITS.perCall * (state.pending === undefined ? 1 : 2);
    if (projected > this.ceiling) return blocked('absolute-ceiling');
    if (state.overrun) return blocked('cost-overrun');
    if (projected > LIMITS.night) return blocked('night-budget');
    if (state.pauses >= LIMITS.maxPauses) return blocked('failure-limit');
    if (state.pending !== undefined) return blocked('in-flight');
    if (at < state.pausedUntil) return blocked('cooldown', state.pausedUntil);
    const startedAt = state.startedAt ?? at;
    const hoursStarted = 1 + Math.floor((at - startedAt) / LIMITS.hourMs);
    if (projected > hoursStarted * LIMITS.hourly) return blocked('hourly-pace', startedAt + hoursStarted * LIMITS.hourMs);
    return undefined;
  }

  /** Persist a reservation before handing permission to an adapter. Never waits for budget to free up. */
  reserve(call: Call): Decision {
    if (call.agent === 'scout' && (!Number.isInteger(call.itemCount) || call.itemCount < 1 || call.itemCount > AI_POLICY.maxScoutItems)) {
      throw new Error(`Scout calls must contain 1 to ${AI_POLICY.maxScoutItems} past fixes or PRs.`);
    }
    const state = this.state();
    const at = this.time(state);
    const denial = this.globalBlock(state, at);
    if (denial && denial.reason !== 'hourly-pace') return denial;
    const bugId = call.bugId ?? null;
    if (bugId !== null) {
      if (bugId.trim() === '') throw new Error('Expected a non-empty bug ID.');
      if ((state.byBug.get(bugId) ?? 0) >= LIMITS.perBug) {
        return { allowed: false, reason: 'over budget', next: 'drop' };
      }
    }
    if (denial) return denial;
    const id = randomUUID();
    this.ledger.append('budget.reserved', {
      id, agent: call.agent, bugId, micros: LIMITS.perCall,
      ...(call.agent === 'scout' ? { itemCount: call.itemCount } : {}),
    }, at);
    const { retryEffort, ...policy } = AI_POLICY;
    return {
      allowed: true, id, reservedMicros: LIMITS.perCall, deadline: at + AI_POLICY.timeoutMs,
      policy: { ...policy, effort: call.agent === 'fixer' && call.highEffortRetry ? retryEffort : policy.effort },
    };
  }

  settle(id: string, settlement: Settlement): void {
    const state = this.state();
    if (state.pending?.id !== id) throw new Error('No matching budget reservation.');
    const at = this.time(state);
    const outcome = at >= state.pending.at + AI_POLICY.timeoutMs ? 'timeout' : settlement.outcome;
    // Reject usage from the wrong meter instead of treating it as a cheaper call.
    const cost = settlement.usage?.source === state.pending.meter ? usageCost(settlement.usage) : undefined;
    this.writeSettlement(id, at, (outcome === 'failure' || outcome === 'timeout'), cost, outcome);
  }

  private writeSettlement(id: string, at: number, failed: boolean, cost: number | undefined, reason: string): void {
    this.ledger.append('budget.settled', {
      id, micros: cost ?? LIMITS.perCall, known: cost !== undefined, failed: failed || cost === undefined, reason,
      ...(cost !== undefined && cost > LIMITS.perCall ? { warning: 'Call exceeded the $2 reservation.' } : {}),
    }, at);
  }

  /** Record free work after it was actually performed; does not create a reservation. */
  recordFreeWork(task: FreeWork): void {
    this.ledger.append('budget.free-work', { task }, this.time(this.state()));
  }

  close(): void {
    try {
      const state = this.state();
      if (state.pending !== undefined) {
        this.writeSettlement(state.pending.id, this.time(state), true, undefined, 'closed-without-usage');
      }
    } finally {
      this.ledger.close();
    }
  }
}
