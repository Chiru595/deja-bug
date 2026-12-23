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

function isData(value: unknown, depth = 0): value is Json {
  if (depth > 5) return false;
  if (value === null || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value) && Math.abs(value) <= 1e9;
  if (typeof value === 'string') return value.length <= 600 && !dangerousText(value);
  if (Array.isArray(value)) return value.length <= 30 && value.every((item: unknown) => isData(item, depth + 1));
  if (!object(value)) return false;
  const entries = Object.entries(value);
  return entries.length <= 30 && entries.every(([key, item]) => isData(key, depth + 1) && !key.startsWith('__') && isData(item, depth + 1));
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
export type CalculationFinding = { classification: 'functional'; suspect: Suspect } | { classification: 'security' | 'unclear' };

export function classifyCalculation(candidate: unknown, scope: Calculations, batch: readonly ReviewFix[], reads: ReadonlySet<string>): CalculationFinding {
  if (!object(candidate)) return { classification: 'unclear' };
  const { function: name, source, reason, proof, control, predictedWrong, expected } = candidate;
  if (candidate.classification === 'security' || (typeof reason === 'string' && securityClaim.test(reason))) return { classification: 'security' };
  const target = typeof name === 'string' ? scope.names.get(name) : undefined;
  if (candidate.classification !== 'functional' || !target || !reads.has(calculationId(target)) ||
      typeof source !== 'string' || !batch.some((fix) => fix.commit === source && Object.keys(fix.changes ?? {}).some((id) => id.startsWith(`${target.path}:`))) ||
      typeof reason !== 'string' || !reason.trim() || reason.length > 500 || dangerousText(reason) ||
      !Array.isArray(proof) || !Array.isArray(control) || !isData(proof) || !isData(control) || !isData(predictedWrong) || !isData(expected) ||
      proof.length !== control.length || proof.length !== target.exampleArgs.length ||
      proof.filter((input, i) => !isDeepStrictEqual(input, control[i])).length !== 1 || isDeepStrictEqual(predictedWrong, expected) ||
      JSON.stringify([proof, control, predictedWrong, expected]).length > 3500) return { classification: 'unclear' };
  const id = createHash('sha256').update(`calculation:${source}:${calculationId(target)}`).digest('hex').slice(0, 16);
  return { classification: 'functional', suspect: { id, source, cause: `${name}: ${reason}`, lesson: reason, refutation: reason,
    harm: 'wrong-result', proof, control, predictedWrong, expected, calculation: target } };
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
