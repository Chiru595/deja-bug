import { object } from '../detectors/repeat.js';
import type { Json, Ledger } from '../ledger/ledger.js';
import { validPull } from './sonar.js';
import type { GateVerdict, PullHead, SonarIssue } from './sonar.js';

export type GateResult = { status: 'merged' | 'gated' | 'gate-unavailable' | 'dropped'; reason: string; pr?: number };
export interface GateWork {
  publish(repair: boolean): Promise<PullHead>;
  scan(pull: PullHead): Promise<GateVerdict>;
  /** Must re-check the function-body restriction and all proof conditions before returning true. */
  repair(issues: readonly SonarIssue[]): Promise<boolean>;
  merge?(pull: PullHead): Promise<void>;
}

/** Do not retry an interrupted paid repair, and never merge against an older PR head. */
export async function gateFix(ledger: Ledger, key: string, expectedFork: string, work: GateWork): Promise<GateResult> {
  const get = (kind: string) => ledger.read().flatMap((entry) => entry.kind === kind && object(entry.data) && entry.data.key === key ? [entry.data] : []);
  const final = get('gate.result').at(-1)?.result as unknown as GateResult | undefined;
  if (final) return final;
  let pull: PullHead | undefined;
  const finish = (status: GateResult['status'], reason: string) => {
    const result: GateResult = { status, reason, ...(pull ? { pr: pull.number } : {}) };
    ledger.append('gate.result', { key, result: result as unknown as Json });
    return result;
  };
  const assertPull = (value: PullHead) => {
    if (!validPull(value) || value.fork !== expectedFork) throw new Error('Gate rejected an unexpected fork or PR identity.');
  };
  try {
    const previous = get('gate.published');
    pull = previous.at(-1)?.pull as unknown as PullHead | undefined;
    if (!pull) {
      pull = await work.publish(false);
      assertPull(pull);
      ledger.append('gate.published', { key, pull: pull as unknown as Json });
    }
    assertPull(pull);
    let count = get('gate.repair-started').length;
    const latestRepair = get('gate.repair-started').at(-1);
    if (latestRepair?.sha === pull.sha) return finish('gate-unavailable', 'A repair was interrupted or not published; no merge attempted.');
    for (;;) {
      const sha = pull.sha;
      let verdict = get('gate.scan').find((entry) => entry.sha === sha)?.verdict as unknown as GateVerdict | undefined;
      if (!verdict) {
        verdict = await work.scan(pull);
        ledger.append('gate.scan', { key, sha, verdict: verdict as unknown as Json });
      }
      if (verdict.status === 'gate-unavailable') return finish('gate-unavailable', verdict.reason);
      if (verdict.status === 'passed') {
        if (!work.merge) return finish('gated', 'SonarQube passed on the exact PR head; the trial left the PR open.');
        await work.merge(pull);
        return finish('merged', 'SonarQube passed on the exact PR head.');
      }
      if (count >= 2) return finish('dropped', 'The gate still failed after two repair attempts. The PR was left open.');
      if (verdict.issues.length === 0) return finish('gate-unavailable', 'The gate failed without actionable PR issues. The PR was left open.');
      count += 1;
      ledger.append('gate.repair-started', { key, sha, attempt: count });
      if (!await work.repair(verdict.issues)) return finish('dropped', 'The repair did not preserve scope and proof. The PR was left open.');
      const revised = await work.publish(true);
      assertPull(revised);
      if (revised.number !== pull.number || revised.branch !== pull.branch || revised.sha === sha) throw new Error('Repair publication did not update the same PR.');
      pull = revised;
      ledger.append('gate.published', { key, pull: pull as unknown as Json });
    }
  } catch (error) {
    return finish('gate-unavailable', error instanceof Error ? error.message.slice(0, 300) : 'Gate or publication failed.');
  }
}
