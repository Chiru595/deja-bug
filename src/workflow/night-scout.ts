import { NightScoutFormatError } from '../agents/repeat-agents.js';
import type { ScoutResult } from '../agents/repeat-agents.js';
import { format } from '../detectors/calculation.js';
import type { CalculationFinding, FormatReason } from '../detectors/calculation.js';
import { object } from '../detectors/repeat.js';
import type { Ledger } from '../ledger/ledger.js';
import type { NightQuestion } from './night-queue.js';

interface NightScoutOptions {
  runId: string;
  question: NightQuestion;
  ledger: Ledger;
  spend(): number;
  invoke(correction?: FormatReason): Promise<ScoutResult>;
  screen(candidate: unknown, reply: ScoutResult): CalculationFinding;
}

/** Journal only rule codes and cost for screened candidates, never their text, data or location. */
export async function reviewNightScout({ runId, question, ledger, spend, invoke, screen }: NightScoutOptions): Promise<ScoutResult> {
  const records = ledger.read().filter(({ data }) => object(data) && data.runId === runId);
  if (records.some(({ kind, data }) => kind === 'night.scout-screen' && object(data) && data.reasonCode === 'security')) {
    return { suspects: [{ classification: 'security' }], reads: new Set(), fixReads: new Set() };
  }
  async function answer(attempt: number, correction?: FormatReason) {
    const before = spend();
    let reply: ScoutResult;
    try {
      reply = await invoke(correction);
    } catch (error) {
      if (error instanceof NightScoutFormatError) {
        ledger.append('night.scout-screen', { runId, question, attempt, reasonCode: 'response-invalid', micros: spend() - before });
        return { error, finding: format('response-invalid') };
      }
      ledger.append('night.scout-error', { runId, question, attempt, micros: spend() - before });
      throw error;
    }
    const candidate = reply.suspects[0];
    if (reply.suspects.length === 0) {
      if (correction) ledger.append('night.scout-screen', { runId, question, attempt, reasonCode: 'withdrawn', micros: spend() - before });
      return { reply };
    }
    const finding = screen(candidate, reply);
    ledger.append('night.scout-screen', { runId, question, attempt, micros: spend() - before,
      reasonCode: finding.classification === 'functional' ? 'admitted' : finding.reasonCode });
    return { reply, finding };
  }
  const first = await answer(1);
  const correction = first.finding?.classification === 'unclear' ? first.finding.correction : undefined;
  const result = !correction || records.some(({ kind }) => kind === 'night.scout-correction') ? first : await correct(correction);
  if (result.error) throw result.error;
  return result.reply;

  async function correct(reasonCode: FormatReason) {
    ledger.append('night.scout-correction', { runId, question, reasonCode });
    return answer(2, reasonCode);
  }
}
