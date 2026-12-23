import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { Suspect } from '../detectors/repeat.js';
import type { ProofPlan } from '../proof/runner.js';

const template = new URL('../../adapters/python-pytest/calculation_guard.py', import.meta.url);
export const calculationGuardPath = (id: string) => `tests/test_deja_calculation_${id}.py`;

export async function writeCalculationGuard(root: string, suspect: Suspect, replacing: boolean): Promise<{ plan: ProofPlan; source: string }> {
  const { calculation, id, proof, control, expected, predictedWrong } = suspect;
  if (!calculation || !/^[0-9a-f]{16}$/.test(id)) throw new Error('Expected an admitted calculation suspect.');
  const file = calculationGuardPath(id);
  const payload = Buffer.from(JSON.stringify({ ...calculation, proof, expected }), 'utf8').toString('base64');
  const scaffold = await readFile(template, 'utf8');
  if (scaffold.split('__DEJA_PAYLOAD__').length !== 2) throw new Error('Invalid fixed calculation test template.');
  const source = scaffold.replace('__DEJA_PAYLOAD__', payload);
  await writeFile(resolve(root, file), source, { flag: replacing ? 'w' : 'wx' });
  return { source, plan: { nodeId: `${file}::test_deja_repeat`, proof, control, predictedWrong, expected } };
}
