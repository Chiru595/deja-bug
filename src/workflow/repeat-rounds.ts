import { object } from '../detectors/repeat.js';
import type { ReviewFix, Suspect } from '../detectors/repeat.js';
import type { Json, Ledger } from '../ledger/ledger.js';
import type { runRepeatFlow } from './repeat-flow.js';

type Result = Awaited<ReturnType<typeof runRepeatFlow>>;
interface Round {
  round: number;
  batch: ReviewFix[];
  queued: Suspect[];
}

/** A round runs one suspect in its own worktree. Both its input and result are durable. */
export async function runRepeatRounds(ledger: Ledger, runId: string, takeBatch: () => Promise<ReviewFix[]>,
  execute: (input: Round, resume: boolean) => Promise<Result>): Promise<Result> {
  for (;;) {
    const records = ledger.read().flatMap(({ data, kind }) => object(data) && data.runId === runId ? [{ data, kind }] : []);
    const previous = records.findLast(({ kind }) => kind === 'repeat.round-result')?.data;
    const last = previous?.result as unknown as Result | undefined;
    if (last?.status === 'fixed' || last?.status === 'failed' || last?.status === 'budget-blocked') return last;
    const round = typeof previous?.round === 'number' ? previous.round + 1 : 0;
    const started = records.find(({ kind, data }) => kind === 'repeat.round' && data.round === round)?.data;
    let input = started?.input as unknown as Round | undefined;
    if (!input) {
      const queued = last?.pending ?? [];
      const batch = queued.length > 0 ? [] : await takeBatch();
      if (queued.length === 0 && batch.length === 0) {
        return last ?? { status: 'no-suspect', reason: 'No unused reviewed fixes in the calculation scope.', id: undefined, blocked: 0, pending: [] };
      }
      input = { round, batch, queued };
      ledger.append('repeat.round', { runId, round, input: input as unknown as Json });
    }
    const result = await execute(input, started !== undefined);
    // JSON has no undefined. Omit an absent ID rather than writing a placeholder.
    const { id, ...rest } = result;
    ledger.append('repeat.round-result', { runId, round, result: { ...rest, ...(id === undefined ? {} : { id }) } as unknown as Json });
  }
}
