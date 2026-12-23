import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { mock } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { URL } from 'node:url';

const [, , cwd, mode, interrupt] = process.argv;
const parserFile = 'mealie/services/parser_services/ingredient_parser.py';
const parserTest = 'tests/unit_tests/services_tests/ingredient_parser/test_nlp_parser.py';
const original = 'class NLPParser(ABCIngredientParser):\n    def _extract_note(self):\n        confidence = sum(confidences) / len(confidences) if confidences else 0\n        return confidence\n    def parse(self):\n        note = self._extract_note()\n';
const fix = { commit: '012345678', title: 'Note confidence', date: '2026-10-01', before: 'before', after: 'after' };
const proof = { note: 'chopped', noteScore: 0.8, extra: '30 ml', extraScore: 0.2 };
const draft = { classification: 'functional', source: fix.commit, location: 'NLPParser._extract_note', effect: 'note-confidence',
  cause: 'note confidence formula', lesson: 'Keep ingredient note confidence when adding a measurement.',
  refutation: 'The caller still uses the averaging formula.', harm: 'wrong-result', proof,
  control: { ...proof, extra: null }, predictedWrong: 0.5, expected: 0.8 };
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
    mkdirSync(dirname(join(root, parserTest)), { recursive: true });
    writeFileSync(join(root, parserFile), original);
    writeFileSync(join(root, parserTest), '    assert parsed.confidence == 0\n');
    return { exitCode: 0, stdout: '' };
  }
  throw new Error('Unexpected command');
} });
const detectors = await import(url('detectors/repeat'));
named('detectors/repeat', { ...detectors, takeBatch: async (ledger) => ledger.read().some(({ kind }) => kind === 'repeat.scanned') ? [] : [fix] });
named('agents/repeat-agents', { openAIProvider: () => null, repeatAgents: () => ({
  scout: async () => {
    log('scout');
    return { suspects: [draft], fixReads: new Set([fix.commit]), reads: new Set(['current', 'caller', 'related-test']) };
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
    writeFileSync(path, original.replace('sum(confidences) / len(confidences)', 'max(confidences)'));
    await pause('fix');
  }
  budget.settle(reservation.id, { outcome: 'success', usage: { source: 'tirion', estimatedUsdMicros: 1000 } });
  return { status: 'succeeded', finalText: 'namespace' };
} });
named('proof/docker', { dockerProofAdapter: async (root) => ({
  root,
  case: async (node, condition) => {
    const line = readFileSync(join(root, node.split('::')[0]), 'utf8').split('\n').findIndex((text) => text.includes('# PROOF')) + 1;
    const bug = condition.extra !== null && readFileSync(join(root, parserFile), 'utf8') === original;
    if (bug) await pause('prove');
    return { kind: bug ? 'proof' : 'pass', line, setup: 'build', observed: bug ? 0.5 : 0.8, expected: 0.8 };
  },
  related: async () => true,
}) });
process.chdir(cwd);
process.argv.splice(2, Infinity, ...(mode === 'start' ? ['run', '--once'] : ['resume']));
await import(url('cli'));
