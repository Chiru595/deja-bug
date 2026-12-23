import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { calculationId } from '../detectors/calculation.js';
import type { Calculation, Calculations } from '../detectors/calculation.js';
import { object, parseAllowlist, readAllowlist } from '../detectors/repeat.js';
import type { Fix } from '../detectors/repeat.js';
import type { Ledger } from '../ledger/ledger.js';

export const firstRound = ['repeat', 'promise', 'odd-one-out'] as const;
export const secondRound = ['blank-or-missing', 'zero-or-small', 'list', 'repeated', 'valid-format', 'non-english'] as const;
export type NightQuestion = typeof firstRound[number] | typeof secondRound[number];
export interface NightItem { id: string; calculation: Calculation; question: NightQuestion; round: 1 | 2 }
export interface ItemOutcome { status: 'no-suspect' | 'needs_you' | 'dropped' | 'skipped' | 'fixed' | 'gated' | 'merged' | 'gate-unavailable' | 'failed'; reason: string; pr?: number }

export function buildNightQueue(scope: Calculations, trialPriority: boolean | 'alternating' = false): NightItem[] {
  const calculations = [...scope.functions.values()];
  const item = (question: NightQuestion, round: NightItem['round'], calculation: Calculation): NightItem => ({
    round, question, calculation,
    id: createHash('sha256').update(`${question}:${calculationId(calculation)}`).digest('hex').slice(0, 16),
  });
  const group = (questions: readonly NightQuestion[], round: NightItem['round']) =>
    questions.flatMap((question) => calculations.map((calculation) => item(question, round, calculation)));
  const initial = trialPriority === 'alternating'
    ? [...calculations.flatMap((calculation) => [item('odd-one-out', 1, calculation), item('promise', 1, calculation)]), ...group(['repeat'], 1)]
    : group(trialPriority ? ['odd-one-out', 'promise', 'repeat'] : firstRound, 1);
  return [...initial, ...group(secondRound, 2)];
}

export async function readNightFixes(cwd: string): Promise<Fix[]> {
  const fixes = await readAllowlist(join(cwd, 'fixes.allowlist.json'));
  let data: unknown;
  try {
    data = JSON.parse(await readFile(join(cwd, 'fixes.older.json'), 'utf8')) as unknown;
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
    return fixes;
  }
  if (!object(data) || data.ownerApproved !== true) return fixes;
  const byCommit = new Map(fixes.map((fix) => [fix.commit, fix]));
  for (const fix of parseAllowlist(data)) if (!byCommit.has(fix.commit)) byCommit.set(fix.commit, fix);
  return [...byCommit.values()];
}

export interface QueueExecution {
  ledger: Ledger;
  queue: readonly NightItem[];
  execute(item: NightItem, resume: boolean): Promise<ItemOutcome>;
  /** A real deadline or denied paid-work admission; never sleep here. */
  stop(): string | undefined;
  spend(): number;
  progress(line: string): void;
  now?: () => number;
}

export async function runNightQueue({ ledger, queue, execute, stop, spend, progress, now = Date.now }: QueueExecution): Promise<string> {
  const history = ledger.read();
  const planned = history.find(({ kind }) => kind === 'night.queue')?.data;
  const ids = queue.map(({ id }) => id);
  if (planned === undefined) ledger.append('night.queue', { ids });
  else if (!object(planned) || JSON.stringify(planned.ids) !== JSON.stringify(ids)) throw new Error('The durable night queue does not match the approved plan.');
  const started = new Map<string, { at: number; micros: number }>();
  const finished = new Set<string>();
  for (const { kind, data, at } of history) {
    if (!object(data) || typeof data.id !== 'string') continue;
    if (kind === 'night.item-started' && typeof data.micros === 'number') started.set(data.id, { at, micros: data.micros });
    if (kind === 'night.item-result') finished.add(data.id);
  }
  for (const item of queue) {
    if (finished.has(item.id)) continue;
    const reason = stop();
    if (reason) return reason;
    const prior = started.get(item.id);
    const at = prior?.at ?? now();
    const micros = prior?.micros ?? spend();
    if (!prior) ledger.append('night.item-started', { id: item.id, micros }, at);
    progress(`${new Date(now()).toISOString()} | ${item.id} | ${item.question} | ${prior ? 'resume' : 'start'}`);
    let result: ItemOutcome;
    try {
      result = await execute(item, prior !== undefined);
    } catch (error) {
      result = { status: 'failed', reason: error instanceof Error ? error.message.slice(0, 320) : 'Item failed.' };
    }
    const elapsedMs = now() - at;
    const chargedMicros = spend() - micros;
    ledger.append('night.item-result', { id: item.id, round: item.round, question: item.question, ...result, elapsedMs, micros: chargedMicros });
    progress(`${new Date(now()).toISOString()} | ${item.id} | ${result.status} | ${result.reason} | ${elapsedMs} ms | $${(chargedMicros / 1e6).toFixed(6)}`);
  }
  return 'queue exhausted';
}
