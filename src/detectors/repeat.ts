import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { Json, Ledger } from '../ledger/ledger.js';
import { localCommand } from '../local-command.js';
import type { ApprovedScope } from './reviewed-functions.js';
import type { Calculation } from './calculation.js';

export const parserFile = 'mealie/services/parser_services/ingredient_parser.py';
export const parserTest = 'tests/unit_tests/services_tests/ingredient_parser/test_nlp_parser.py';
export const parserSymbol = 'NLPParser._extract_note';
const security = /\b(?:auth(?:entication|ori[sz]ation)?|accounts?|tenan\w*|groups?|households?|permissions?|access|credentials?|secrets?|tokens?|passwords?|injec\w*|traversal|file\s*paths?|networks?|http|requests?|sockets?|database|sql|uploads?|downloads?|execution|csrf|xss)\b/i;
export const securityClaim = /\b(?:auth(?:entication|ori[sz]ation)?|accounts?|tenant\w*|permissions?|credentials?|secrets?|passwords?|injec\w*|traversal|file\s*paths?|network(?:ing| requests?| access)?|sockets?|csrf|xss|(?:cross|other|another)[ -]+(?:groups?|households?)|(?:access|refresh|session|auth) tokens?|unauthori[sz]ed)\b/i;
const functional = /\b(?:ingredients?|notes?|confidence|measurements?|amounts?|quantit(?:y|ies)|format(?:ting)?|averag\w*)\b/i;

export interface Fix { commit: string; date: string; title: string }
export interface ReviewFix extends Fix { before: string; after: string; changes?: Record<string, { before: string; after: string }> }
export type Classification = 'functional' | 'security' | 'unclear';
export type Harm = 'wrong-result' | 'broken-feature' | 'wrong-error';
export type ReviewPart = 'current' | 'caller' | 'related-test';
export type NoteCase = { note: string | null; noteScore: number; extra: string | null; extraScore: number };
interface BaseSuspect {
  id: string;
  source: string;
  cause: string;
  lesson: string;
  refutation: string;
  harm: Harm;
  grounding?: { basis: 'pr-claim' | 'majority-rule'; reference: string };
}

export type Suspect = BaseSuspect & (
  { calculation?: never; proof: NoteCase; control: NoteCase; predictedWrong: number; expected: number } |
  { calculation: Calculation; proof: Json[]; control: Json[]; predictedWrong: Json; expected: Json }
);

export function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export async function readAllowlist(path: string): Promise<Fix[]> {
  return parseAllowlist(JSON.parse(await readFile(path, 'utf8')) as unknown);
}

export function parseAllowlist(data: unknown): Fix[] {
  if (!object(data) || !Array.isArray(data.fixes) || data.fixes.length === 0) throw new Error('Invalid fixes allowlist.');
  const ids = new Set<string>();
  return data.fixes.map((row: unknown) => {
    if (!object(row) || typeof row.commit !== 'string' || !/^[0-9a-f]{9,40}$/.test(row.commit) || ids.has(row.commit) ||
        typeof row.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(row.date) || !text(row.title)) {
      throw new Error('Invalid or duplicate fixes allowlist entry.');
    }
    ids.add(row.commit);
    return { commit: row.commit, date: row.date, title: row.title };
  });
}

export function noteMethod(file: string): string {
  const lines = file.replaceAll('\r\n', '\n').split('\n');
  const header = lines.indexOf('class NLPParser(ABCIngredientParser):');
  const index = lines.findIndex((line, i) => i > header && line.startsWith('    def _extract_note('));
  if (header < 0 || index < 0 || lines.slice(header + 1, index).some((line) => /^\S/.test(line))) return '';
  const end = lines.findIndex((line, i) => i > index && (/^ {4}(?:@|def )/.test(line) || /^\S/.test(line)));
  return lines.slice(index, end < 0 ? undefined : end).join('\n').trimEnd();
}

async function git(root: string, args: string[]): Promise<string> {
  const value = await localCommand('git', args, { cwd: root, timeout: 10_000 });
  if (value.exitCode !== 0) throw new Error('Could not read a reviewed fix from local Git history.');
  return value.stdout;
}

