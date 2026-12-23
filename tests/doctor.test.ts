import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createProbe, doctor } from '../src/doctor.js';

const env = {
  OPENAI_API_KEY: 'dummy-openai',
  SONAR_TOKEN: 'dummy-sonar',
  SONAR_ORGANIZATION: 'example-org',
  SONAR_PROJECT_KEY: 'example-project',
  SONAR_PROJECT_KEY_TARGET: 'example-target',
};

const goodProbe = (file: string, args: readonly string[]): Promise<string> => Promise.resolve(
  file === 'docker' ? 'linux' : args[0] === '-C' ? 'true' : 'version',
);

let cwd: string;
beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'deja doctor '));
  writeFileSync(join(cwd, 'deja.config.json'), JSON.stringify({ target: { path: 'Mealie checkout' } }));
});
afterEach(() => rmSync(cwd, { recursive: true, force: true }));

describe('doctor prerequisites', () => {
  it('passes locally and preserves a path with spaces as one Git argument', async () => {
    const probe = vi.fn(goodProbe);
    const checks = await doctor({ cwd, env, probe, nodeVersion: '22.18.0' });
    expect(checks.filter((check) => !check.ok)).toEqual([]);
    expect(probe).toHaveBeenCalledTimes(5);
    expect(probe).toHaveBeenCalledWith('git', ['-C', resolve(cwd, 'Mealie checkout'), 'rev-parse', '--is-inside-work-tree']);
    expect(probe).toHaveBeenCalledWith('docker', ['info', '--format', '{{.OSType}}']);
    expect(JSON.stringify(checks)).not.toContain(env.SONAR_TOKEN);
    expect(JSON.stringify(checks)).not.toContain(env.OPENAI_API_KEY);
  });

  it('loads .env without overriding even an explicitly empty process value', async () => {
    writeFileSync(join(cwd, '.env'), Object.entries(env).map(([key, value]) => `${key}="${value}"`).join('\n'));
    const checks = await doctor({ cwd, env: { SONAR_TOKEN: '  ' }, probe: goodProbe });
    expect(checks.filter((check) => !check.ok).map((check) => check.name)).toEqual(['SONAR_TOKEN']);
    expect(JSON.stringify(checks)).not.toContain(env.OPENAI_API_KEY);
  });

  it('reports every failed prerequisite without leaking probe output', async () => {
    const checks = await doctor({
      cwd, env: {}, nodeVersion: '22.17.9',
      probe: (file, args) => Promise.resolve(file === 'docker' ? 'windows' : args[0] === '-C' ? 'private output' : undefined),
    });
    expect(checks.filter((check) => !check.ok).map((check) => check.name)).toEqual([
      'Node.js', 'Git', 'Docker', 'GitHub CLI', 'Tirion', 'Target checkout', ...Object.keys(env),
    ]);
    expect(JSON.stringify(checks)).not.toContain('private output');
  });

  it.each(['{broken', 'null', '{}', '{"target":false}', '{"target":{"path":123}}', '{"target":{"path":" "}}', '{"target":{"path":"a\\u0000b"}}', undefined])(
    'does not probe a missing or invalid target configuration (%s)', async (content) => {
      const config = join(cwd, 'deja.config.json');
      if (content === undefined) rmSync(config);
      else writeFileSync(config, content);
      const probe = vi.fn(goodProbe);
      const checks = await doctor({ cwd, env, probe });
      expect(checks.filter((check) => !check.ok).map((check) => check.name)).toEqual([
        'Target configuration', 'Target checkout',
      ]);
      expect(probe).toHaveBeenCalledTimes(4);
    },
  );

  it('reports an unreadable .env separately from missing credentials', async () => {
    mkdirSync(join(cwd, '.env'));
    const checks = await doctor({ cwd, env, probe: goodProbe });
    expect(checks.filter((check) => !check.ok).map((check) => check.name)).toEqual(['Environment file']);
  });
});

describe('command probe', () => {
  const probe = createProbe({ ...process.env, SONAR_TOKEN: env.SONAR_TOKEN, OPENAI_API_KEY: env.OPENAI_API_KEY });

  it('uses literal arguments and does not pass account secrets to the child', async () => {
    const value = 'Mealie checkout & not a shell command';
    const result = await probe(process.execPath, [
      '-p',
      'JSON.stringify([process.argv[1], process.env.SONAR_TOKEN, process.env.OPENAI_API_KEY])',
      '--', value,
    ]);
    expect(result).toBe(JSON.stringify([value, null, null]));
  });

  it('discards command output on nonzero exit and handles missing executables', async () => {
    expect(await probe(process.execPath, ['--not-a-real-node-option'])).toBeUndefined();
    expect(await probe(join(cwd, 'not-installed'), [])).toBeUndefined();
  });
});
