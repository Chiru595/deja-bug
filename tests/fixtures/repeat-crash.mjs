import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { mock } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { URL } from 'node:url';

const [, , cwd, mode, interrupt] = process.argv;
const parserFile = 'mealie/services/parser_services/brute/process.py';
const symbol = 'parse_fraction';
const id = `${parserFile}:${symbol}`;
const original = 'def parse_fraction(text):\n    return 0\n';
const fix = { commit: '012345678', title: 'Recipe fraction', date: '2026-10-01', before: '', after: '', changes: { [id]: { before: 'old', after: 'new' } } };
const draft = { classification: 'functional', source: fix.commit, function: symbol, proof: ['2/4'], control: ['1/2'],
  reason: 'One recipe fraction produced a wrong amount after reading the calculation.', predictedWrong: 0, expected: 0.5 };
const log = (event) => appendFileSync(join(cwd, 'invocations.log'), `${event}\n`);
const pause = async (stage) => {
  if (mode === 'start' && interrupt === stage) {
    process.send({ stage });
    await setTimeout(120_000);
  }
};
const url = (path) => new URL(`../../dist/${path}.js`, import.meta.url).href;
const named = (path, namedExports) => mock.module(url(path), { namedExports });
// Real CLI, Omega workflow, ledger, guard generation, and proof runner. Only external boundaries are replaced.
named('local-command', { localCommand: async (program, args) => {
  if (program === 'docker' || args[0] === 'diff') return { exitCode: 0, stdout: '' };
  if (args[0] === 'remote') return { exitCode: 0, stdout: 'https://github.com/owner/fixture.git' };
  if (args[0] === 'rev-parse') return { exitCode: 0, stdout: fix.commit.padEnd(40, '0') };
  if (args[0] === 'worktree') {
    const root = args[3];
    mkdirSync(dirname(join(root, parserFile)), { recursive: true });
    mkdirSync(join(root, 'tests'), { recursive: true });
    writeFileSync(join(root, parserFile), original);
    return { exitCode: 0, stdout: '' };
  }
  throw new Error('Unexpected command');
} });
named('detectors/calculation-ast', { inspectCalculation: async () => ({ [id]: original }), checkCalculationBody: async () => true });
const detectors = await import(url('detectors/calculation'));
named('detectors/calculation', { ...detectors, takeCalculationBatch: async (ledger) => ledger.read().some(({ kind }) => kind === 'repeat.scanned') ? [] : [fix] });
named('agents/repeat-agents', { openAIProvider: () => null, repeatAgents: () => ({
  calculationScout: async () => {
    log('scout');
    return { suspects: [draft], fixReads: new Set([fix.commit]), functionReads: new Set([id]) };
  },
  skeptic: async () => {
    log('skeptic');
    return { verdict: 'accepted', basis: 'past-fix', reference: fix.commit, reason: 'Reviewed confidence fix.' };
  },
}) });
named('workers/tirion', { createTirionWorker: (budget) => async (request) => {
  log(request.agent);
  const reservation = budget.reserve(request);
  if (!reservation.allowed) throw new Error(reservation.reason);
  if (request.agent === 'fixer') {
    const path = join(request.worktree, parserFile);
    if (readFileSync(path, 'utf8') !== original) throw new Error('Fix did not start in a fresh worktree');
    writeFileSync(path, original.replace('return 0', 'return 0.5'));
    await pause('fix');
  }
  budget.settle(reservation.id, { outcome: 'success', usage: { source: 'tirion', estimatedUsdMicros: 1000 } });
  return { status: 'succeeded', finalText: 'namespace' };
} });
named('proof/docker', { dockerProofAdapter: async (root) => ({
  root,
  case: async (node, condition) => {
    const line = readFileSync(join(root, node.split('::')[0]), 'utf8').split('\n').findIndex((text) => text.includes('# PROOF')) + 1;
    const bug = condition[0] === '2/4' && readFileSync(join(root, parserFile), 'utf8') === original;
    if (bug) await pause('prove');
    return { kind: bug ? 'proof' : 'pass', line, setup: 'build', observed: bug ? 0 : 0.5, expected: 0.5 };
  },
  related: async () => true,
}) });
process.chdir(cwd);
process.argv.splice(2, Infinity, ...(mode === 'start' ? ['run', '--once'] : ['resume']));
await import(url('cli'));
