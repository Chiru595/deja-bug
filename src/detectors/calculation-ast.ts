import { fileURLToPath } from 'node:url';
import { localCommand } from '../local-command.js';

const helper = fileURLToPath(new URL('../../adapters/python-pytest/calculation_ast.py', import.meta.url));

async function inspect(cwd: string, mode: string, args: string[], command = localCommand): Promise<unknown> {
  const result = await command('python', ['-I', '-B', helper, mode, ...args], { cwd, timeout: 30_000 });
  if (result.exitCode !== 0) throw new Error('Python could not inspect the pinned calculation source.');
  return JSON.parse(result.stdout) as unknown;
}

export async function inspectCalculation(cwd: string, mode: 'history' | 'source', revision: string, entries: string, command = localCommand): Promise<Record<string, unknown>> {
  const parsed = await inspect(cwd, mode, [revision, entries], command);
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Invalid calculation source inspection.');
  return parsed as Record<string, unknown>;
}

export async function inspectPromise(cwd: string, revision: string, path: string, symbol: string, tests: readonly string[], command = localCommand) {
  return inspect(cwd, 'promise', [revision, path, symbol, JSON.stringify(tests)], command);
}

export async function checkCalculationBody(cwd: string, path: string, symbol: string, command = localCommand): Promise<boolean> {
  return (await inspect(cwd, 'check', [path, symbol], command)) === true;
}
