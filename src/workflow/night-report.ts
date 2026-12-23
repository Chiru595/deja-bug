import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { object } from '../detectors/repeat.js';
import { readLedger } from '../ledger/ledger.js';
import type { LedgerEntry } from '../ledger/ledger.js';

export const nightFiles = { night: 'night-shift', trial: 'night-trial' } as const;
export type NightMode = keyof typeof nightFiles;
export function nightStem(mode: NightMode): string {
  const id = mode === 'trial' ? process.env.DEJA_TRIAL_ID : undefined;
  if (!id) return nightFiles[mode];
  if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(id)) throw new Error('DEJA_TRIAL_ID must be a short lowercase ledger label.');
  return `${nightFiles[mode]}-${id}`;
}
export const nightLedger = (cwd: string, mode: NightMode) => join(cwd, 'runs', `${nightStem(mode)}.lock`);

function records(cwd: string, mode: NightMode) {
  const path = nightLedger(cwd, mode);
  return existsSync(path) ? readLedger(path) : [];
}

export function outstandingNight(cwd: string): NightMode | undefined {
  return (['night', 'trial'] as const).map((mode) => {
    const entries = records(cwd, mode);
    const start = entries.findLast(({ kind }) => kind === 'night.started');
    return { mode, at: start && !entries.some(({ kind, sequence }) => sequence > start.sequence && kind === 'night.result') ? start.at : -1 };
  }).filter(({ at }) => at >= 0).sort((a, b) => b.at - a.at)[0]?.mode;
}

export function renderNightReport(mode: NightMode, entries: readonly LedgerEntry[]): string {
  const lines = [`# ${mode === 'night' ? 'Déjà Bug morning report' : 'Déjà Bug trial report'}`, ''];
  const start = entries.findLast(({ kind }) => kind === 'night.started');
  const finish = entries.findLast(({ kind, sequence }) => kind === 'night.result' && sequence > (start?.sequence ?? 0));
  const all = entries.flatMap(({ kind, at, data }) => object(data) ? [{ kind, at, data }] : []);
  const items = all.filter(({ kind }) => kind === 'night.item-result');
  const planned = all.find(({ kind }) => kind === 'night.queue')?.data.ids;
  const dollars = all.filter(({ kind }) => kind === 'budget.settled').reduce((total, { data }) => total + (typeof data.micros === 'number' ? data.micros : 0), 0);
  const unmeasured = all.filter(({ kind, data }) => kind === 'budget.settled' && data.known === false).length;
  const findings = all.filter(({ kind }) => kind === 'repeat.suspect');
  const screened = all.filter(({ kind }) => kind === 'repeat.screened').length;
  lines.push(`- Started: ${start ? new Date(start.at).toISOString() : 'not started'}`,
    `- End: ${finish ? new Date(finish.at).toISOString() : 'in progress or interrupted'}`,
    `- Items finished: ${items.length}/${Array.isArray(planned) ? planned.length : 0}`,
    `- Settled spend: $${(dollars / 1e6).toFixed(6)} (${unmeasured} conservatively charged call(s))`,
    `- Suspects admitted: ${findings.length}; screened out before testing: ${screened}`, '');
  const plain = (value: unknown) => String(value ?? '').replace(/[\r\n]/g, ' ').replaceAll('|', '\\|');
  lines.push('## Suspects', '');
  if (findings.length === 0) lines.push('No functional suspects were admitted.', '');
  for (const { data } of findings) {
    const stages = all.filter((row) => row.kind === 'repeat.stage' && row.data.runId === data.runId);
    const last = stages.at(-1)?.data;
    const state = last?.state;
    lines.push(`- ${plain(data.function ?? data.id)} (${plain(data.source)}): ${plain(last?.status)} — ${plain(object(state) ? state.reason : data.reason)}`);
    for (const { data: stage } of stages) lines.push(`  - ${plain(stage.stage)}: ${plain(stage.elapsedMs)} ms, $${(Number(stage.micros) / 1e6).toFixed(6)}`);
  }
  lines.push('', '## Screening attempts', '');
  for (const { kind, data } of all) {
    if (kind !== 'night.scout-screen' && kind !== 'night.scout-error') continue;
    const stage = all.find((row) => row.kind === 'repeat.stage' && row.data.runId === data.runId && row.data.stage === 'prove')?.data;
    const proof = data.reasonCode === 'admitted' ? plain(object(stage?.state) ? stage.state.reason : 'not run') : 'not run';
    lines.push(`- ${plain(data.question)}, attempt ${plain(data.attempt)}: ${plain(data.reasonCode ?? 'scout-error')}; proof: ${proof}; Scout: $${(Number(data.micros) / 1e6).toFixed(6)}`);
  }
  lines.push('', '## Outcomes and free work', '');
  for (const { kind, at, data } of all) {
    if (kind === 'night.item-result' && !['no-suspect', 'skipped'].includes(String(data.status)) ||
        kind === 'night.free' || kind === 'night.preflight-error' || kind === 'night.source-error' || kind === 'night.result') {
      lines.push(`- ${new Date(at).toISOString()} — ${plain(data.question ?? data.task ?? kind)}: ${plain(data.status)} ${plain(data.reason)}${data.pr ? ` (PR #${data.pr})` : ''}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

export async function writeNightReport(cwd: string, mode: NightMode) {
  const report = renderNightReport(mode, records(cwd, mode));
  await writeFile(join(cwd, 'runs', `${nightStem(mode)}.report.md`), report, 'utf8');
  return report;
}

export function showNightReport(cwd: string, mode: NightMode): string {
  return renderNightReport(mode, records(cwd, mode));
}
