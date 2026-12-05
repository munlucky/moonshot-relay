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

export interface AgyWorkerAdapterOptions {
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

export class AgyWorkerAdapter implements WorkerAdapter, ReadOnlyStructuredRunner {
  private readonly options: AgyWorkerAdapterOptions;

  constructor(options: AgyWorkerAdapterOptions = {}) {
    this.options = options;
  }

  async runTurn(request: WorkerTurnRequest): Promise<WorkerTurnOutcome> {
    const raw = await this.executeAgyTurn({
      cwd: request.cwd,
      prompt: request.prompt,
      outputSchema: WORKER_SIGNAL_JSON_SCHEMA,
      readOnly: false,
      resumeConversationId: request.resumeThreadId ?? null,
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
      threadId: raw.conversationId,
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
    const raw = await this.executeAgyTurn({
      cwd: request.cwd,
      prompt: request.prompt,
      outputSchema: request.outputSchema,
      readOnly: true,
      resumeConversationId: null,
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

  private async executeAgyTurn(input: {
    cwd: string;
    prompt: string;
    outputSchema: Record<string, unknown>;
    readOnly: boolean;
    resumeConversationId: string | null;
    developerInstructions?: string;
    model?: string;
    effort?: string;
    timeoutMs?: number;
    signal?: AbortSignal;
  }): Promise<{
    conversationId: string | null;
    status: WorkerTurnStatus;
    turnSettled: boolean;
    usage: WorkerUsage | null;
    executionError: WorkerExecutionError | null;
    finalMessageText: string | null;
  }> {
    if (input.signal?.aborted) {
      return {
        conversationId: input.resumeConversationId,
        status: 'interrupted',
        turnSettled: true,
        usage: null,
        executionError: {
          code: 'agy_turn_aborted',
          message: 'Agy turn aborted before start',
        },
        finalMessageText: null,
      };
    }

    const env: NodeJS.ProcessEnv = { ...process.env, ...(this.options.env ?? {}) };
    const executable = this.options.executable ?? 'agy';
    const model = asNonEmptyString(input.model) ?? asNonEmptyString(this.options.model);
    const effort = asNonEmptyString(input.effort) ?? asNonEmptyString(this.options.effort);
    const idleTimeoutMs = input.timeoutMs ?? this.options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    const shutdownGraceMs = this.options.shutdownGraceMs ?? DEFAULT_SHUTDOWN_GRACE_MS;

    const fullPrompt = input.developerInstructions && input.developerInstructions.trim()
      ? `[System Instructions]\n${input.developerInstructions.trim()}\n\n${input.prompt}`
      : input.prompt;

    const args: string[] = [
      ...(this.options.args ?? []),
      '--output-format', 'stream-json',
      '--disable-slash-commands',
      '--json-schema', JSON.stringify(input.outputSchema),
    ];

    if (input.readOnly) {
      args.push('--mode', 'plan');
    } else {
      args.push('--mode', 'auto', '--dangerously-skip-permissions');
      const resumeId = asNonEmptyString(input.resumeConversationId);
      if (resumeId) {
        args.push('--conversation', resumeId);
      }
    }

    if (model) args.push('--model', model);
    if (effort) args.push('--effort', effort);
    args.push('--print', fullPrompt);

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
        conversationId: input.resumeConversationId,
        status: 'failed',
        turnSettled: true,
        usage: null,
        executionError: {
          code: 'agy_spawn_error',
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

    let conversationId: string | null = input.resumeConversationId;
    let finalMessageText: string | null = null;
    let usage: WorkerUsage | null = null;
    let lastStepContextTokens: number | null = null;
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
      const cachedInputTokens = toNum(rawUsage.cache_read_tokens);
      const outputTokens = toNum(rawUsage.output_tokens);
      const totalTokens = toNum(rawUsage.total_tokens);
      const contextTokens = inputTokens !== null
        ? inputTokens + (cachedInputTokens ?? 0)
        : totalTokens;
      return { inputTokens, cachedInputTokens, outputTokens, contextTokens };
    };

    const handleEvent = (event: RecordValue): void => {
      const topCid = asNonEmptyString(event.conversation_id);
      if (topCid) conversationId = topCid;

      const eventKind = asNonEmptyString(event.event);
      if (eventKind === 'step_update') {
        const step = asRecord(event.step_update);
        const stepCid = asNonEmptyString(step?.conversation_id);
        if (stepCid) conversationId = stepCid;
        const stepUsage = parseUsage(asRecord(step?.usage));
        if (stepUsage?.contextTokens !== null && stepUsage?.contextTokens !== undefined && stepUsage.contextTokens > 0) {
          lastStepContextTokens = stepUsage.contextTokens;
        }
        return;
      }

      if (eventKind === 'result') {
        resultReceived = true;
        const res = asRecord(event.result);
        const resCid = asNonEmptyString(res?.conversation_id);
        if (resCid) conversationId = resCid;

        const resUsage = parseUsage(asRecord(res?.usage));
        if (resUsage) {
          usage = {
            inputTokens: resUsage.inputTokens,
            cachedInputTokens: resUsage.cachedInputTokens,
            outputTokens: resUsage.outputTokens,
            contextTokens: lastStepContextTokens ?? resUsage.contextTokens,
          };
        }

        const structured = asRecord(res?.structured_output);
        if (structured) {
          finalMessageText = JSON.stringify(structured);
        } else if (typeof res?.response === 'string' && res.response.trim().length > 0) {
          finalMessageText = res.response.trim();
        }

        const rawStatus = asNonEmptyString(res?.status)?.toUpperCase();
        const resError = asNonEmptyString(res?.error);
        if (rawStatus === 'SUCCESS' && resError === null) {
          resultStatus = 'completed';
        } else {
          resultStatus = 'failed';
          const reason = asNonEmptyString(res?.finished_reason);
          const normalizedReason = reason && !['success', 'completed', 'ok'].includes(reason.toLowerCase())
            ? reason
            : 'agy_turn_failed';
          executionError = executionError ?? {
            code: normalizedReason,
            message: resError ?? asNonEmptyString(res?.response) ?? 'Agy turn failed',
          };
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
        code: 'agy_spawn_error',
        message: err.message,
      };
    });

    child.on('close', (code) => {
      childClosed = true;
      exitCode = code;
      resolveClosed();
    });

    try {
      child.stdin.end();
    } catch {
      // Ignore
    }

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
          code: raceResult.kind === 'idle_timeout' ? 'agy_turn_idle_timeout' : 'agy_turn_aborted',
          message: raceResult.kind === 'idle_timeout'
            ? `Agy turn had no activity for ${idleTimeoutMs}ms`
            : 'Agy turn aborted by Host signal',
        };
        finalStatus = 'interrupted';
      } else if (resultReceived) {
        finalStatus = resultStatus;
      } else {
        finalStatus = 'failed';
        executionError = executionError ?? {
          code: 'agy_process_failed',
          message: stderrText.trim() || `Agy exited with code ${exitCode ?? 'null'} without result event`,
        };
      }
    } finally {
      clearIdleTimer();
      resolveIdleTimeout = null;
    }

    const settled = await stopChild();
    if (!settled) {
      return {
        conversationId,
        status: 'unknown',
        turnSettled: false,
        usage,
        executionError: {
          code: 'agy_turn_settlement_unconfirmed',
          message: 'Owned Agy process did not confirm close after interrupt',
        },
        finalMessageText,
      };
    }

    return {
      conversationId,
      status: finalStatus,
      turnSettled: true,
      usage,
      executionError,
      finalMessageText,
    };
  }
}
