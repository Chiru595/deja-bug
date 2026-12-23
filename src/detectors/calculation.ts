import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import type { Json, Ledger } from '../ledger/ledger.js';
import { object, securityClaim } from './repeat.js';
import type { Fix, ReviewFix, Suspect } from './repeat.js';
import type { ApprovedScope } from './reviewed-functions.js';
import { inspectCalculation } from './calculation-ast.js';

export interface Calculation {
  module: string;
  path: string;
  function: string;
  exampleArgs: Json[];
  instance: boolean;
  normalization: 'json' | 'unit' | 'duration';
}

export const calculationId = ({ path, function: symbol }: Calculation) => `${path}:${symbol}`;
function dangerousText(value: string): boolean {
  return value.includes('\0') || /[<>\\]/.test(value) || /\w+:\/\/|file:/i.test(value) ||
    /(?:^|[\s/])\.\.(?:[/\s]|$)|^\/[\w/]/.test(value) || /&(?:amp;)*(?:lt|gt|#0*6[02]|#x0*3[ce]);?/i.test(value);
}

const dataLimits = { depth: 5, text: 600, entries: 30, number: 1e9, combined: 3500, reason: 500 } as const;
export const scoutLimits = dataLimits;

function dataIssue(value: unknown, depth = 0): 'data-too-large' | 'data-unsafe' | undefined {
  if (depth > dataLimits.depth) return 'data-too-large';
  if (value === null || typeof value === 'boolean') return;
  if (typeof value === 'number') return !Number.isFinite(value) ? 'data-unsafe' : Math.abs(value) > dataLimits.number ? 'data-too-large' : undefined;
  if (typeof value === 'string') return dangerousText(value) ? 'data-unsafe' : value.length > dataLimits.text ? 'data-too-large' : undefined;
  if (Array.isArray(value)) {
    const issues = value.map((item: unknown) => dataIssue(item, depth + 1));
    return issues.includes('data-unsafe') ? 'data-unsafe' : issues.includes('data-too-large') || value.length > dataLimits.entries ? 'data-too-large' : undefined;
  }
  if (!object(value)) return 'data-unsafe';
  const entries = Object.entries(value);
  const issues = entries.flatMap(([key, item]) => [dataIssue(key, depth + 1), dataIssue(item, depth + 1)]);
  return entries.some(([key]) => key.startsWith('__')) || issues.includes('data-unsafe') ? 'data-unsafe' :
    issues.includes('data-too-large') || entries.length > dataLimits.entries ? 'data-too-large' : undefined;
}

function isData(value: unknown, depth = 0): value is Json {
  return dataIssue(value, depth) === undefined;
}

export async function readCalculations(path: string, approved: ApprovedScope) {
  const source = await readFile(path, 'utf8');
  const parsed: unknown = JSON.parse(source);
  if (!object(parsed) || !Array.isArray(parsed.functions) || parsed.functions.length === 0) throw new Error('Invalid calculation manifest.');
  const functions = new Map<string, Calculation>();
  const names = new Map<string, Calculation>();
  for (const value of parsed.functions as unknown[]) {
    if (!object(value) || typeof value.path !== 'string' || typeof value.module !== 'string' || typeof value.function !== 'string' ||
        !/^mealie(?:\.[a-zA-Z_]\w*)+$/.test(value.module) || `${value.module.replaceAll('.', '/')}.py` !== value.path ||
        !/^[a-zA-Z_]\w*(?:\.[a-zA-Z_]\w*)?$/.test(value.function) || !approved.has(value.path, value.function) ||
        !Array.isArray(value.exampleArgs) || !isData(value.exampleArgs) || names.has(value.function)) throw new Error('Invalid or unapproved calculation manifest entry.');
    const instance = value.module === 'mealie.services.parser_services.parser_utils.unit_utils' &&
      (value.function === 'UnitConverter.convert' || value.function === 'UnitConverter.merge');
    const normalization = instance ? 'unit' : value.module === 'mealie.services.scraper.cleaner' && value.function === 'parse_duration' ? 'duration' : 'json';
    const entry: Calculation = { path: value.path, module: value.module, function: value.function, exampleArgs: value.exampleArgs, instance, normalization };
    functions.set(calculationId(entry), entry);
    names.set(entry.function, entry);
  }
  return { digest: createHash('sha256').update(approved.digest).update(source).digest('hex'), functions, names };
}

export type Calculations = Awaited<ReturnType<typeof readCalculations>>;
export type FormatReason = 'response-invalid' | 'candidate-invalid' | 'classification-invalid' | 'reason-missing' | 'reason-too-long' | 'reason-format' |
  'arguments-invalid' | 'arguments-arity' | 'arguments-not-one-difference' | 'results-identical' | 'result-missing' | 'data-too-large' |
  'quote-missing' | 'quote-size' | 'quote-not-found' | 'peers-invalid' | 'source-invalid' | 'input-kind';
export type RejectionReason = FormatReason | 'unclear' | 'function-out-of-scope' | 'function-unread' | 'source-unread' | 'peers-unread' | 'data-unsafe';
export type CalculationFinding = { classification: 'functional'; suspect: Suspect } | { classification: 'security'; reasonCode: 'security' } |
  { classification: 'unclear'; reasonCode: RejectionReason; correction?: FormatReason };
export const unclear = (reasonCode: RejectionReason): CalculationFinding => ({ classification: 'unclear', reasonCode });
export const format = (reasonCode: FormatReason): CalculationFinding => ({ classification: 'unclear', reasonCode, correction: reasonCode });
export const security = (): CalculationFinding => ({ classification: 'security', reasonCode: 'security' });

export function classifyCalculation(candidate: unknown, scope: Calculations, batch: readonly ReviewFix[], reads: ReadonlySet<string>): CalculationFinding {
  const checked = checkCalculationCandidate(candidate, scope, reads);
  if ('classification' in checked) return checked;
  const { target, source, reason, proof, control, predictedWrong, expected } = checked;
  if (typeof source !== 'string' || !batch.some((fix) => fix.commit === source && Object.keys(fix.changes ?? {}).some((id) => id.startsWith(`${target.path}:`)))) {
    return format('source-invalid');
  }
  const id = createHash('sha256').update(`calculation:${source}:${calculationId(target)}`).digest('hex').slice(0, 16);
  return { classification: 'functional', suspect: { id, source, cause: `${target.function}: ${reason}`, lesson: reason, refutation: reason,
    harm: 'wrong-result', proof, control, predictedWrong, expected, calculation: target } };
}

function checkCalculationCandidate(candidate: unknown, scope: Calculations, reads: ReadonlySet<string>) {
  if (!object(candidate)) return format('candidate-invalid');
  const { function: name, source, reason, proof, control, predictedWrong, expected } = candidate;
  if (candidate.classification === 'security' || (typeof reason === 'string' && securityClaim.test(reason))) return security();
  if (candidate.classification === 'unclear') return unclear('unclear');
  if (candidate.classification !== 'functional') return format('classification-invalid');
  const target = typeof name === 'string' ? scope.names.get(name) : undefined;
  if (!target) return unclear('function-out-of-scope');
  if (!reads.has(calculationId(target))) return unclear('function-unread');
  const values = [proof, control, predictedWrong, expected];
  if (values.some((value) => value !== undefined && dataIssue(value) === 'data-unsafe')) return unclear('data-unsafe');
  if (typeof reason !== 'string' || !reason.trim()) return format('reason-missing');
  if (reason.length > dataLimits.reason) return format('reason-too-long');
  if (dangerousText(reason)) return format('reason-format');
  if (!Array.isArray(proof) || !Array.isArray(control)) return format('arguments-invalid');
  if (predictedWrong === undefined || expected === undefined) return format('result-missing');
  if (!isData(proof) || !isData(control) || !isData(predictedWrong) || !isData(expected)) return format('data-too-large');
  if (proof.length !== control.length || proof.length !== target.exampleArgs.length) return format('arguments-arity');
  if (proof.filter((input, i) => !isDeepStrictEqual(input, control[i])).length !== 1) return format('arguments-not-one-difference');
  if (isDeepStrictEqual(predictedWrong, expected)) return format('results-identical');
  if (JSON.stringify(values).length > dataLimits.combined) return format('data-too-large');
  return { target, source, reason, proof, control, predictedWrong, expected };
}

export async function takeCalculationBatch(ledger: Ledger, repo: string, fixes: readonly Fix[], scope: Calculations,
  current: Readonly<Record<string, string>>): Promise<ReviewFix[]> {
  const used = new Set(ledger.read().flatMap(({ kind, data }) =>
    (kind === 'repeat.scanned' || kind === 'repeat.skipped') && object(data) && typeof data.commit === 'string' ? [data.commit] : []));
  const selected: ReviewFix[] = [];
  // Only inspect definitions available at the pinned target revision.
  const entries = [...scope.functions].flatMap(([id, item]) => Object.hasOwn(current, id) ? [[item.path, item.function]] : []);
  for (const fix of fixes) {
    if (used.has(fix.commit)) continue;
    const changes = securityClaim.test(fix.title) ? {} : await inspectCalculation(repo, 'history', fix.commit, JSON.stringify(entries));
    if (Object.keys(changes).length === 0) {
      ledger.append('repeat.skipped', { commit: fix.commit, reason: 'No reviewed calculation change in scope.' });
      continue;
    }
    const reviewed: NonNullable<ReviewFix['changes']> = {};
    for (const [id, value] of Object.entries(changes)) {
      if (!scope.functions.has(id) || !Object.hasOwn(current, id) || !object(value) || typeof value.before !== 'string' || typeof value.after !== 'string') {
        throw new Error('Invalid scoped calculation history.');
      }
      reviewed[id] = { before: value.before, after: value.after };
    }
    selected.push({ ...fix, before: '', after: '', changes: reviewed });
    if (selected.length === 3) return selected;
  }
  return selected;
}
