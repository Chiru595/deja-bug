import { isDeepStrictEqual } from 'node:util';
import { calculationId, classifyCalculation, format, security, unclear } from './calculation.js';
import type { CalculationFinding, Calculations } from './calculation.js';
import { object, securityClaim } from './repeat.js';
import type { ReviewFix } from './repeat.js';
import type { NightItem } from '../workflow/night-queue.js';

export function buildNightEvidence(item: NightItem, scope: Calculations, current: Readonly<Record<string, string>>,
  fixes: readonly ReviewFix[], external: readonly ClaimEvidence[] = []): NightEvidence {
  const id = calculationId(item.calculation);
  const code = Object.fromEntries([...scope.functions].filter(([key, entry]) => Object.hasOwn(current, key) &&
    (key === id || entry.module === item.calculation.module)).map(([key]) => [key, current[key] ?? '']));
  const text = codeContract(code[id] ?? '');
  const batch = item.question === 'repeat' ? fixes.filter(({ changes }) => Object.keys(changes ?? {}).some((key) =>
    key.startsWith(`${item.calculation.path}:`))).slice(0, 3) : [];
  return { item, code, batch, claims: [...(text ? [{ id: 'declared-contract', text }] : []), ...external.filter((claim) =>
    claim.text.trim().length > 0 && !securityClaim.test(claim.text)).slice(0, 3)] };
}

export type ClaimEvidence = { id: string; text: string };
export interface NightEvidence {
  item: NightItem;
  code: Readonly<Record<string, string>>;
  batch: readonly ReviewFix[];
  claims: readonly ClaimEvidence[];
}

const nonEnglish = /[^\p{ASCII}]/u;
function exercise(question: NightItem['question'], args: unknown): boolean {
  if (!Array.isArray(args)) return false;
  switch (question) {
    case 'blank-or-missing': return args.some((value) => value === null || (typeof value === 'string' && value.trim() === ''));
    case 'zero-or-small': return args.some((value) => typeof value === 'number' && value >= 0 && value <= 2);
    case 'list': return args.some(Array.isArray);
    case 'repeated': return args.some((value, index) => args.slice(0, index).some((previous) => isDeepStrictEqual(value, previous)) ||
      (Array.isArray(value) && value.some((entry, i) => value.slice(0, i).some((previous) => isDeepStrictEqual(entry, previous)))));
    case 'valid-format': return args.some((value) => typeof value === 'string' && value.length > 0);
    case 'non-english': return args.some((value) => typeof value === 'string' && nonEnglish.test(value));
    default: return true;
  }
}

export function nightSecurityClaim(candidate: unknown, question: NightItem['question']): boolean {
  return object(candidate) && (candidate.classification === 'security' ||
    (typeof candidate.reason === 'string' && securityClaim.test(candidate.reason)) ||
    (question !== 'repeat' && question !== 'odd-one-out' && typeof candidate.quote === 'string' && securityClaim.test(candidate.quote)));
}

export function screenNight(candidate: unknown, evidence: NightEvidence, scope: Calculations, functionReads: ReadonlySet<string>,
  sourceReads: ReadonlySet<string>): CalculationFinding {
  if (!object(candidate)) return format('candidate-invalid');
  if (nightSecurityClaim(candidate, evidence.item.question)) return security();
  if (candidate.classification === 'unclear') return unclear('unclear');
  const { item, batch, claims } = evidence;
  if (candidate.function !== item.calculation.function) return unclear('function-out-of-scope');
  const id = calculationId(item.calculation);
  const result = item.question === 'repeat' ? classifyCalculation(candidate, scope, batch, functionReads) :
    classifyCalculation({ ...candidate, source: item.id }, scope,
      [{ commit: item.id, date: '', title: '', before: '', after: '', changes: { [id]: { before: '', after: '' } } }], functionReads);
  if (result.classification !== 'functional') return result;
  if (!exercise(item.question, candidate.proof)) return format('input-kind');
  if (item.question === 'repeat') return sourceReads.has(result.suspect.source) ? result : unclear('source-unread');
  let basis: 'pr-claim' | 'majority-rule';
  let reference: string;
  if (item.question === 'odd-one-out') {
    const peers = candidate.peers;
    if (!Array.isArray(peers) || peers.length !== 3 || new Set(peers).size !== 3 ||
        !peers.every((peer) => typeof peer === 'string' && peer !== id && Object.hasOwn(evidence.code, peer) &&
          scope.functions.get(peer)?.module === item.calculation.module)) return format('peers-invalid');
    if (!peers.every((peer: string) => functionReads.has(peer))) return unclear('peers-unread');
    basis = 'majority-rule';
    reference = peers.join(', ');
  } else {
    const quote = candidate.quote;
    if (typeof quote !== 'string' || !quote.trim()) return format('quote-missing');
    if (quote.trim().length < 10 || quote.length > 320) return format('quote-size');
    const claim = claims.find((entry) => entry.id === candidate.source);
    if (!claim) return format('source-invalid');
    if (!sourceReads.has(claim.id)) return unclear('source-unread');
    if (!claim.text.includes(quote)) return format('quote-not-found');
    basis = 'pr-claim';
    reference = `${claim.id}: ${quote}`;
  }
  return { classification: 'functional', suspect: { ...result.suspect, source: reference, grounding: { basis, reference } } };
}

/** A bounded excerpt of declared source contract; do not promote general body text to a claim. */
export function codeContract(text: string): string {
  const signature = text.match(/^\s*def\s+[^]*?\)\s*(?:->[^:\n]+)?\s*:/m)?.[0]?.trim() ?? '';
  const declaration = /:\s*\r?\n\s*(?:"""([^]*?)"""|'''([^]*?)''')/.exec(text.slice(0, 1800));
  const doc = (declaration?.[1] ?? declaration?.[2] ?? '').trim();
  const comments = text.split(/\r?\n/).filter((line) => /^\s*#/.test(line)).slice(0, 6);
  return [signature, doc, ...comments].join('\n').trim().slice(0, 1800);
}
