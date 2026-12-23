import { createHash } from 'node:crypto';
import { open, readFile, realpath } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { isAbsolute, relative, resolve } from 'node:path';
import type { Json } from '../ledger/ledger.js';

export type Observation =
  | { kind: 'pass' | 'proof'; line: number; setup: string; observed: Json; expected: Json }
  | { kind: 'setup' }
  | { kind: 'invalid'; reason: string };

export interface ProofAdapter {
  root: string;
  case(nodeId: string, condition: Json): Promise<Observation>;
  related(targets: readonly string[]): Promise<boolean>;
}

export interface ProofPlan {
  nodeId: string;
  proof: Json;
  control: Json;
  predictedWrong: Json;
  expected: Json;
}

export type SkepticFinding =
  | { verdict: 'accepted'; basis: 'past-fix' | 'pr-claim' | 'majority-rule'; reference: string; reason: string }
  | { verdict: 'unsure' | 'rejected'; reason: string };

interface Rejected { status: 'dropped' | 'needs_you'; reason: string }
interface Candidate { status: 'ready-for-skeptic'; plan: ProofPlan; line: number; hash: string; setup: string }

const testFile = /^tests\/(?:[\w.-]+\/)*[\w.-]+\.py$/;
const nodeName = /^test_\w+$/;
const equal = isDeepStrictEqual;

function testPath(nodeId: string): string {
  const [file, node, ...rest] = nodeId.split('::');
  if (!file || !testFile.test(file) || file.split('/').some((part) => part === '.' || part === '..') ||
      !node || !nodeName.test(node) || rest.length !== 0) throw new Error('Expected a tests/...py::test_name node.');
  return file;
}

async function source(adapter: ProofAdapter, file: string): Promise<{ text: string; hash: string }> {
  const root = await realpath(adapter.root);
  const path = await realpath(resolve(root, file));
  const inside = relative(root, path);
  if (inside === '..' || inside.startsWith('../') || inside.startsWith('..\\') || isAbsolute(inside)) {
    throw new Error('Test file is outside the worktree.');
  }
  const bytes = await readFile(path);
  return { text: bytes.toString('utf8'), hash: createHash('sha256').update(bytes).digest('hex') };
}

function dropped(reason: string): Rejected {
  return { status: 'dropped', reason };
}

async function checkThree(adapter: ProofAdapter, plan: ProofPlan, condition: Json, kind: 'proof' | 'pass', line: number,
  sameSetup?: string): Promise<{ setup: string } | Rejected> {
  let setup = sameSetup;
  for (let index = 1; index <= 3; index += 1) {
    const observed = await adapter.case(plan.nodeId, condition);
    if (observed.kind === 'setup') return dropped(`SETUP: ${kind} run ${index} failed outside the marked assertion.`);
    if (observed.kind === 'invalid') return dropped(`Invalid ${kind} run ${index}: ${observed.reason}`);
    if (observed.kind !== kind || observed.line !== line || !observed.setup ||
        !equal(observed.expected, plan.expected) || !equal(observed.observed, kind === 'proof' ? plan.predictedWrong : plan.expected)) {
      return dropped(`${kind} run ${index} did not match the recorded assertion and value.`);
    }
    if (setup !== undefined && setup !== observed.setup) return dropped('Proof and control did not use the same setup function.');
    setup = observed.setup;
  }
  return { setup: setup ?? '' };
}

/** Record the prediction before collecting any Docker observations. */
export async function prove(adapter: ProofAdapter, request: ProofPlan, predictionFile: string): Promise<Candidate | Rejected> {
  const plan = structuredClone(request);
  if (equal(plan.proof, plan.control) || equal(plan.predictedWrong, plan.expected)) {
    return dropped('Expected distinct proof/control conditions and wrong/right values.');
  }
  const file = testPath(plan.nodeId);
  const before = await source(adapter, file);
  const marks = before.text.split(/\r?\n/).flatMap((line, index) => /# PROOF\s*$/.test(line) ? [index + 1] : []);
  const [line] = marks;
  if (marks.length !== 1 || line === undefined) return dropped('Expected exactly one marked PROOF line.');
  const prediction = await open(predictionFile, 'wx', 0o600);
  try {
    await prediction.writeFile(`${JSON.stringify({ plan, line, hash: before.hash })}\n`);
    await prediction.sync();
  } finally {
    await prediction.close();
  }
  const proof = await checkThree(adapter, plan, plan.proof, 'proof', line);
  if ('status' in proof) return proof;
  const control = await checkThree(adapter, plan, plan.control, 'pass', line, proof.setup);
  if ('status' in control) return control;
  if ((await source(adapter, file)).hash !== before.hash) return dropped('The test changed during the before runs.');
  return { status: 'ready-for-skeptic', plan, line, hash: before.hash, setup: proof.setup };
}

export async function verifyFix(adapter: ProofAdapter, before: Candidate, skeptic: SkepticFinding, related: readonly string[]):
  Promise<Rejected | { status: 'confirmed'; reason: string }> {
  if (skeptic.verdict === 'unsure') return { status: 'needs_you', reason: skeptic.reason };
  if (skeptic.verdict !== 'accepted') return dropped(skeptic.reason);
  if (!skeptic.reference.trim() || !skeptic.reason.trim() || !['past-fix', 'pr-claim', 'majority-rule'].includes(skeptic.basis)) {
    return dropped('The Skeptic did not cite why the behavior is wrong.');
  }
  if (related.length === 0) return dropped('No related tests were selected.');
  for (const target of related) {
    if (target.includes('::')) testPath(target);
    else testPath(`${target}::test_related`);
  }
  const { plan, hash, setup, line } = before;
  const file = testPath(plan.nodeId);
  if ((await source(adapter, file)).hash !== hash) return dropped('The fix changed the test file.');
  for (const condition of [plan.proof, plan.control]) {
    const result = await checkThree(adapter, plan, condition, 'pass', line, setup);
    if ('status' in result) return result;
  }
  if (!(await adapter.related(related))) return dropped('Related tests failed.');
  if ((await source(adapter, file)).hash !== hash) return dropped('The test changed during the after runs.');
  return { status: 'confirmed', reason: skeptic.reason };
}
