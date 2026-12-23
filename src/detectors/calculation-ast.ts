import { fileURLToPath } from 'node:url';
import { localCommand } from '../local-command.js';

const helper = fileURLToPath(new URL('../../adapters/python-pytest/calculation_ast.py', import.meta.url));

async function inspect(cwd: string, mode: string, args: string[]): Promise<unknown> {
  const result = await localCommand('python', ['-I', '-B', helper, mode, ...args], { cwd, timeout: 30_000 });
  if (result.exitCode !== 0) throw new Error('Python could not inspect the pinned calculation source.');
  return JSON.parse(result.stdout) as unknown;
}

export async function inspectCalculation(cwd: string, mode: 'history' | 'source', revision: string, entries: string): Promise<Record<string, unknown>> {
  const parsed = await inspect(cwd, mode, [revision, entries]);
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Invalid calculation source inspection.');
  return parsed as Record<string, unknown>;
}

export async function checkCalculationBody(cwd: string, path: string, symbol: string): Promise<boolean> {
  return (await inspect(cwd, 'check', [path, symbol])) === true;
}
