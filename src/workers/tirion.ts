import { CommandSubagentRunner, LocalSandbox } from '@future-agi/omega-core';
import type { SubagentRunInput, SubagentRunResult } from '@future-agi/omega-core';
import type { Budget, Call, Decision } from '../budget/budget.js';
import { isDeclineText } from '../agents/decline.js';
import { linkedWorktree, localCommand, localEnvironment } from '../local-command.js';
import type { LocalCommand } from '../local-command.js';
import { changedFiles, gitSnapshot, isGitPath } from './git-diff.js';
import type { Snapshot } from './git-diff.js';

type TirionCall = Exclude<Call, { agent: 'scout' | 'skeptic' }> & { agent: 'prover' | 'fixer' };

export type TirionRequest = TirionCall & {
  worktree: string;
  prompt: string;
  allowedFiles: readonly string[];
  resumeSession?: string;
};

type Launch = (input: SubagentRunInput) => Promise<Pick<SubagentRunResult, 'exitCode' | 'stdout' | 'status'>>;
interface Options { command?: LocalCommand; launch?: Launch; deadline?: number }

type Outcome =
  | { status: 'blocked'; decision: Extract<Decision, { allowed: false }> }
  | { status: 'succeeded' | 'failed' | 'reset-required' | 'scope-violation' | 'declined'; changedFiles: string[]; reason: string;
       exitCode?: number; sessionId?: string; finalText?: string };

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function parse(stdout: string) {
  try {
    const result = record(JSON.parse(stdout));
    const micros = record(record(result?.usage)?.turn)?.estimated_usd_micros;
    return {
      successful: result?.exit_classification === 'success',
      sessionId: typeof result?.session_id === 'string' ? result.session_id : undefined,
      finalText: typeof result?.final_text === 'string' ? result.final_text : undefined,
      micros: typeof micros === 'number' && Number.isSafeInteger(micros) && micros >= 0 ? micros : undefined,
    };
  } catch {
    return undefined;
  }
}

function inRole(path: string, role: TirionRequest['agent']): boolean {
  return isGitPath(path) && (role === 'prover' ? /^tests\/(?:[^/]+\/)*test_[^/]+\.py$/.test(path) : path.startsWith('mealie/'));
}

export function createTirionWorker(budget: Budget, { command = localCommand, launch, deadline = Number.POSITIVE_INFINITY }: Options = {}) {
  const runner = new CommandSubagentRunner({ previewChars: 0 });
  const invoke = launch ?? ((input: SubagentRunInput) => runner.run(input));
  const interrupted = new Map<string, Snapshot>();
  return async (request: TirionRequest): Promise<Outcome> => {
    const { agent, prompt, resumeSession } = request;
    const allowed = new Set(request.allowedFiles);
    if (!prompt.trim() || prompt.startsWith('@') || [...allowed].some((path) => !inRole(path, agent)) ||
        (resumeSession !== undefined && !/^[\w-]+$/.test(resumeSession))) throw new Error('Invalid Tirion task or file scope.');
    const root = await linkedWorktree(request.worktree, command);
    const before = await gitSnapshot(root, command);
    const baseline = interrupted.get(root);
    if (baseline !== undefined && (baseline.head !== before.head || before.staged.length > 0 || changedFiles(baseline, before).length > 0)) {
      return { status: 'reset-required', reason: 'Restore the worktree to its pre-call state before retrying.', changedFiles: changedFiles(baseline, before) };
    }
    if (before.staged.length > 0 || [...before.files.keys()].some((path) => agent === 'prover' || !path.startsWith('tests/'))) {
      throw new Error('Use a clean worktree for the Prover; only unstaged tests may precede the Fixer.');
    }
    interrupted.delete(root);
    const left = deadline - Date.now();
    if (left < 1000) throw new Error('Night deadline reached.');
    const reservation = budget.reserve(request);
    if (!reservation.allowed) return { status: 'blocked', decision: reservation };

    let result: Awaited<ReturnType<Launch>> | undefined;
    let parsed: ReturnType<typeof parse>;
    let sandbox: LocalSandbox | undefined;
    let after: Snapshot | undefined;
    let declined = false;
    const { policy } = reservation;
    const timeoutMs = Math.min(policy.timeoutMs, left);
    try {
      sandbox = new LocalSandbox({ mode: 'local', root, inheritEnv: false });
      result = await invoke({
        task: 'Deja Bug worktree task', stdin: '', sandbox, timeoutMs, traceValueFree: true,
        profile: {
          id: `deja-${agent}`, name: `Deja ${agent}`, runtime: 'code-agent', cwd: root,
          command: process.platform === 'win32' ? 'tirion.exe' : 'tirion',
          args: [
            '--prompt', prompt, '--build-provider-profile', 'openai', '--build-base-model', policy.model,
            '--reasoning-effort', policy.effort, '--max-model-requests', String(policy.maxModelRequests),
            '--prompt-permission-mode', policy.permissionMode, '--format', 'result-json',
            '--timeout', String(Math.floor(timeoutMs / 1_000)), '--cd', root,
            ...(resumeSession === undefined ? [] : ['--resume', resumeSession]),
          ],
          env: {
            ...Object.fromEntries(Object.entries(localEnvironment(['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TIRION_HOME']))
              .filter((entry): entry is [string, string] => entry[1] !== undefined)),
            TIRION_ROUTING_ENABLED: 'false',
            TIRION_SESSION_COST_CAP_USD: String(reservation.reservedMicros / 1_000_000),
          },
        },
      });
      parsed = parse(result.stdout);
      if ((result.exitCode === 0 || result.exitCode === 1) && isDeclineText(parsed?.finalText)) {
        after = await gitSnapshot(root, command);
        declined = after.head === before.head && after.staged.length === 0 && changedFiles(before, after).length === 0;
      }
    } catch {
      // The launch may already have reached a provider. Settle conservatively below.
    } finally {
      try {
        budget.settle(reservation.id, {
          outcome: result?.status === 'timed_out' ? 'timeout' : declined ? 'declined' : result?.exitCode === 0 && parsed?.successful ? 'success' : 'failure',
          ...(parsed?.micros === undefined ? {} : { usage: { source: 'tirion', estimatedUsdMicros: parsed.micros } }),
        });
      } finally {
        await sandbox?.dispose();
      }
    }

    if (result?.exitCode === 75) interrupted.set(root, before);
    after ??= await gitSnapshot(root, command);
    const files = changedFiles(before, after);
    const details = {
      changedFiles: files,
      ...(result === undefined ? {} : { exitCode: result.exitCode }),
      ...(parsed?.sessionId === undefined ? {} : { sessionId: parsed.sessionId }),
    };
    if (result?.exitCode === 75) return { ...details, status: 'reset-required', reason: 'Connection lost; restore the worktree before retrying.' };
    if (after.head !== before.head || after.staged.length > 0 || files.some((path) => !allowed.has(path) || after.files.get(path)?.startsWith('link:'))) {
      return { ...details, status: 'scope-violation', reason: 'Git detected an out-of-scope, staged, committed, or symlink change.' };
    }
    if (declined && result?.status !== 'timed_out') {
      return { ...details, status: 'declined', reason: 'Tirion explicitly declined the task.' };
    }
    if (result?.exitCode !== 0 || !parsed?.successful) return { ...details, status: 'failed', reason: 'Tirion did not return a successful result.' };
    return { ...details, status: 'succeeded', reason: 'Tirion completed and Git verified the file scope.',
      ...(parsed.finalText === undefined ? {} : { finalText: parsed.finalText }) };
  };
}
