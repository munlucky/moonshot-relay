import { spawn } from 'node:child_process';
import type { VerificationCheckSummary } from '../contracts/policy.js';
import type { VerificationSpec } from '../contracts/task-contract.js';

export interface CollectedCheckFact extends VerificationCheckSummary {
  durationMs: number;
  processSettled: boolean;
}

export interface FactCollectionResult {
  phase: 'slice' | 'final_gate';
  allPassed: boolean;
  allSettled: boolean;
  checks: CollectedCheckFact[];
}

export interface FactCollector {
  runChecks(input: {
    cwd: string;
    phase: 'slice' | 'final_gate';
    specs: readonly VerificationSpec[];
  }): Promise<FactCollectionResult>;
}

const MAX_EXCERPT_CHARS = 2_000;

const excerpt = (text: string): string => {
  const trimmed = text.trim();
  if (trimmed.length <= MAX_EXCERPT_CHARS) return trimmed;
  return `${trimmed.slice(0, MAX_EXCERPT_CHARS)}\n... [truncated]`;
};

const runShellCommand = (
  cwd: string,
  command: string,
  timeoutMs: number,
): Promise<CollectedCheckFact> => new Promise((resolve) => {
  const startedAt = Date.now();
  const child = spawn(command, {
    cwd,
    shell: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });

  let stdout = '';
  let stderr = '';
  let timedOut = false;
  let settled = false;
  let graceTimer: ReturnType<typeof setTimeout> | null = null;

  const finish = (exitCode: number | null, processSettled: boolean): void => {
    if (settled) return;
    settled = true;
    clearTimeout(timeoutTimer);
    if (graceTimer) clearTimeout(graceTimer);
    const durationMs = Math.max(0, Date.now() - startedAt);
    resolve({
      command,
      exitCode,
      timedOut,
      processSettled,
      durationMs,
      stdoutExcerpt: excerpt(stdout),
      stderrExcerpt: excerpt(stderr),
      passed: !timedOut && processSettled && exitCode === 0,
    });
  };

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    if (!settled && stdout.length < MAX_EXCERPT_CHARS * 2) stdout += chunk;
  });

  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => {
    if (!settled && stderr.length < MAX_EXCERPT_CHARS * 2) stderr += chunk;
  });

  const timeoutTimer = setTimeout(() => {
    timedOut = true;
    try {
      child.kill('SIGTERM');
    } catch {
      // Ignore kill errors
    }

    const settleGraceMs = Math.min(100, Math.max(25, Math.floor(timeoutMs / 2)));
    graceTimer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore
      }
      try {
        child.stdout.destroy();
      } catch {
        // Ignore
      }
      try {
        child.stderr.destroy();
      } catch {
        // Ignore
      }
      try {
        child.unref();
      } catch {
        // Ignore
      }
      finish(null, false);
    }, settleGraceMs);
  }, timeoutMs);

  child.on('error', (error) => {
    stderr += `\n${error.message}`;
    finish(null, true);
  });

  child.on('close', (code) => {
    finish(code, true);
  });
});

export class ShellFactCollector implements FactCollector {
  async runChecks(input: {
    cwd: string;
    phase: 'slice' | 'final_gate';
    specs: readonly VerificationSpec[];
  }): Promise<FactCollectionResult> {
    const checks: CollectedCheckFact[] = [];
    for (const spec of input.specs) {
      const fact = await runShellCommand(input.cwd, spec.command, spec.timeoutMs);
      checks.push(fact);
      if (!fact.processSettled) break;
    }
    return {
      phase: input.phase,
      allPassed: checks.every((item) => item.passed),
      allSettled: checks.every((item) => item.processSettled),
      checks,
    };
  }
}
