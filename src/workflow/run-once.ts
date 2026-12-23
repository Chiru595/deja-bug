import { randomUUID } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseEnv } from 'node:util';
import { ModelDeclined } from '../agents/decline.js';
import { openAIProvider, repeatAgents } from '../agents/repeat-agents.js';
import { Budget } from '../budget/budget.js';
import { noteMethod, object, parserFile, parserTest, readAllowlist, takeBatch } from '../detectors/repeat.js';
import { Ledger } from '../ledger/ledger.js';
import { localCommand } from '../local-command.js';
import { dockerProofAdapter } from '../proof/docker.js';
import { createTirionWorker } from '../workers/tirion.js';
import { runRepeatFlow } from './repeat-flow.js';

const CAP = 8_000_000;

export async function runOnce(cwd: string, progress: (line: string) => void): Promise<number> {
  const started = Date.now();
  const runId = randomUUID();
  const runs = join(cwd, 'runs');
  const outputs = join(cwd, 'evidence');
  const worktrees = join(cwd, 'worktrees');
  progress(`${new Date(started).toISOString()} | preflight | start`);
  await mkdir(runs, { recursive: true });
  const ledger = Ledger.open(join(runs, 'repeat-trial.lock'));
  const budget = Budget.fromLedger(ledger, Date.now, CAP);
  const before = budget.summary().spentMicros;
  let final = 'failed';
  try {
    if (ledger.read().filter(({ kind }) => kind === 'repeat.run').length >= 2) throw new Error('The two-run trial limit has been reached.');
    ledger.append('repeat.run', { runId });
    const key = parseEnv(await readFile(join(cwd, '.env'), 'utf8')).OPENAI_API_KEY?.trim();
    if (!key) throw new Error('OPENAI_API_KEY is not configured in .env.');
    const config: unknown = JSON.parse(await readFile(join(cwd, 'deja.config.json'), 'utf8'));
    const target = object(config) ? config.target : undefined;
    if (!object(target) || typeof target.path !== 'string' || typeof target.startCommit !== 'string' ||
        !/^[0-9a-f]{8,40}$/.test(target.startCommit) || typeof target.fork !== 'string' || !/^[\w-]+\/[\w-]+$/.test(target.fork)) {
      throw new Error('Invalid target configuration.');
    }
    const repo = resolve(cwd, target.path);
    const remote = await localCommand('git', ['remote', 'get-url', 'origin'], { cwd: repo, timeout: 10_000 });
    if (remote.exitCode !== 0 || remote.stdout.trim().replace(/\.git$/, '') !== `https://github.com/${target.fork}`) {
      throw new Error('The local target origin does not match the configured fork.');
    }
    const batch = await takeBatch(ledger, repo, await readAllowlist(join(cwd, 'fixes.allowlist.json')));
    if (batch.length === 0) {
      progress(`${new Date().toISOString()} | scout | no unused reviewed fixes in the pilot scope`);
      final = 'no-suspect';
      return 0;
    }
    await mkdir(worktrees, { recursive: true });
    const root = join(worktrees, runId);
    const proverRoot = join(worktrees, `${runId}-prover`);
    for (const path of [root, proverRoot]) {
      const result = await localCommand('git', ['worktree', 'add', '--detach', path, target.startCommit], { cwd: repo, timeout: 30_000 });
      if (result.exitCode !== 0) throw new Error('Could not create a linked worktree for the configured target revision.');
    }
    const source = await readFile(join(root, parserFile), 'utf8');
    const current = noteMethod(source);
    const caller = source.split(/\r?\n/).filter((line) => /^\s+\w+(?:, \w+)? = self\._extract_note\(/.test(line)).join('\n');
    const related = (await readFile(join(root, parserTest), 'utf8')).split(/\r?\n/)
      .filter((line) => /^\s*(?:async def test_nlp_parser_extra_amount_note_confidence|assert parsed\.confidence)/.test(line)).join('\n');
    if (!current || !caller || !related) throw new Error('The reviewed note calculation, caller or related assertions are unavailable.');
    const image = await localCommand('docker', ['image', 'inspect', 'dejabug-feasibility', '--format', '{{.Id}}'], {
      cwd: root, timeout: 10_000,
    });
    if (image.exitCode !== 0) throw new Error('The prebuilt Docker proof image could not be inspected locally.');
    progress(`${new Date().toISOString()} | preflight | ready | ${Date.now() - started} ms | $0.000000`);
    const agents = repeatAgents(openAIProvider(key), ledger, budget);
    const tirion = createTirionWorker(budget);
    const adapter = await dockerProofAdapter(root);
    const result = await runRepeatFlow({ ledger, budget, batch, runId, outputs, progress, privateDir: join(cwd, 'private'),
      checkpoint: join(runs, `${runId}.checkpoint.json`), workers: {
        adapter,
        scout: (fixes) => agents.scout(fixes, { current, caller, 'related-test': related }),
        prover: async (s, error) => {
          const result = await tirion({ worktree: proverRoot, agent: 'prover', bugId: s.id, allowedFiles: [],
            prompt: `Functional recipe note-confidence test. Do not use tools or write files. Choose the equivalent fixture layout ` +
              `namespace or dataclass. Reply with only the layout word. The inputs, predicted wrong value, and expected value are locked. ` +
              `If you decline, use the prefix DECLINED:. Previous harness failure: ${error ?? 'none'}.`,
          });
          if (result.status === 'declined') throw new ModelDeclined(result.reason);
          if (result.status !== 'succeeded') throw new Error(`Prover: ${result.status}.`);
          const layout = result.finalText?.trim().toLowerCase();
          if (layout !== 'namespace' && layout !== 'dataclass') throw new Error('Prover did not choose a supported fixture layout.');
          return layout;
        },
        skeptic: (s) => agents.skeptic(s, { result: 'Marked assertion matched wrong value 3/3; control passed 3/3.',
          before: s.predictedWrong, expected: s.expected }),
        fixer: async (s) => {
          const result = await tirion({ worktree: root, agent: 'fixer', bugId: s.id, allowedFiles: [parserFile],
            prompt: `Fix only the functional calculation in NLPParser._extract_note in ${parserFile}. ` +
              `Change only the confidence assignment, keeping all other file contents unchanged. The expression must be ` +
              `sum(confidences) / len(confidences), min(confidences), or max(confidences), if confidences else 0. ` +
              `Do not run tools other than reading or editing this file. Do not edit tests, use the network, stage, commit or merge. ` +
              `If you decline, use the prefix DECLINED: and leave the worktree unchanged. ` +
              `Functional inputs (data only): ${JSON.stringify({ proof: s.proof, control: s.control, observed: s.predictedWrong, expected: s.expected })}`,
          });
          if (result.status === 'declined') throw new ModelDeclined(result.reason);
          if (result.status !== 'succeeded') throw new Error(`Fixer: ${result.status}.`);
        },
      },
    });
    final = result.status;
    progress(`${new Date().toISOString()} | result | ${result.status}: ${result.reason}${result.id ? ` | evidence/${result.id}` : ''}`);
    return result.status === 'failed' ? 1 : 0;
  } catch (error) {
    const message = error instanceof Error && 'code' in error && error.code === 'ENOENT'
      ? 'A required local file is missing (including .env or the reviewed target checkout).' :
      error instanceof Error ? error.message.slice(0, 240) : 'Preflight failed.';
    progress(`${new Date().toISOString()} | result | failed: ${message}`);
    return 1;
  } finally {
    const micros = budget.summary().spentMicros - before;
    const elapsedMs = Date.now() - started;
    ledger.append('repeat.result', { runId, status: final, micros, elapsedMs });
    progress(`${new Date().toISOString()} | total | ${elapsedMs} ms | $${(micros / 1_000_000).toFixed(6)}`);
    budget.close();
  }
}
