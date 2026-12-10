import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { VerificationCheckSummary } from '../contracts/policy.js';
import type { VerificationSpec } from '../contracts/task-contract.js';

export interface CollectedCheckFact extends VerificationCheckSummary {
  verificationId?: string;
  commandIndex?: number;
  durationMs: number;
  processSettled: boolean;
  stdoutLogPath?: string | null;
  stderrLogPath?: string | null;
  stdoutFileTruncated?: boolean;
  stderrFileTruncated?: boolean;
  logPersistError?: string | null;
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
    logDir?: string;
    verificationIds?: readonly string[];
  }): Promise<FactCollectionResult>;
}

export interface ShellFactCollectorOptions {
  maxLogFileBytes?: number;
}

export const DEFAULT_MAX_LOG_FILE_BYTES = 2 * 1024 * 1024;
const EXCERPT_HEAD_CHARS = 500;
const EXCERPT_TAIL_CHARS = 1_500;
const MAX_EXCERPT_CHARS = EXCERPT_HEAD_CHARS + EXCERPT_TAIL_CHARS;

const sanitizeFileSegment = (value: string): string => (
  value.replace(/[^a-zA-Z0-9._-]+/g, '_')
);

class BoundedStreamCapture {
  private totalChars = 0;
  private shortFull = '';
  private exceededExcerpt = false;
  private head = '';
  private tail = '';

  private readonly fileChunks: Buffer[] = [];
  private fileBytesWritten = 0;
  private fileTruncated = false;
  private hasNonWhitespace = false;

  constructor(private readonly maxLogFileBytes: number) {}

  append(chunk: string): void {
    if (!chunk) return;
    if (!this.hasNonWhitespace && chunk.trim().length > 0) {
      this.hasNonWhitespace = true;
    }

    this.totalChars += chunk.length;

    if (!this.exceededExcerpt) {
      if (this.shortFull.length + chunk.length <= MAX_EXCERPT_CHARS) {
        this.shortFull += chunk;
      } else {
        const combined = this.shortFull + chunk;
        this.exceededExcerpt = true;
        this.head = combined.slice(0, EXCERPT_HEAD_CHARS);
        this.tail = combined.slice(-EXCERPT_TAIL_CHARS);
        this.shortFull = '';
      }
    } else {
      if (chunk.length >= EXCERPT_TAIL_CHARS) {
        this.tail = chunk.slice(-EXCERPT_TAIL_CHARS);
      } else {
        this.tail = (this.tail + chunk).slice(-EXCERPT_TAIL_CHARS);
      }
    }

    if (this.maxLogFileBytes > 0) {
      const buf = Buffer.from(chunk, 'utf8');
      const remaining = this.maxLogFileBytes - this.fileBytesWritten;
      if (remaining > 0) {
        if (buf.length <= remaining) {
          this.fileChunks.push(buf);
          this.fileBytesWritten += buf.length;
        } else {
          this.fileChunks.push(buf.subarray(0, remaining));
          this.fileBytesWritten += remaining;
          this.fileTruncated = true;
        }
      } else if (buf.length > 0) {
        this.fileTruncated = true;
      }
    }
  }

  buildExcerpt(): string {
    if (!this.exceededExcerpt) {
      return this.shortFull.trim();
    }
    const omitted = Math.max(0, this.totalChars - EXCERPT_HEAD_CHARS - EXCERPT_TAIL_CHARS);
    const headPart = this.head.trimEnd();
    const tailPart = this.tail.trimStart();
    return `${headPart}\n... [${omitted} chars omitted] ...\n${tailPart}`;
  }

  persistIfNeeded(logPath: string | null): {
    logPath: string | null;
    fileTruncated: boolean;
    persistError: string | null;
  } {
    if (!logPath || !this.hasNonWhitespace) {
      return { logPath: null, fileTruncated: false, persistError: null };
    }
    try {
      mkdirSync(path.dirname(logPath), { recursive: true });
      let content = Buffer.concat(this.fileChunks);
      if (this.fileTruncated) {
        const marker = Buffer.from(
          `\n... [log file truncated at ${this.maxLogFileBytes} bytes; additional output omitted from file]\n`,
          'utf8',
        );
        content = Buffer.concat([content, marker]);
      }
      writeFileSync(logPath, content);
      return { logPath, fileTruncated: this.fileTruncated, persistError: null };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return { logPath: null, fileTruncated: false, persistError: msg };
    }
  }
}

