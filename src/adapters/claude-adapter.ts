import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import {
  parseWorkerSignal,
  WORKER_SIGNAL_JSON_SCHEMA,
  type WorkerAdapter,
  type WorkerExecutionError,
  type WorkerTurnOutcome,
  type WorkerTurnRequest,
  type WorkerTurnStatus,
  type WorkerUsage,
} from '../contracts/worker-contract.js';
import type {
  ReadOnlyStructuredRunner,
  SpawnAppServerFn,
  StructuredReadOnlyTurnOutcome,
  StructuredReadOnlyTurnRequest,
} from './codex-adapter.js';

type RecordValue = Record<string, unknown>;

export interface ClaudeWorkerAdapterOptions {
  executable?: string;
  args?: string[];
  env?: NodeJS.ProcessEnv;
  model?: string;
  effort?: string;
  idleTimeoutMs?: number;
  shutdownGraceMs?: number;
  spawnProcess?: SpawnAppServerFn;
}

const DEFAULT_IDLE_TIMEOUT_MS = 600_000;
const DEFAULT_SHUTDOWN_GRACE_MS = 3_000;
const MAX_LINE_BYTES = 4 * 1024 * 1024;
const MAX_STDERR_BYTES = 8 * 1024;

const asRecord = (value: unknown): RecordValue | null => (
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as RecordValue
    : null
);

const asNonEmptyString = (value: unknown): string | null => (
  typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
);

const toNum = (val: unknown): number | null => (
  typeof val === 'number' && Number.isSafeInteger(val) && val >= 0 ? val : null
);

const waitWithTimeout = async <T>(promise: Promise<T>, timeoutMs: number): Promise<T | null> => {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      promise,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
};

export class ClaudeWorkerAdapter implements WorkerAdapter, ReadOnlyStructuredRunner {
  private readonly options: ClaudeWorkerAdapterOptions;

  constructor(options: ClaudeWorkerAdapterOptions = {}) {
    this.options = options;
  }

  async runTurn(request: WorkerTurnRequest): Promise<WorkerTurnOutcome> {
    const raw = await this.executeClaudeTurn({
      cwd: request.cwd,
      prompt: request.prompt,
      outputSchema: WORKER_SIGNAL_JSON_SCHEMA,
      readOnly: false,
      resumeSessionId: request.resumeThreadId ?? null,
      ...(request.developerInstructions !== undefined
        ? { developerInstructions: request.developerInstructions }
        : {}),
      ...(request.model !== undefined ? { model: request.model } : {}),
      ...(request.effort !== undefined ? { effort: request.effort } : {}),
      ...(request.timeoutMs !== undefined ? { timeoutMs: request.timeoutMs } : {}),
      ...(request.signal !== undefined ? { signal: request.signal } : {}),
    });

    const parsedSignal = parseWorkerSignal(raw.finalMessageText);
    return {
      runId: request.runId,
      threadId: raw.sessionId,
      turnId: null,
      status: raw.status,
      turnSettled: raw.turnSettled,
      usage: raw.usage,
      executionError: raw.executionError,
      signalStatus: parsedSignal.signalStatus,
      signal: parsedSignal.signal,
      rawMessage: raw.finalMessageText,
    };
  }

  async runStructuredReadOnlyTurn(
    request: StructuredReadOnlyTurnRequest,
  ): Promise<StructuredReadOnlyTurnOutcome> {
    const raw = await this.executeClaudeTurn({
      cwd: request.cwd,
      prompt: request.prompt,
      outputSchema: request.outputSchema,
      readOnly: true,
      resumeSessionId: null,
      ...(request.developerInstructions !== undefined
        ? { developerInstructions: request.developerInstructions }
        : {}),
      ...(request.model !== undefined ? { model: request.model } : {}),
      ...(request.effort !== undefined ? { effort: request.effort } : {}),
      ...(request.timeoutMs !== undefined ? { timeoutMs: request.timeoutMs } : {}),
      ...(request.signal !== undefined ? { signal: request.signal } : {}),
    });

    return {
      ok: raw.turnSettled && raw.status === 'completed' && raw.executionError === null && raw.finalMessageText !== null,
      turnSettled: raw.turnSettled,
      status: raw.status,
      rawText: raw.finalMessageText,
      error: raw.executionError,
    };
  }

