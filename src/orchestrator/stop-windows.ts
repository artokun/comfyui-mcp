import { execFile } from "node:child_process";
import { isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

/**
 * Windows providers can exit before their helpers. Snapshot only descendants
 * of this instance while their parent chain is intact. Return no command lines
 * or paths. Never act on an arbitrary PID from the control message.
 */
export async function observeWindowsChildren(): Promise<() => Promise<boolean>> {
  const root = process.env.SystemRoot;
  if (!root || !isAbsolute(root)) throw new Error("No Windows system directory");
  const shell = join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const script = `
    $ErrorActionPreference = 'Stop'
    $fields = 'ProcessId', 'ParentProcessId', 'CreationDate'
    $parents = @(Get-CimInstance Win32_Process -Property $fields -Filter 'ProcessId = ${process.pid}')
    if ($parents.Count -ne 1) { throw 'Missing orchestrator' }
    $seen = @{}
    $seen[$PID] = $true
    $seen[${process.pid}] = $true
    for ($i = 0; $i -lt $parents.Count; ++$i) {
      $p = $parents[$i]
      $filter = 'ParentProcessId = ' + $p.ProcessId
      foreach ($c in Get-CimInstance Win32_Process -Property $fields -Filter $filter) {
        $id = [int]$c.ProcessId
        if ($seen.ContainsKey($id) -or $c.CreationDate -lt $p.CreationDate) { continue }
        $seen[$id] = $true
        $parents += $c
        $id
      }
    }
  `;
  const { stdout } = await promisify(execFile)(shell, [
    "-NoProfile", "-NonInteractive", "-Command", script,
  ], { windowsHide: true, timeout: 10_000 });
  const children = stdout.trim().split(/\s+/).filter(Boolean).map(Number);
  if (children.some(pid => !Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid))
    throw new Error("Invalid Windows child process snapshot");
  return () => waitForChildExit(children);
}

function alive(pid: number): boolean {
  try {
    // Signal zero only checks liveness. A recycled or inaccessible PID can
    // delay the acknowledgement, but can never terminate another process.
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

export async function waitForChildExit(
  children: number[], timeoutMs = 20_000, present = alive,
): Promise<boolean> {
  const until = Date.now() + timeoutMs;
  let pending = children.filter(present);
  while (pending.length && Date.now() < until) {
    await delay(100);
    pending = pending.filter(present);
  }
  return pending.length === 0;
}
