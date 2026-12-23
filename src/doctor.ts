import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseEnv } from 'node:util';

export interface Check {
  name: string;
  ok: boolean;
  detail: string;
}

type Probe = (file: string, args: readonly string[]) => Promise<string | undefined>;

interface DoctorOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  nodeVersion?: string;
  probe?: Probe;
}

const inheritedProbeVariables = new Set([
  'PATH', 'PATHEXT', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'TEMP', 'TMP', 'TMPDIR',
  'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'HOME', 'XDG_CONFIG_HOME',
  'DOCKER_HOST', 'DOCKER_CONTEXT', 'DOCKER_CONFIG', 'DOCKER_TLS_VERIFY', 'DOCKER_CERT_PATH',
]);

export function createProbe(env: NodeJS.ProcessEnv): Probe {
  const childEnv = Object.fromEntries(
    Object.entries(env).filter(([key]) => inheritedProbeVariables.has(key.toUpperCase())),
  );
  return (file, args) => new Promise((done) => {
    execFile(file, args, {
      env: childEnv,
      timeout: 10_000,
      killSignal: 'SIGKILL',
      maxBuffer: 64 * 1024,
      windowsHide: true,
      shell: false,
    }, (error, stdout) => done(error === null ? stdout.trim() : undefined));
  });
}

function result(name: string, ok: boolean, success: string, failure: string): Check {
  return { name, ok, detail: ok ? success : failure };
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

function readDotEnv(cwd: string): { values: NodeJS.ProcessEnv; check: Check } {
  const name = 'Environment file';
  try {
    const values = parseEnv(readFileSync(resolve(cwd, '.env'), 'utf8'));
    return { values, check: { name, ok: true, detail: 'Loaded .env.' } };
  } catch (error) {
    return {
      values: {},
      check: result(name, isMissing(error), 'No .env file; checking the process environment.', 'Could not read .env.'),
    };
  }
}

function readTargetPath(cwd: string): string | undefined {
  try {
    const config: unknown = JSON.parse(readFileSync(resolve(cwd, 'deja.config.json'), 'utf8'));
    if (typeof config === 'object' && config !== null && 'target' in config) {
      const { target } = config;
      if (typeof target === 'object' && target !== null && 'path' in target &&
          typeof target.path === 'string' && target.path.trim() !== '' && !target.path.includes('\0')) {
        return resolve(cwd, target.path);
      }
    }
  } catch {
    // Treat unreadable files and malformed JSON as configuration errors, without echoing contents.
  }
  return undefined;
}

export async function doctor({
  cwd = process.cwd(),
  env = process.env,
  nodeVersion = process.versions.node,
  probe = createProbe(env),
}: DoctorOptions = {}): Promise<Check[]> {
  const dotenv = readDotEnv(cwd);
  const targetPath = readTargetPath(cwd);
  const [git, docker, github, tirion, worktree] = await Promise.all([
    probe('git', ['--version']),
    probe('docker', ['info', '--format', '{{.OSType}}']),
    probe('gh', ['--version']),
    probe('tirion', ['--version']),
    targetPath === undefined ? undefined : probe('git', ['-C', targetPath, 'rev-parse', '--is-inside-work-tree']),
  ]);

  const [major = 0, minor = 0] = nodeVersion.split('.').map(Number);
  const supportedNode = major > 22 || (major === 22 && minor >= 18);
  const variables = [
    'OPENAI_API_KEY', 'SONAR_TOKEN', 'SONAR_ORGANIZATION', 'SONAR_PROJECT_KEY', 'SONAR_PROJECT_KEY_TARGET',
  ];
  return [
    result('Node.js', supportedNode, 'Node.js 22.18 or newer.', 'Install Node.js 22.18 or newer.'),
    result('Git', git !== undefined, 'Available.', 'Install Git or add it to PATH.'),
    result('Docker', docker === 'linux', 'Linux Docker daemon reachable.', 'Start Docker with Linux containers and check that docker info succeeds.'),
    result('GitHub CLI', github !== undefined, 'Available.', 'Install gh or add it to PATH.'),
    result('Tirion', tirion !== undefined, 'Available.', 'Install Tirion or add it to PATH.'),
    result('Target configuration', targetPath !== undefined, 'Target path configured.', 'Set a non-empty target.path in deja.config.json.'),
    result('Target checkout', worktree === 'true', 'Target is a Git working tree.', 'Clone the target or correct target.path in deja.config.json.'),
    dotenv.check,
    ...variables.map((name) => result(
      name,
      Boolean((env[name] ?? dotenv.values[name])?.trim()),
      'Set (value hidden).',
      `Set ${name} in .env or the process environment.`,
    )),
  ];
}