  private async executeClaudeTurn(input: {
    cwd: string;
    prompt: string;
    outputSchema: Record<string, unknown>;
    readOnly: boolean;
    resumeSessionId: string | null;
    developerInstructions?: string;
    model?: string;
    effort?: string;
    timeoutMs?: number;
    signal?: AbortSignal;
  }): Promise<{
    sessionId: string | null;
    status: WorkerTurnStatus;
    turnSettled: boolean;
    usage: WorkerUsage | null;
    executionError: WorkerExecutionError | null;
    finalMessageText: string | null;
  }> {
    if (input.signal?.aborted) {
      return {
        sessionId: input.resumeSessionId,
        status: 'interrupted',
        turnSettled: true,
        usage: null,
        executionError: {
          code: 'claude_turn_aborted',
          message: 'Claude turn aborted before start',
        },
        finalMessageText: null,
      };
    }

    const env: NodeJS.ProcessEnv = { ...process.env, ...(this.options.env ?? {}) };
    const executable = this.options.executable ?? 'claude';
    const model = asNonEmptyString(input.model) ?? asNonEmptyString(this.options.model);
    const effort = asNonEmptyString(input.effort) ?? asNonEmptyString(this.options.effort);
    const idleTimeoutMs = input.timeoutMs ?? this.options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    const shutdownGraceMs = this.options.shutdownGraceMs ?? DEFAULT_SHUTDOWN_GRACE_MS;

    const args: string[] = [
      ...(this.options.args ?? []),
      '-p',
      '--output-format', 'stream-json',
      '--verbose',
      '--json-schema', JSON.stringify(input.outputSchema),
    ];

    if (input.readOnly) {
      args.push(
        '--permission-mode', 'plan',
        '--disallowedTools', 'Edit,Write,NotebookEdit,Bash',
        '--no-session-persistence',
      );
    } else {
      args.push('--permission-mode', 'bypassPermissions');
      const resumeId = asNonEmptyString(input.resumeSessionId);
      if (resumeId) {
        args.push('--resume', resumeId);
      }
    }

    if (model) args.push('--model', model);
    if (effort) args.push('--effort', effort);
    if (input.developerInstructions && input.developerInstructions.trim()) {
      args.push('--append-system-prompt', input.developerInstructions.trim());
    }

    const spawner: SpawnAppServerFn = this.options.spawnProcess
      ?? ((cmd, cmdArgs, opts) => spawn(cmd, [...cmdArgs], {
        cwd: opts.cwd,
        env: opts.env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: opts.windowsHide,
      }));

    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawner(executable, args, {
        cwd: input.cwd,
        env,
        windowsHide: true,
      });
    } catch (error) {
      return {
        sessionId: input.resumeSessionId,
        status: 'failed',
        turnSettled: true,
        usage: null,
        executionError: {
          code: 'claude_spawn_error',
          message: error instanceof Error ? error.message : String(error),
        },
        finalMessageText: null,
      };
    }

    let childClosed = false;
    let exitCode: number | null = null;
    let resolveClosed!: () => void;
    const closedPromise = new Promise<void>((resolve) => {
      resolveClosed = resolve;
    });

    let sessionId: string | null = input.resumeSessionId;
    let finalMessageText: string | null = null;
    let usage: WorkerUsage | null = null;
    let executionError: WorkerExecutionError | null = null;
    let resultReceived = false;
    let resultStatus: WorkerTurnStatus = 'unknown';
    let stderrText = '';

    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    let resolveIdleTimeout: (() => void) | null = null;
    const clearIdleTimer = (): void => {
      if (idleTimer !== null) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
    };
    const resetIdleTimer = (): void => {
      if (!resolveIdleTimeout || childClosed) return;
      clearIdleTimer();
      idleTimer = setTimeout(() => {
        idleTimer = null;
        resolveIdleTimeout?.();
      }, idleTimeoutMs);
    };

    const parseUsage = (rawUsage: RecordValue | null): WorkerUsage | null => {
      if (!rawUsage) return null;
      const inputTokens = toNum(rawUsage.input_tokens);
      const cachedInputTokens = toNum(rawUsage.cache_read_input_tokens);
      const outputTokens = toNum(rawUsage.output_tokens);
      const cacheCreation = toNum(rawUsage.cache_creation_input_tokens) ?? 0;
      const contextTokens = inputTokens !== null
        ? inputTokens + (cachedInputTokens ?? 0) + cacheCreation
        : null;
      return { inputTokens, cachedInputTokens, outputTokens, contextTokens };
    };

    const handleEvent = (event: RecordValue): void => {
      const sid = asNonEmptyString(event.session_id);
      if (sid) sessionId = sid;

      const eventType = asNonEmptyString(event.type);
      if (eventType === 'assistant') {
        const msg = asRecord(event.message);
        const u = parseUsage(asRecord(msg?.usage));
        if (u) {
          usage = {
            inputTokens: u.inputTokens ?? usage?.inputTokens ?? null,
            cachedInputTokens: u.cachedInputTokens ?? usage?.cachedInputTokens ?? null,
            outputTokens: u.outputTokens ?? usage?.outputTokens ?? null,
            contextTokens: (u.contextTokens !== null && u.contextTokens > 0)
              ? u.contextTokens
              : (usage?.contextTokens ?? u.contextTokens),
          };
        }
        return;
      }

      if (eventType === 'result') {
        resultReceived = true;
        const u = parseUsage(asRecord(event.usage));
        if (u) {
          usage = {
            inputTokens: u.inputTokens ?? usage?.inputTokens ?? null,
            cachedInputTokens: u.cachedInputTokens ?? usage?.cachedInputTokens ?? null,
            outputTokens: u.outputTokens ?? usage?.outputTokens ?? null,
            contextTokens: usage?.contextTokens ?? u.contextTokens ?? null,
          };
        }

        const structured = asRecord(event.structured_output);
        if (structured) {
          finalMessageText = JSON.stringify(structured);
        } else if (typeof event.result === 'string' && event.result.trim().length > 0) {
          finalMessageText = event.result.trim();
        }

        const isError = event.is_error === true;
        const subtype = asNonEmptyString(event.subtype);
        if (isError || (subtype !== null && subtype !== 'success')) {
          resultStatus = 'failed';
          const errorsArr = Array.isArray(event.errors) ? event.errors : [];
          const firstErr = errorsArr.find((e): e is string => typeof e === 'string' && e.trim().length > 0);
          executionError = executionError ?? {
            code: (subtype !== null && subtype !== 'success') ? subtype : 'claude_turn_failed',
            message: firstErr ?? asNonEmptyString(event.result) ?? 'Claude turn completed with error',
          };
        } else {
          resultStatus = 'completed';
        }
      }
    };

