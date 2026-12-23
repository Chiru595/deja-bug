import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

let ownStart: string | undefined;

/** Read the OS start identity, not an estimate derived from wall-clock time or uptime. */
export function processStart(pid: number): string | undefined {
  if (!Number.isSafeInteger(pid) || pid < 1 || pid > 0xffff_ffff) throw new RangeError('Invalid process ID.');
  if (pid === process.pid && ownStart !== undefined) return ownStart;
  let start: string | undefined;
  if (process.platform === 'win32') {
    const root = process.env.SystemRoot ?? 'C:\\Windows';
    const powershell = join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    // Absence is distinct from an unreadable start time.
    const script = `
      $ErrorActionPreference = 'Stop'
      try { $p = [System.Diagnostics.Process]::GetProcessById(${pid}) }
      catch [System.ArgumentException] { exit 0 }
      try { $start = $p.StartTime }
      catch {
        $row = Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}'
        if ($null -eq $row) { exit 0 }
        $start = $row.CreationDate
      }
      if ($null -eq $start) { throw 'Process start time is unavailable.' }
      [Console]::WriteLine($start.ToUniversalTime().Ticks)
    `;
    const output = execFileSync(powershell, ['-NoProfile', '-NonInteractive', '-Command', script], {
      encoding: 'utf8', timeout: 4_000, windowsHide: true,
      // The lookup needs neither the parent's temporary-directory overrides nor other variables.
      env: { SystemRoot: root },
    }).trim();
    if (output !== '' && !/^\d+$/.test(output)) throw new Error('Invalid Windows process start time.');
    start = output === '' ? undefined : output;
  } else if (process.platform === 'linux') {
    let stat: string;
    try {
      stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;
      throw error;
    }
    // comm can contain spaces and parentheses; the fields after its last ')' begin at field 3.
    const fields = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/);
    if (fields[0] === 'Z' || fields[0] === 'X') return undefined;
    const ticks = fields[19];
    if (ticks === undefined || !/^\d+$/.test(ticks)) throw new Error('Invalid Linux process start time.');
    start = `${readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()}:${ticks}`;
  } else {
    throw new Error(`Process start-time lookup is not supported on ${process.platform}.`);
  }
  if (pid === process.pid) ownStart = start;
  return start;
}