const runShellCommand = (
  cwd: string,
  command: string,
  timeoutMs: number,
  options: {
    verificationId?: string;
    commandIndex: number;
    logDir?: string;
    maxLogFileBytes: number;
  },
): Promise<CollectedCheckFact> => new Promise((resolve) => {
  const startedAt = Date.now();
  const child = spawn(command, {
    cwd,
    shell: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });

  const stdoutCapture = new BoundedStreamCapture(options.maxLogFileBytes);
  const stderrCapture = new BoundedStreamCapture(options.maxLogFileBytes);
  let timedOut = false;
  let settled = false;
  let graceTimer: ReturnType<typeof setTimeout> | null = null;

  const baseLogName = options.verificationId
    ? sanitizeFileSegment(options.verificationId)
    : `check-${options.commandIndex + 1}-${startedAt}`;
  const plannedStdoutPath = options.logDir ? path.join(options.logDir, `${baseLogName}.stdout.log`) : null;
  const plannedStderrPath = options.logDir ? path.join(options.logDir, `${baseLogName}.stderr.log`) : null;

  const finish = (exitCode: number | null, processSettled: boolean): void => {
    if (settled) return;
    settled = true;
    clearTimeout(timeoutTimer);
    if (graceTimer) clearTimeout(graceTimer);
    const durationMs = Math.max(0, Date.now() - startedAt);
    const stdoutPersisted = stdoutCapture.persistIfNeeded(plannedStdoutPath);
    const stderrPersisted = stderrCapture.persistIfNeeded(plannedStderrPath);
    const persistErrors = [
      stdoutPersisted.persistError ? `stdout: ${stdoutPersisted.persistError}` : null,
      stderrPersisted.persistError ? `stderr: ${stderrPersisted.persistError}` : null,
    ].filter((entry): entry is string => entry !== null);
    const logPersistError = persistErrors.length > 0 ? persistErrors.join('; ') : null;
    resolve({
      ...(options.verificationId ? { verificationId: options.verificationId } : {}),
      commandIndex: options.commandIndex,
      command,
      exitCode,
      timedOut,
      processSettled,
      durationMs,
      stdoutExcerpt: stdoutCapture.buildExcerpt(),
      stderrExcerpt: stderrCapture.buildExcerpt(),
      stdoutLogPath: stdoutPersisted.logPath,
      stderrLogPath: stderrPersisted.logPath,
      stdoutFileTruncated: stdoutPersisted.fileTruncated,
      stderrFileTruncated: stderrPersisted.fileTruncated,
      logPersistError,
      passed: !timedOut && processSettled && exitCode === 0,
    });
  };

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    if (!settled) stdoutCapture.append(chunk);
  });

  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => {
    if (!settled) stderrCapture.append(chunk);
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
    stderrCapture.append(`\n${error.message}`);
    finish(null, true);
  });

  child.on('close', (code) => {
    finish(code, true);
  });
});

export class ShellFactCollector implements FactCollector {
  private readonly maxLogFileBytes: number;

  constructor(options: ShellFactCollectorOptions = {}) {
    this.maxLogFileBytes = options.maxLogFileBytes ?? DEFAULT_MAX_LOG_FILE_BYTES;
  }

  async runChecks(input: {
    cwd: string;
    phase: 'slice' | 'final_gate';
    specs: readonly VerificationSpec[];
    logDir?: string;
    verificationIds?: readonly string[];
  }): Promise<FactCollectionResult> {
    const checks: CollectedCheckFact[] = [];
    for (let idx = 0; idx < input.specs.length; idx += 1) {
      const spec = input.specs[idx]!;
      const verificationId = input.verificationIds?.[idx];
      const fact = await runShellCommand(input.cwd, spec.command, spec.timeoutMs, {
        ...(verificationId ? { verificationId } : {}),
        commandIndex: idx,
        ...(input.logDir ? { logDir: input.logDir } : {}),
        maxLogFileBytes: this.maxLogFileBytes,
      });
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
