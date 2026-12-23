import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { object } from '../detectors/repeat.js';
import { localCommand, localEnvironment } from '../local-command.js';
import type { LocalCommand } from '../local-command.js';

export const nightBase = 'dejabug-night';
export interface PullHead { fork: string; number: number; branch: string; base: string; sha: string }
export interface SonarIssue { rule: string; component: string; line: number | null; message: string }
export type GateVerdict = { status: 'passed'; analysisId: string } |
  { status: 'failed'; analysisId: string; issues: SonarIssue[] } |
  { status: 'gate-unavailable'; reason: string };

const sonarHost = 'https://sonarcloud.io';
const safeKey = /^[\w.:-]+$/;
export function validPull(pull: PullHead): boolean {
  return /^[\w-]+\/[\w-]+$/.test(pull.fork) && pull.base === nightBase &&
    /^deja-fix-[0-9a-f]{16}$/.test(pull.branch) && /^[0-9a-f]{40}$/.test(pull.sha) && Number.isSafeInteger(pull.number) && pull.number > 0;
}

export interface SonarOptions {
  token: string; organization: string; project: string;
  command?: LocalCommand; fetch?: typeof globalThis.fetch;
}

export function sonarGate({ token, organization, project, command = localCommand, fetch = globalThis.fetch }: SonarOptions) {
  async function query(path: string, input: Record<string, string>, signal: AbortSignal): Promise<unknown> {
    const url = new URL(path, sonarHost);
    url.search = new URLSearchParams(input).toString();
    const result = await fetch(url, { signal, redirect: 'error', headers: { Authorization: `Bearer ${token}` } });
    if (!result.ok) throw new Error(`SonarQube API HTTP ${result.status}.`);
    return await result.json() as unknown;
  }

  return async (root: string, pull: PullHead, deadline: number): Promise<GateVerdict> => {
    if (!validPull(pull) || !token || !safeKey.test(organization) || !safeKey.test(project)) {
      return { status: 'gate-unavailable', reason: 'Invalid fork PR or SonarQube configuration.' };
    }
    const logDir = `.scannerwork/deja-${randomUUID()}`;
    const coverage = '.scannerwork/deja-coverage/coverage.xml';
    try {
      await readFile(join(root, coverage));
      const remaining = () => Math.max(1, Math.min(300_000, deadline - Date.now()));
      if (deadline <= Date.now()) return { status: 'gate-unavailable', reason: 'No time left to scan this PR.' };
      const scanArgs = ['--yes', '@sonar/scan', `-Dsonar.host.url=${sonarHost}`, `-Dsonar.organization=${organization}`, `-Dsonar.projectKey=${project}`,
        `-Dsonar.pullrequest.key=${pull.number}`, `-Dsonar.pullrequest.branch=${pull.branch}`, `-Dsonar.pullrequest.base=${nightBase}`,
        `-Dsonar.scm.revision=${pull.sha}`, `-Dsonar.python.coverage.reportPaths=${coverage}`, `-Dsonar.working.directory=${logDir}`,
        '-Dsonar.qualitygate.wait=true', `-Dsonar.qualitygate.timeout=${Math.max(1, Math.floor(remaining() / 1000))}`];
      const windows = process.platform === 'win32';
      await command(windows ? 'cmd.exe' : 'npx', windows ? ['/d', '/s', '/c', `npx.cmd ${scanArgs.join(' ')}`] : scanArgs,
        { cwd: root, timeout: remaining(), env: { ...localEnvironment(['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'SONAR_USER_HOME']), SONAR_TOKEN: token } });
      // A rejected quality gate makes the scanner nonzero. Only the analysis receipt, never an older project status, is authoritative.
      const receipt = await readFile(join(root, logDir, 'report-task.txt'), 'utf8');
      const taskId = /^ceTaskId=([\w-]+)\s*$/m.exec(receipt)?.[1];
      if (!taskId || deadline <= Date.now()) return { status: 'gate-unavailable', reason: 'No current analysis receipt before the deadline.' };
      const task = await query('/api/ce/task', { id: taskId }, AbortSignal.timeout(remaining()));
      if (!object(task) || !object(task.task) || task.task.status !== 'SUCCESS' || task.task.componentKey !== project ||
        typeof task.task.analysisId !== 'string') return { status: 'gate-unavailable', reason: 'The PR analysis was not completed on the configured project.' };
      const analysisId = task.task.analysisId;
      const gate = await query('/api/qualitygates/project_status', { analysisId }, AbortSignal.timeout(remaining()));
      if (!object(gate) || !object(gate.projectStatus)) return { status: 'gate-unavailable', reason: 'The PR quality gate did not return a verdict.' };
      if (gate.projectStatus.status === 'OK') return { status: 'passed', analysisId };
      if (gate.projectStatus.status !== 'ERROR') return { status: 'gate-unavailable', reason: 'The PR quality gate is unavailable.' };
      const response = await query('/api/issues/search', { componentKeys: project, pullRequest: String(pull.number), resolved: 'false', ps: '100' }, AbortSignal.timeout(remaining()));
      if (!object(response) || !Array.isArray(response.issues) || (typeof response.total === 'number' && response.total > response.issues.length)) {
        return { status: 'gate-unavailable', reason: 'SonarQube did not provide a complete PR issue list.' };
      }
      const issues: SonarIssue[] = [];
      for (const raw of response.issues as unknown[]) {
        if (!object(raw) || typeof raw.rule !== 'string' || typeof raw.component !== 'string' || typeof raw.message !== 'string') {
          return { status: 'gate-unavailable', reason: 'SonarQube returned an invalid PR issue.' };
        }
        issues.push({ rule: raw.rule, component: raw.component, message: raw.message, line: typeof raw.line === 'number' ? raw.line : null });
      }
      return { status: 'failed', analysisId, issues };
    } catch {
      return { status: 'gate-unavailable', reason: 'PR scan, coverage report, or SonarQube API was unavailable.' };
    }
  };
}
