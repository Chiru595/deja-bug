import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

export interface ApprovedScope {
  digest: string;
  has(path: string, symbol: string): boolean;
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export async function readApprovedScope(path: string): Promise<ApprovedScope> {
  const source = await readFile(path, 'utf8');
  const input: unknown = JSON.parse(source);
  if (!object(input) || input.ownerApproved !== true) throw new Error('Repeat requires ownerApproved: true in reviewed-functions.json.');
  if (!Array.isArray(input.files) || input.files.length === 0) throw new Error('Invalid reviewed function list.');
  const files = new Map<string, Set<string>>();
  for (const file of input.files as unknown[]) {
    if (!object(file) || typeof file.path !== 'string' || !/^mealie\/(?:[\w-]+\/)*[\w-]+\.py$/.test(file.path) ||
        files.has(file.path) || !Array.isArray(file.functions) || file.functions.length === 0) throw new Error('Invalid reviewed function file.');
    const symbols = new Set<string>();
    for (const symbol of file.functions as unknown[]) {
      if (typeof symbol !== 'string' || !/^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*$/.test(symbol) || symbols.has(symbol)) {
        throw new Error('Invalid reviewed function symbol.');
      }
      symbols.add(symbol);
    }
    files.set(file.path, symbols);
  }
  return {
    digest: createHash('sha256').update(source).digest('hex'),
    has: (file, symbol) => files.get(file)?.has(symbol) ?? false,
  };
}
