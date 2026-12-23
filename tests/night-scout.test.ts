import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { NightScoutFormatError } from '../src/agents/repeat-agents.js';
import type { ScoutResult } from '../src/agents/repeat-agents.js';
import { format, security, unclear } from '../src/detectors/calculation.js';
import type { CalculationFinding } from '../src/detectors/calculation.js';
import { Ledger } from '../src/ledger/ledger.js';
import { nightLedger, renderNightReport } from '../src/workflow/night-report.js';
import { reviewNightScout } from '../src/workflow/night-scout.js';

const hidden = 'REJECTED-CANDIDATE-TEXT';
const reply: ScoutResult = { suspects: [{ reason: hidden }], reads: new Set(), fixReads: new Set() };

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'night Scout diagnostics '));
  const ledger = Ledger.open(join(root, 'test.lock'));
  let micros = 0;
  const invoke = vi.fn<Parameters<typeof reviewNightScout>[0]['invoke']>(async () => { micros += 100; return reply; });
  const screen = vi.fn<Parameters<typeof reviewNightScout>[0]['screen']>();
  return {
    ledger, invoke, screen, run: () => reviewNightScout({ runId: 'item', question: 'promise', ledger, invoke, screen, spend: () => micros }),
    close: () => { ledger.close(); rmSync(root, { recursive: true, force: true }); },
  };
}

it('sends the first format code only once and logs the cost and outcome of both answers', async () => {
  const trial = setup();
  try {
    trial.screen.mockReturnValueOnce(format('quote-not-found')).mockReturnValueOnce(format('quote-size'));
    expect(await trial.run()).toBe(reply);
    expect(trial.invoke.mock.calls).toEqual([[undefined], ['quote-not-found']]);
    const screens = trial.ledger.read().filter(({ kind }) => kind === 'night.scout-screen');
    expect(screens.map(({ data }) => data)).toMatchObject([
      { attempt: 1, reasonCode: 'quote-not-found', micros: 100 }, { attempt: 2, reasonCode: 'quote-size', micros: 100 },
    ]);
    const report = renderNightReport('trial', trial.ledger.read());
    expect(report).toContain('quote-not-found; proof: not run; Scout: $0.000100');
    expect(report).not.toContain(hidden);
    trial.screen.mockReturnValueOnce(format('quote-not-found'));
    await trial.run();
    expect(trial.invoke.mock.calls).toEqual([[undefined], ['quote-not-found'], [undefined]]);
  } finally { trial.close(); }
});

it('allows one malformed-envelope correction but records and fails if both envelopes are malformed', async () => {
  const trial = setup();
  try {
    trial.invoke.mockRejectedValueOnce(new NightScoutFormatError()).mockRejectedValueOnce(new NightScoutFormatError());
    await expect(trial.run()).rejects.toThrow('Invalid night Scout result.');
    expect(trial.invoke.mock.calls).toEqual([[undefined], ['response-invalid']]);
    expect(trial.screen).not.toHaveBeenCalled();
    expect(trial.ledger.read().filter(({ kind }) => kind === 'night.scout-screen').map(({ data }) => data)).toMatchObject([
      { attempt: 1, reasonCode: 'response-invalid' }, { attempt: 2, reasonCode: 'response-invalid' },
    ]);
  } finally { trial.close(); }
});

it.each<[string, CalculationFinding]>([
  ['security', security()], ['explicit uncertainty', unclear('unclear')], ['unread evidence', unclear('source-unread')], ['unsafe data', unclear('data-unsafe')],
])('does not offer a correction for %s', async (_label, finding) => {
  const trial = setup();
  try {
    trial.screen.mockReturnValue(finding);
    expect(await trial.run()).toBe(reply);
    expect(trial.invoke).toHaveBeenCalledOnce();
    expect(trial.ledger.read()[0]).toMatchObject({ kind: 'night.scout-screen', data: { reasonCode: 'reasonCode' in finding ? finding.reasonCode : '' } });
    expect(JSON.stringify(trial.ledger.read())).not.toContain(hidden);
    if (finding.classification === 'security') {
      expect((await trial.run()).suspects).toEqual([{ classification: 'security' }]);
      expect(trial.invoke).toHaveBeenCalledOnce();
    }
  } finally { trial.close(); }
});

it('does not overwrite previous trial ledgers or affect the six-hour ledger when using a label', () => {
  vi.stubEnv('DEJA_TRIAL_ID', 'fresh-screening');
  try {
    expect(nightLedger('root', 'trial')).toBe(join('root', 'runs', 'night-trial-fresh-screening.lock'));
    expect(nightLedger('root', 'night')).toBe(join('root', 'runs', 'night-shift.lock'));
    vi.stubEnv('DEJA_TRIAL_ID', '../outside');
    expect(() => nightLedger('root', 'trial')).toThrow('short lowercase ledger label');
  } finally { vi.unstubAllEnvs(); }
});
