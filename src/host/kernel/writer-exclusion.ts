// OS-level Writer exclusion verification for Host-managed plan turns.
// Ensures the Codex App Server process group and observed descendants have
// exited before Kernel verification and settlement begin.

import { spawnSync } from 'node:child_process';
import type { CodexAppServerProcessInfo } from './codex-app-server-transport.js';
import { cleanupWindowsTimeoutProcessTree } from './proof/process-tree.js';

export interface PosixProcessRow {
  pid: number;
  ppid: number;
  pgid: number;
}

export interface WriterExclusionVerification {
  verified: boolean;
  mechanism: 'posix-process-group' | 'windows-process-tree' | 'unverified';
  reason: string | null;
  survivors: number[];
}

export interface VerifyWriterExclusionOptions {
  platform?: NodeJS.Platform;
  readPosixProcessTable?: () => { ok: true; rows: PosixProcessRow[] } | { ok: false; reason: string };
  signalProcessGroup?: (pgid: number, signal: NodeJS.Signals) => void;
  settleWaitMs?: number;
}

const sleepMs = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export const readDefaultPosixProcessTable = (): { ok: true; rows: PosixProcessRow[] } | { ok: false; reason: string } => {
  const result = spawnSync('ps', ['-eo', 'pid=,ppid=,pgid='], {
    encoding: 'utf8',
    timeout: 5000,
    maxBuffer: 8 * 1024 * 1024,
  });
  if (result.error || result.status !== 0) {
    return { ok: false, reason: 'writer_exclusion_process_table_unavailable' };
  }
  const rows: PosixProcessRow[] = [];
  for (const rawLine of String(result.stdout || '').split(/\r?\n/u)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(/\s+/u);
    if (parts.length < 3) continue;
    const pid = Number(parts[0]);
    const ppid = Number(parts[1]);
    const pgid = Number(parts[2]);
    if (Number.isInteger(pid) && pid > 0 && Number.isInteger(ppid) && ppid >= 0 && Number.isInteger(pgid) && pgid > 0) {
      rows.push({ pid, ppid, pgid });
    }
  }
  return { ok: true, rows };
};

const findPosixSurvivors = (
  rows: readonly PosixProcessRow[],
  targetPid: number,
  targetPgid: number,
): number[] => {
  const matched = new Set<number>();
  for (const row of rows) {
    if (row.pid === targetPid || row.pgid === targetPgid || row.ppid === targetPid) {
      matched.add(row.pid);
    }
  }
  // Walk any remaining descendants whose ppid is already in matched.
  let grew = true;
  while (grew) {
    grew = false;
    for (const row of rows) {
      if (!matched.has(row.pid) && matched.has(row.ppid)) {
        matched.add(row.pid);
        grew = true;
      }
    }
  }
  return [...matched].sort((a, b) => a - b);
};

const defaultSignalGroup = (pgid: number, signal: NodeJS.Signals): void => {
  try {
    process.kill(-pgid, signal);
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code !== 'ESRCH') throw error;
  }
};

export async function verifyWriterGroupExited(
  processInfo: CodexAppServerProcessInfo,
  options: VerifyWriterExclusionOptions = {},
): Promise<WriterExclusionVerification> {
  const platform = options.platform ?? process.platform;
  if (processInfo.pid === null || !Number.isInteger(processInfo.pid) || processInfo.pid <= 0) {
    return {
      verified: false,
      mechanism: 'unverified',
      reason: 'writer_exclusion_pid_missing',
      survivors: [],
    };
  }

  if (platform === 'win32') {
    const cleanup = cleanupWindowsTimeoutProcessTree({
      launcherPid: processInfo.pid,
      expectedCommand: processInfo.executable,
      expectedArgs: processInfo.args,
      startedAt: processInfo.startedAt,
      platform: 'win32',
    });
    const survivors = Array.isArray(cleanup.survivors) ? cleanup.survivors : [];
    const verified = cleanup.status === 'completed' && survivors.length === 0;
    return {
      verified,
      mechanism: 'windows-process-tree',
      reason: verified ? null : String(cleanup.reason || 'writer_exclusion_unconfirmed'),
      survivors,
    };
  }

  if (!processInfo.detached || processInfo.pgid === null || processInfo.pgid <= 0) {
    return {
      verified: false,
      mechanism: 'unverified',
      reason: 'writer_exclusion_process_group_required',
      survivors: [],
    };
  }

  const readTable = options.readPosixProcessTable ?? readDefaultPosixProcessTable;
  const signalGroup = options.signalProcessGroup ?? defaultSignalGroup;
  const waitMs = options.settleWaitMs ?? 150;

  let snapshot = readTable();
  if (!snapshot.ok) {
    return {
      verified: false,
      mechanism: 'unverified',
      reason: snapshot.reason,
      survivors: [],
    };
  }

  let survivors = findPosixSurvivors(snapshot.rows, processInfo.pid, processInfo.pgid);
  if (survivors.length === 0) {
    return {
      verified: true,
      mechanism: 'posix-process-group',
      reason: null,
      survivors: [],
    };
  }

  // First try graceful SIGTERM to the detached process group, then SIGKILL.
  try {
    signalGroup(processInfo.pgid, 'SIGTERM');
  } catch {
    // Verification below fails closed if any survivor remains.
  }
  await sleepMs(waitMs);
  snapshot = readTable();
  if (!snapshot.ok) {
    return {
      verified: false,
      mechanism: 'unverified',
      reason: snapshot.reason,
      survivors,
    };
  }
  survivors = findPosixSurvivors(snapshot.rows, processInfo.pid, processInfo.pgid);
  if (survivors.length === 0) {
    return {
      verified: true,
      mechanism: 'posix-process-group',
      reason: null,
      survivors: [],
    };
  }

  try {
    signalGroup(processInfo.pgid, 'SIGKILL');
  } catch {
    // Verification below fails closed if any survivor remains.
  }
  await sleepMs(waitMs);
  snapshot = readTable();
  if (!snapshot.ok) {
    return {
      verified: false,
      mechanism: 'unverified',
      reason: snapshot.reason,
      survivors,
    };
  }
  survivors = findPosixSurvivors(snapshot.rows, processInfo.pid, processInfo.pgid);
  return {
    verified: survivors.length === 0,
    mechanism: 'posix-process-group',
    reason: survivors.length === 0 ? null : 'writer_exclusion_survivors_detected',
    survivors,
  };
}
