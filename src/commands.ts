import { doctor } from './doctor.js';
import type { Check } from './doctor.js';

const usage = 'Usage: deja <run | resume | report | doctor>';
const doctorUsage = 'Usage: deja doctor\nCheck local prerequisites and whether required settings are present.';

interface CommandOptions {
  runDoctor?: () => Promise<Check[]>;
  runOnce?: (out: (text: string) => void) => Promise<number>;
  resume?: (out: (text: string) => void) => Promise<number>;
  out?: (text: string) => void;
  err?: (text: string) => void;
}

export async function runCli(args: readonly string[], {
  runDoctor = doctor,
  runOnce = async (print) => (await import('./workflow/run-once.js')).runOnce(process.cwd(), print),
  resume = async (print) => (await import('./workflow/run-once.js')).runOnce(process.cwd(), print, true),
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
      err('Repeat could not start: check the local run ledger and workspace access.');
      return 1;
    }
  }
  if (command === 'run' && args.length === 2 && (option === '--help' || option === '-h')) {
    out('Usage: deja run --once\nRun at most one bounded functional Repeat suspect without merging.');
    return 0;
  }
  if (command === 'run' || command === 'resume' || command === 'report') {
    err(`deja ${command} is not implemented yet.`);
  } else {
    err(usage);
  }
  return 2;
}
