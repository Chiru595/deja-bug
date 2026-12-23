import type { Decision } from './budget.js';

export class BudgetDenied extends Error {
  constructor(readonly decision: Extract<Decision, { allowed: false }>) {
    super(`Budget denied paid work: ${decision.reason}.`);
    this.name = 'BudgetDenied';
  }
}