/** The reviewed list is an upper bound; the pilot additionally requires the isolated note-calculation surface. */
export async function takeBatch(ledger: Ledger, root: string, fixes: readonly Fix[]): Promise<ReviewFix[]> {
  const used = new Set(ledger.read().flatMap(({ kind, data }) => {
    if ((kind === 'repeat.scanned' || kind === 'repeat.skipped') && object(data) && typeof data.commit === 'string') return [data.commit];
    return [];
  }));
  const selected: ReviewFix[] = [];
  for (const fix of fixes) {
    if (used.has(fix.commit)) continue;
    let before = '';
    let after = '';
    if (!security.test(fix.title)) {
      const paths = [...new Set((await git(root, ['diff-tree', '--no-commit-id', '-r', '--name-only', '-z', fix.commit])).split('\0').filter(Boolean))];
      if (paths.length === 2 && paths.includes(parserFile) && paths.includes(parserTest)) {
        before = noteMethod(await git(root, ['show', `${fix.commit}^:${parserFile}`]));
        after = noteMethod(await git(root, ['show', `${fix.commit}:${parserFile}`]));
      }
    }
    if (!before || !after || before === after || security.test(before) || security.test(after)) {
      ledger.append('repeat.skipped', { commit: fix.commit, reason: 'Outside the reviewed functional note-calculation pilot.' });
      continue;
    }
    selected.push({ ...fix, before, after });
    if (selected.length === 3) break;
  }
  return selected;
}

function text(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= 500;
}

function score(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;
}

function noteCase(value: unknown): value is NoteCase {
  if (!object(value) || Object.keys(value).length !== 4 ||
      !['extra', 'extraScore', 'note', 'noteScore'].every((key) => Object.hasOwn(value, key))) return false;
  const phrase = (part: unknown) => part === null || typeof part === 'string' && /^[a-zA-Z0-9 ,.()'-]{1,60}$/.test(part) && !security.test(part);
  return phrase(value.note) && phrase(value.extra) && score(value.noteScore) && score(value.extraScore);
}

const ranks = { 'wrong-result': 0, 'broken-feature': 1, 'wrong-error': 2 } as const;
export function classify(candidate: unknown, batch: readonly ReviewFix[], reads: ReadonlySet<ReviewPart>, scope: Pick<ApprovedScope, 'has'>):
  { classification: 'functional'; suspect: Suspect } | { classification: 'security' | 'unclear' } {
  if (!object(candidate)) return { classification: 'unclear' };
  const { source, location, effect, harm, cause, lesson, refutation, proof, control, predictedWrong, expected } = candidate;
  if (candidate.classification === 'security' || [effect, harm, cause, lesson, refutation].some((claim) =>
    typeof claim === 'string' && securityClaim.test(claim))) return { classification: 'security' };
  if (candidate.classification !== 'functional' || location !== parserSymbol || !scope.has(parserFile, location) || effect !== 'note-confidence' ||
      typeof source !== 'string' || !batch.some((fix) => fix.commit === source) ||
      !reads.has('current') || !reads.has('caller') || !reads.has('related-test') ||
      !text(cause) || !text(lesson) || !functional.test(lesson) || !text(refutation) ||
      (harm !== 'wrong-result' && harm !== 'broken-feature' && harm !== 'wrong-error') ||
      !noteCase(proof) || !noteCase(control) || !score(predictedWrong) || !score(expected) || predictedWrong === expected ||
      (Object.keys(proof) as (keyof NoteCase)[]).filter((key) => proof[key] !== control[key]).length !== 1) {
    return { classification: 'unclear' };
  }
  const id = createHash('sha256').update(`repeat:${source}:${location}`).digest('hex').slice(0, 16);
  return { classification: 'functional', suspect: { id, source, cause, lesson, refutation, harm, proof, control, predictedWrong, expected } };
}

export function rank(suspects: readonly Suspect[], ranked: readonly Pick<Suspect, 'cause' | 'harm'>[] = []): Suspect[] {
  const familyOf = (cause: string) => cause.toLowerCase().trim().replace(/\s+/g, ' ');
  const seen = new Set(ranked.map(({ cause }) => familyOf(cause)));
  let errorFamilies = ranked.filter(({ harm }) => harm === 'wrong-error').length;
  return [...suspects].sort((a, b) => ranks[a.harm] - ranks[b.harm]).filter(({ cause, harm }) => {
    const family = familyOf(cause);
    if (seen.has(family) || (harm === 'wrong-error' && errorFamilies >= 2)) return false;
    seen.add(family);
    if (harm === 'wrong-error') errorFamilies += 1;
    return true;
  });
}

export function publicRejection(classification: 'security' | 'unclear'): Json {
  return { status: 'needs_you', classification, reason: 'Outside the functional scope; no test generated.' };
}
