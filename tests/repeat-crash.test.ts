import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { readLedger } from '../src/ledger/ledger.js';

const fixture = fileURLToPath(new URL('./fixtures/repeat-crash.mjs', import.meta.url));

function launch(cwd: string, mode: string, stage: string) {
  const child = fork(fixture, [cwd, mode, stage], { execArgv: ['--experimental-test-module-mocks'], silent: true });
  let output = '';
  child.stdout?.on('data', (chunk: Buffer) => { output += chunk.toString(); });
  child.stderr?.on('data', (chunk: Buffer) => { output += chunk.toString(); });
  return { child, exit: once(child, 'close'), output: () => output };
}

it.each(['prove', 'fix'])('resumes the real Repeat CLI after SIGKILL during %s', async (stage) => {
  const cwd = mkdtempSync(join(tmpdir(), 'deja repeat crash '));
  const parserFile = 'mealie/services/parser_services/brute/process.py';
  const parserSymbol = 'parse_fraction';
  writeFileSync(join(cwd, 'reviewed-functions.json'), JSON.stringify({ ownerApproved: true, files: [{ path: parserFile, functions: [parserSymbol] }] }));
  writeFileSync(join(cwd, 'calculation-functions.json'), JSON.stringify({ functions: [{
    path: parserFile, module: 'mealie.services.parser_services.brute.process', function: parserSymbol, exampleArgs: ['1/2'],
  }] }));
  writeFileSync(join(cwd, '.env'), 'OPENAI_API_KEY=fixture\n');
  writeFileSync(join(cwd, 'deja.config.json'), JSON.stringify({ target: { path: 'fixture', startCommit: '012345678', fork: 'owner/fixture' } }));
  writeFileSync(join(cwd, 'fixes.allowlist.json'), JSON.stringify({ fixes: [{ commit: '012345678', date: '2026-10-01', title: 'Note confidence' }] }));
  const first = launch(cwd, 'start', stage);
  let second: ReturnType<typeof launch> | undefined;
  try {
    const signal = AbortSignal.timeout(25_000);
    const event = await Promise.race([once(first.child, 'message', { signal }), first.exit.then(() => { throw new Error(first.output()); })]);
    expect(event[0]).toEqual({ stage });
    const ledgerPath = join(cwd, 'runs', 'repeat-calculation.lock');
    const [id] = readdirSync(join(cwd, 'evidence'));
    expect(id).toBeTruthy();
    const evidence = join(cwd, 'evidence', id ?? '');
    const originalPrediction = readFileSync(join(evidence, 'prediction.json'), 'utf8');
    expect(first.child.kill('SIGKILL')).toBe(true);
    await first.exit;

    second = launch(cwd, 'resume', stage);
    expect(await second.exit, second.output()).toEqual([0, null]);
    expect(second.output()).toContain('result | fixed:');
    expect(readFileSync(join(evidence, 'prediction.json'), 'utf8')).toBe(originalPrediction);
    const records = readLedger(ledgerPath);
    expect(records.filter(({ kind }) => kind === 'repeat.run')).toHaveLength(1);
    expect(records.filter(({ kind }) => kind === 'repeat.scanned')).toHaveLength(1);
    expect(records.filter(({ kind }) => kind === 'repeat.stage').map(({ data }) => data)).toEqual(
      ['scout', 'prove', 'skeptic', 'fix'].map((name) => expect.objectContaining({ stage: name })),
    );
    expect(records).toContainEqual(expect.objectContaining({ kind: 'repeat.stage-interrupted', data: expect.objectContaining({ stage }) }));
    expect(records.at(-1)).toMatchObject({ kind: 'repeat.result', data: { status: 'fixed', micros: stage === 'fix' ? 2_001_000 : 1_000 } });
    expect(readFileSync(join(cwd, 'invocations.log'), 'utf8').trim().split('\n')).toEqual(
      stage === 'prove' ? ['scout', 'skeptic', 'fixer'] : ['scout', 'skeptic', 'fixer', 'fixer'],
    );
    const attempts = readdirSync(evidence).filter((name) => name.startsWith('attempt-'));
    expect(attempts).toHaveLength(stage === 'prove' ? 2 : 1);
  } finally {
    for (const process of [first, second]) {
      if (!process) continue;
      if (process.child.exitCode === null && process.child.signalCode === null) process.child.kill('SIGKILL');
      await process.exit;
    }
    rmSync(cwd, { recursive: true, force: true });
  }
}, 60_000);