    let stdoutBuffer = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdoutBuffer += chunk;
      let newlineIdx = stdoutBuffer.indexOf('\n');
      while (newlineIdx >= 0) {
        const line = stdoutBuffer.slice(0, newlineIdx).trim();
        stdoutBuffer = stdoutBuffer.slice(newlineIdx + 1);
        if (line.length > 0) {
          try {
            const parsed = asRecord(JSON.parse(line));
            if (parsed) {
              resetIdleTimer();
              handleEvent(parsed);
            }
          } catch {
            // Ignore non-JSON stdout noise
          }
        }
        newlineIdx = stdoutBuffer.indexOf('\n');
      }
      if (Buffer.byteLength(stdoutBuffer, 'utf8') > MAX_LINE_BYTES) {
        stdoutBuffer = '';
      }
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      if (stderrText.length < MAX_STDERR_BYTES) {
        stderrText += chunk.slice(0, MAX_STDERR_BYTES - stderrText.length);
      }
    });

    child.on('error', (err) => {
      executionError = executionError ?? {
        code: 'claude_spawn_error',
        message: err.message,
      };
    });

    child.on('close', (code) => {
      childClosed = true;
      exitCode = code;
      resolveClosed();
    });

    const stopChild = async (): Promise<boolean> => {
      if (childClosed) return true;
      try {
        child.kill('SIGTERM');
      } catch {
        // Ignore
      }
      const afterTerm = await waitWithTimeout(closedPromise, Math.max(200, Math.floor(shutdownGraceMs / 2)));
      if (afterTerm !== null || childClosed) return true;
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore
      }
      const afterKill = await waitWithTimeout(closedPromise, Math.max(200, Math.ceil(shutdownGraceMs / 2)));
      return afterKill !== null || childClosed;
    };

    // Deliver prompt via stdin to avoid OS command-line length limits
    try {
      child.stdin.end(input.prompt);
    } catch {
      // Ignore if already closed
    }

    const idlePromise = new Promise<{ kind: 'idle_timeout' }>((resolve) => {
      resolveIdleTimeout = () => resolve({ kind: 'idle_timeout' });
    });
    resetIdleTimer();

    const abortPromise = input.signal
      ? new Promise<{ kind: 'abort' }>((resolve) => {
          if (input.signal!.aborted) {
            resolve({ kind: 'abort' });
            return;
          }
          input.signal!.addEventListener('abort', () => resolve({ kind: 'abort' }), { once: true });
        })
      : null;

    let finalStatus: WorkerTurnStatus = 'unknown';
    try {
      const raceResult = await Promise.race<
        | { kind: 'closed' }
        | { kind: 'idle_timeout' }
        | { kind: 'abort' }
      >([
        closedPromise.then(() => ({ kind: 'closed' as const })),
        idlePromise,
        ...(abortPromise ? [abortPromise] : []),
      ]);
      clearIdleTimer();

      if (raceResult.kind === 'idle_timeout' || raceResult.kind === 'abort') {
        executionError = executionError ?? {
          code: raceResult.kind === 'idle_timeout' ? 'claude_turn_idle_timeout' : 'claude_turn_aborted',
          message: raceResult.kind === 'idle_timeout'
            ? `Claude turn had no activity for ${idleTimeoutMs}ms`
            : 'Claude turn aborted by Host signal',
        };
        finalStatus = 'interrupted';
      } else if (resultReceived) {
        finalStatus = resultStatus;
      } else {
        finalStatus = 'failed';
        executionError = executionError ?? {
          code: 'claude_process_failed',
          message: stderrText.trim() || `Claude exited with code ${exitCode ?? 'null'} without result event`,
        };
      }
    } finally {
      clearIdleTimer();
      resolveIdleTimeout = null;
    }

    const settled = await stopChild();
    if (!settled) {
      return {
        sessionId,
        status: 'unknown',
        turnSettled: false,
        usage,
        executionError: {
          code: 'claude_turn_settlement_unconfirmed',
          message: 'Owned Claude process did not confirm close after interrupt',
        },
        finalMessageText,
      };
    }

    return {
      sessionId,
      status: finalStatus,
      turnSettled: true,
      usage,
      executionError,
      finalMessageText,
    };
  }
}
