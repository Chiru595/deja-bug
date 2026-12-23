import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const fake = vi.hoisted(() => ({ run: vi.fn(), read: vi.fn() }));
vi.mock('node:child_process', () => ({ execFileSync: fake.run }));
vi.mock('node:fs', () => ({ readFileSync: fake.read }));

beforeEach(() => {
  vi.resetModules();
  vi.resetAllMocks();
});
afterEach(() => vi.unstubAllGlobals());

function platform(value: string) {
  vi.stubGlobal('process', Object.create(process, {
    platform: { value }, pid: { value: 41 },
    env: { value: { SystemRoot: 'C:\\Windows', TEMP: 'untrusted', TMP: 'untrusted', SECRET: 'not forwarded' } },
  }));
  return import('../src/ledger/process-start.js');
}

it('uses Windows creation ticks, caches only its own identity and does not forward temp overrides', async () => {
  const { processStart } = await platform('win32');
  fake.run.mockReturnValueOnce(' 63800000000000\r\n').mockReturnValueOnce('').mockReturnValueOnce('bad ticks');
  expect(processStart(41)).toBe('63800000000000');
  expect(processStart(41)).toBe('63800000000000');
  expect(processStart(42)).toBeUndefined();
  expect(() => processStart(43)).toThrow('Invalid Windows process start time.');
  expect(fake.run).toHaveBeenCalledTimes(3);
  expect(fake.run).toHaveBeenNthCalledWith(1, expect.stringContaining('powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-Command', expect.stringContaining('GetProcessById(41)')],
    { env: { SystemRoot: 'C:\\Windows' }, encoding: 'utf8', timeout: 4000, windowsHide: true });
  for (const pid of [0, -1, 1.5, Infinity, 2 ** 32]) expect(() => processStart(pid)).toThrow(RangeError);
  expect(fake.run).toHaveBeenCalledTimes(3);
});

it('reads Linux boot IDs and process start ticks; missing processes are distinct from malformed data', async () => {
  const { processStart } = await platform('linux');
  const stat = (state: string, ticks: string) => `42 (name (with spaces)) ${[state, ...Array<string>(18).fill('0'), ticks].join(' ')}`;
  fake.read.mockReturnValueOnce(stat('S', '123')).mockReturnValueOnce('boot-id\n')
    .mockReturnValueOnce(stat('Z', '456')).mockReturnValueOnce(stat('X', '789'))
    .mockImplementationOnce(() => { throw Object.assign(new Error('gone'), { code: 'ENOENT' }); })
    .mockReturnValueOnce(stat('R', 'bad'))
    .mockImplementationOnce(() => { throw Object.assign(new Error('access denied'), { code: 'EACCES' }); });
  expect(processStart(42)).toBe('boot-id:123');
  for (const pid of [43, 44, 45]) expect(processStart(pid)).toBeUndefined();
  expect(() => processStart(46)).toThrow('Invalid Linux process start time.');
  expect(() => processStart(47)).toThrow('access denied');
  expect(fake.read).toHaveBeenCalledWith('/proc/42/stat', 'utf8');
  expect(fake.read).toHaveBeenCalledWith('/proc/sys/kernel/random/boot_id', 'utf8');
});

it('fails closed on unsupported platforms', async () => {
  const { processStart } = await platform('darwin');
  expect(() => processStart(42)).toThrow('not supported on darwin');
  expect(fake.read).not.toHaveBeenCalled();
  expect(fake.run).not.toHaveBeenCalled();
});
