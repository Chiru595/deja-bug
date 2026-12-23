import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { noteMethod, parserFile } from '../detectors/repeat.js';
import type { NoteCase, Suspect } from '../detectors/repeat.js';
import type { ProofPlan } from '../proof/runner.js';

export type Layout = 'namespace' | 'dataclass';
export const guardPath = (id: string) => `tests/unit_tests/services_tests/ingredient_parser/test_deja_${id}.py`;

const literal = (condition: NoteCase) => JSON.stringify(JSON.stringify(condition));

export function guardSource(suspect: Suspect, layout: Layout): string {
  if (suspect.calculation) throw new Error('Expected a note-confidence suspect.');
  const factory = layout === 'namespace' ? 'from types import SimpleNamespace as Part' : [
    'from dataclasses import dataclass', '', '', '@dataclass', 'class Part:',
    '    text: str | None', '    confidence: float', '', '', 'from types import SimpleNamespace',
  ].join('\n');
  const ns = layout === 'namespace' ? 'from types import SimpleNamespace' : '';
  const part = layout === 'namespace' ? 'lambda text, score: Part(text=text, confidence=score)' : 'Part';
  return `import json\n${ns}\n${factory}\nfrom mealie.services.parser_services.ingredient_parser import NLPParser\n\n\ndef build(case):\n    part = ${part}\n    comment = part(case["note"], case["noteScore"]) if case["note"] is not None else None\n    ingredient = SimpleNamespace(size=None, preparation=None, comment=comment, purpose=None)\n    extra = [part(case["extra"], case["extraScore"])] if case["extra"] is not None else []\n    return NLPParser._extract_note(ingredient, extra)[1]\n\n\ndef test_deja_repeat():\n    try:\n        from deja_probe import proof, setup\n    except ModuleNotFoundError as error:\n        if error.name != "deja_probe":\n            raise\n        assert build(json.loads(${literal(suspect.proof)})) == ${suspect.expected}\n    else:\n        proof(setup(build), ${suspect.expected})  # PROOF\n`;
}

export async function writeGuard(root: string, suspect: Suspect, layout: Layout, replacing: boolean): Promise<{ plan: ProofPlan; source: string }> {
  const file = guardPath(suspect.id);
  const source = guardSource(suspect, layout);
  await writeFile(resolve(root, file), source, { flag: replacing ? 'w' : 'wx' });
  return {
    plan: { nodeId: `${file}::test_deja_repeat`, proof: suspect.proof, control: suspect.control,
      predictedWrong: suspect.predictedWrong, expected: suspect.expected }, source,
  };
}

export const readParser = (root: string) => readFile(resolve(root, parserFile), 'utf8');

/** Only a small set of pure numeric expressions is accepted in this pilot. No new calls or code paths. */
export function inFormulaScope(before: string, after: string): boolean {
  before = before.replaceAll('\r\n', '\n');
  after = after.replaceAll('\r\n', '\n');
  const old = noteMethod(before);
  const next = noteMethod(after);
  if (!old || !next || old === next || before.replace(old, next) !== after) return false;
  const formula = /^ {8}confidence = (sum\(confidences\) \/ len\(confidences\)|min\(confidences\)|max\(confidences\)) if confidences else 0(?:\.0)?$/m;
  return formula.test(old) && formula.test(next) && old.replace(formula, '') === next.replace(formula, '');
}
