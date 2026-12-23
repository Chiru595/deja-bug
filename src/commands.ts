import { doctor } from './doctor.js';
import type { Check } from './doctor.js';
import type { NightMode } from './workflow/night-report.js';

const usage = 'Usage: deja <run | resume | report | doctor>';
const doctorUsage = 'Usage: deja doctor\nCheck local prerequisites and whether required settings are present.';

interface CommandOptions {
  runDoctor?: () => Promise<Check[]>;
  runOnce?: (out: (text: string) => void) => Promise<number>;
  runNight?: (mode: NightMode, out: (text: string) => void) => Promise<number>;
  resume?: (out: (text: string) => void) => Promise<number>;
  resumeTrial?: (out: (text: string) => void) => Promise<number>;
  report?: (mode: NightMode) => Promise<string>;
  out?: (text: string) => void;
  err?: (text: string) => void;
}

export async function runCli(args: readonly string[], {
  runDoctor = doctor,
  runOnce = async (print) => (await import('./workflow/run-once.js')).runOnce(process.cwd(), print),
  runNight = async (mode, print) => (await import('./workflow/run-night.js')).runNight(process.cwd(), mode, print),
  resume = async (print) => {
    const cwd = process.cwd();
    const mode = (await import('./workflow/night-report.js')).outstandingNight(cwd);
    if (mode) return (await import('./workflow/run-night.js')).runNight(cwd, mode, print, true);
    return (await import('./workflow/run-once.js')).runOnce(cwd, print, true);
  },
  resumeTrial = async (print) => (await import('./workflow/run-night.js')).runNight(process.cwd(), 'trial', print, true),
  report = async (mode) => (await import('./workflow/night-report.js')).showNightReport(process.cwd(), mode),
  out = console.log,
  err = console.error,
}: CommandOptions = {}): Promise<number> {
  const [command, option] = args;
  if (args.length === 0 || ((command === '--help' || command === '-h') && args.length === 1)) {
    out(usage);
    return 0;
  }
  if (command === 'doctor') {
    if (args.length === 2 && (option === '--help' || option === '-h')) {
      out(doctorUsage);
      return 0;
    }
    if (args.length !== 1) {
      err(doctorUsage);
      return 2;
    }
    try {
      const checks = await runDoctor();
      for (const check of checks) {
        out(`[${check.ok ? 'OK' : 'FAIL'}] ${check.name}: ${check.detail}`);
      }
      const failed = checks.filter((check) => !check.ok).length;
      out(failed === 0 ? 'Doctor: all local checks passed.' : `Doctor: ${failed} local check(s) failed.`);
      return failed === 0 ? 0 : 1;
    } catch {
      err('Doctor: could not complete the checks.');
      return 1;
    }
  }
  if ((command === 'run' && args.length === 2 && option === '--once') || (command === 'resume' && args.length === 1)) {
    try {
      return await (command === 'resume' ? resume : runOnce)(out);
    } catch {
      err('Could not run or resume: check the local run ledger and workspace access.');
      return 1;
    }
  }
  if (command === 'run' && args.length === 2 && (option === '--help' || option === '-h')) {
    out('Usage: deja run [--minutes 10 | --once]\nRun the six-hour night queue, its isolated $5 trial, or the bounded Repeat pilot.');
    return 0;
  }
  try {
    if (command === 'resume' && args.length === 2 && option === '--trial') return await resumeTrial(out);
    if (command === 'run' && args.length === 1) return await runNight('night', out);
    if (command === 'run' && args.length === 3 && option === '--minutes' && args[2] === '10') return await runNight('trial', out);
    if (command === 'report' && (args.length === 1 || (args.length === 2 && option === '--trial'))) {
      out(await report(option === '--trial' ? 'trial' : 'night'));
      return 0;
    }
  } catch (error) {
    err(error instanceof Error ? error.message : 'Could not open the unattended run ledger.');
    return 1;
  }
  err(usage);
  return 2;
}
