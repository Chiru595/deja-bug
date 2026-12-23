import { describe, expect, it, vi } from 'vitest';
import { runCli } from '../src/commands.js';

function setup() {
  const out = vi.fn();
  const err = vi.fn();
  const runDoctor = vi.fn(async () => [{ name: 'Docker', ok: true, detail: 'Ready.' }]);
  return { out, err, runDoctor };
}

describe('deja CLI', () => {
  it.each([[], ['-h'], ['--help'], ['doctor', '-h'], ['doctor', '--help']])('shows help for %j without probing', async (...args) => {
    const options = setup();
    expect(await runCli(args, options)).toBe(0);
    expect(options.out).toHaveBeenCalledWith(expect.stringContaining('Usage: deja'));
    expect(options.runDoctor).not.toHaveBeenCalled();
  });

  it('requires the explicit --once flag to run Repeat', async () => {
    const options = setup();
    const runOnce = vi.fn(async () => 0);
    expect(await runCli(['run', '--once'], { ...options, runOnce })).toBe(0);
    expect(runOnce).toHaveBeenCalledWith(options.out);
    expect(await runCli(['run', '--once', 'extra'], { ...options, runOnce })).toBe(2);
    expect(runOnce).toHaveBeenCalledOnce();
  });

  it('prints passing checks and returns zero', async () => {
    const options = setup();
    expect(await runCli(['doctor'], options)).toBe(0);
    expect(options.out.mock.calls).toEqual([['[OK] Docker: Ready.'], ['Doctor: all local checks passed.']]);
  });

  it('prints failing checks and returns one', async () => {
    const options = setup();
    options.runDoctor.mockResolvedValue([{ name: 'Docker', ok: false, detail: 'Start Docker.' }]);
    expect(await runCli(['doctor'], options)).toBe(1);
    expect(options.out.mock.calls).toEqual([['[FAIL] Docker: Start Docker.'], ['Doctor: 1 local check(s) failed.']]);
  });

  it('does not echo unexpected errors', async () => {
    const options = setup();
    options.runDoctor.mockRejectedValue(new Error('sensitive details'));
    expect(await runCli(['doctor'], options)).toBe(1);
    expect(options.err.mock.calls).toEqual([['Doctor: could not complete the checks.']]);
  });

  it('resumes an interrupted Repeat run with no arguments', async () => {
    const options = setup();
    const resume = vi.fn(async () => 0);
    expect(await runCli(['resume'], { ...options, resume })).toBe(0);
    expect(resume).toHaveBeenCalledWith(options.out);
  });

  it('dispatches the night and trial separately, with separate reports', async () => {
    const runNight = vi.fn(async () => 0);
    const report = vi.fn(async (mode: string) => `Report: ${mode}`);
    const resumeTrial = vi.fn(async () => 0);
    const options = { ...setup(), runNight, report, resumeTrial };
    expect(await runCli(['run'], options)).toBe(0);
    expect(await runCli(['run', '--minutes', '10'], options)).toBe(0);
    expect(runNight.mock.calls).toEqual([['night', options.out], ['trial', options.out]]);
    expect(await runCli(['report'], options)).toBe(0);
    expect(await runCli(['report', '--trial'], options)).toBe(0);
    expect(report.mock.calls).toEqual([['night'], ['trial']]);
    expect(await runCli(['resume', '--trial'], options)).toBe(0);
    expect(resumeTrial).toHaveBeenCalledExactlyOnceWith(options.out);
  });

  it.each([['doctor', 'extra'], ['unknown'], ['run', '--minutes', '11'], ['resume', 'extra'], ['report', 'extra'], ['--help', 'extra']])(
    'rejects unavailable or invalid arguments %j without probing', async (...args) => {
      const options = setup();
      expect(await runCli(args, options)).toBe(2);
      expect(options.err).toHaveBeenCalledOnce();
      expect(options.runDoctor).not.toHaveBeenCalled();
    },
  );
});
