import type { Json, LedgerEntry } from '../ledger/ledger.js';
import { LIMITS } from './policy.js';

export interface Pending {
  id: string;
  bugId: string | null;
  meter: 'omega' | 'tirion';
  at: number;
}

export interface State {
  startedAt: number | undefined;
  lastAt: number;
  spentMicros: number;
  byBug: Map<string, number>;
  pending: Pending | undefined;
  failures: number;
  pauses: number;
  pausedUntil: number;
  overrun: boolean;
}

function corrupt(): never {
  throw new Error('Invalid budget history; refusing to admit paid work.');
}

function dataObject(data: Json): Record<string, Json> {
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return corrupt();
  return data;
}

export function replay(entries: readonly LedgerEntry[]): State {
  const state: State = {
    startedAt: undefined, lastAt: 0, spentMicros: 0, byBug: new Map(), pending: undefined,
    failures: 0, pauses: 0, pausedUntil: 0, overrun: false,
  };
  for (const { kind, at, data } of entries) {
    if (!kind.startsWith('budget.')) continue;
    if (at < state.lastAt) corrupt();
    state.lastAt = at;
    if (kind === 'budget.started') {
      if (state.startedAt !== undefined) corrupt();
      state.startedAt = at;
      continue;
    }
    if (state.startedAt === undefined) corrupt();
    if (kind === 'budget.free-work') continue;
    const fields = dataObject(data);
    if (kind === 'budget.reserved') {
      const { id, bugId, agent, micros } = fields;
      if (state.pending !== undefined || typeof id !== 'string' ||
          (bugId !== null && typeof bugId !== 'string') || micros !== LIMITS.perCall ||
          (agent !== 'scout' && agent !== 'skeptic' && agent !== 'prover' && agent !== 'fixer')) corrupt();
      state.pending = { id, bugId, at, meter: agent === 'scout' || agent === 'skeptic' ? 'omega' : 'tirion' };
    } else if (kind === 'budget.settled') {
      const { id, micros, failed, known, reason } = fields;
      if (state.pending === undefined || state.pending.id !== id || typeof micros !== 'number' ||
          !Number.isSafeInteger(micros) || micros < 0 || typeof failed !== 'boolean' ||
          typeof known !== 'boolean' || (!known && (micros !== LIMITS.perCall || !failed))) corrupt();
      const { bugId } = state.pending;
      state.pending = undefined;
      state.spentMicros += micros;
      if (bugId !== null) state.byBug.set(bugId, (state.byBug.get(bugId) ?? 0) + micros);
      if (micros > LIMITS.stopAfterCall) state.overrun = true;
      if (reason !== 'declined') state.failures = failed ? state.failures + 1 : 0;
      if (state.failures === LIMITS.failures) {
        state.failures = 0;
        state.pauses += 1;
        state.pausedUntil = at + LIMITS.pauseMs;
      }
    } else {
      corrupt();
    }
  }
  return state;
}
