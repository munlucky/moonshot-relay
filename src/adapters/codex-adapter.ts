import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { readFile, readdir, realpath, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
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

type RecordValue = Record<string, unknown>;
type ServerMessage = RecordValue & { id?: unknown; method?: unknown; params?: unknown };

export type SpawnAppServerFn = (
  executable: string,
  args: readonly string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; windowsHide: boolean },
) => ChildProcessWithoutNullStreams;

export interface CodexWorkerAdapterOptions {
  executable?: string;
  args?: string[];
  env?: NodeJS.ProcessEnv;
  model?: string;
  effort?: string;
  requestTimeoutMs?: number;
  idleTimeoutMs?: number;
  /** @deprecated Alias for `idleTimeoutMs`. */
  turnTimeoutMs?: number;
  interruptGraceMs?: number;
  shutdownGraceMs?: number;
  clientName?: string;
  spawnProcess?: SpawnAppServerFn;
}

export interface StructuredReadOnlyTurnRequest {
  runId: string;
  cwd: string;
  prompt: string;
  outputSchema: Record<string, unknown>;
  developerInstructions?: string;
  model?: string;
  effort?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface StructuredReadOnlyTurnOutcome {
  ok: boolean;
  turnSettled: boolean;
  status: WorkerTurnStatus;
  rawText: string | null;
  error: WorkerExecutionError | null;
}

export interface ReadOnlyStructuredRunner {
  runStructuredReadOnlyTurn(request: StructuredReadOnlyTurnRequest): Promise<StructuredReadOnlyTurnOutcome>;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
const DEFAULT_IDLE_TIMEOUT_MS = 600_000;
const DEFAULT_INTERRUPT_GRACE_MS = 3_000;
const DEFAULT_SHUTDOWN_GRACE_MS = 3_000;
const MAX_LINE_BYTES = 4 * 1024 * 1024;

const asRecord = (value: unknown): RecordValue | null => (
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as RecordValue
    : null
);

const asNonEmptyString = (value: unknown): string | null => (
  typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
);

const isFile = async (filePath: string): Promise<boolean> => {
  try {
    return (await stat(filePath)).isFile();
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
    if (code === 'ENOENT' || code === 'ENOTDIR') return false;
    throw error;
  }
};

const envLookup = (env: NodeJS.ProcessEnv, key: string): string | undefined => {
  const found = Object.keys(env).find((candidate) => candidate.toLowerCase() === key.toLowerCase());
  return found ? env[found] : undefined;
};

const resolveWindowsCodexExecutable = async (
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<string | null> => {
  const extensions = (envLookup(env, 'PATHEXT') ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean);
  const pathDirs = [cwd, ...(envLookup(env, 'PATH') ?? '').split(';')].filter(Boolean);

  let command: string | null = null;
  for (const directory of pathDirs) {
    for (const extension of extensions) {
      const candidate = path.resolve(cwd, directory.replace(/^"|"$/g, ''), `codex${extension}`);
      if (await isFile(candidate)) {
        command = candidate;
        break;
      }
    }
    if (command) break;
  }
  if (!command) return null;
  if (path.extname(command).toLowerCase() === '.exe') return command;
  if (path.extname(command).toLowerCase() !== '.cmd') return null;

  try {
    const req = createRequire(command);
    const pkgFile = req.resolve('@openai/codex/package.json');
    const pkgRoot = await realpath(path.dirname(pkgFile));
    const metadata = JSON.parse(await readFile(pkgFile, 'utf8')) as RecordValue;
    const pkgReq = createRequire(pkgFile);
    const optDeps = asRecord(metadata.optionalDependencies) ?? {};
    let vendorRoot = path.join(pkgRoot, 'vendor');
    for (const dep of Object.keys(optDeps)) {
      if (!dep.startsWith('@openai/codex-')) continue;
      try {
        const depPkgFile = pkgReq.resolve(`${dep}/package.json`);
        const depMeta = JSON.parse(await readFile(depPkgFile, 'utf8')) as RecordValue;
        if (
          Array.isArray(depMeta.os) && depMeta.os.includes('win32')
          && Array.isArray(depMeta.cpu) && depMeta.cpu.includes(process.arch)
        ) {
          vendorRoot = path.join(path.dirname(depPkgFile), 'vendor');
          break;
        }
      } catch {
        continue;
      }
    }
    for (const entry of await readdir(vendorRoot, { withFileTypes: true })) {
      const candidate = path.join(vendorRoot, entry.name, 'bin', 'codex.exe');
      if (entry.isDirectory() && await isFile(candidate)) {
        return candidate;
      }
    }
  } catch {
    return null;
  }
  return null;
};

const resolvePosixCodexExecutable = async (
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<string | null> => {
  const pathDirs = [cwd, ...(env.PATH ?? '').split(':')].filter(Boolean);
  for (const directory of pathDirs) {
    const candidate = path.resolve(cwd, directory, 'codex');
    if (await isFile(candidate)) return candidate;
  }
  return null;
};

const resolveCodexExecutable = async (
  configuredExecutable: string | undefined,
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<string | null> => {
  if (configuredExecutable) return configuredExecutable;
  return process.platform === 'win32'
    ? resolveWindowsCodexExecutable(cwd, env)
    : resolvePosixCodexExecutable(cwd, env);
};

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
    if (timer) clearTimeout(timer);
  }
};

interface InternalTurnResult {
  threadId: string | null;
  turnId: string | null;
  status: WorkerTurnStatus;
  turnSettled: boolean;
  usage: WorkerUsage | null;
  executionError: WorkerExecutionError | null;
  finalMessageText: string | null;
}

export class CodexWorkerAdapter implements WorkerAdapter, ReadOnlyStructuredRunner {
  private readonly options: CodexWorkerAdapterOptions;

  constructor(options: CodexWorkerAdapterOptions = {}) {
    this.options = options;
  }

  async runTurn(request: WorkerTurnRequest): Promise<WorkerTurnOutcome> {
    const raw = await this.executeCodexTurn({
      runId: request.runId,
      cwd: request.cwd,
      prompt: request.prompt,
      outputSchema: WORKER_SIGNAL_JSON_SCHEMA,
      readOnly: false,
      ephemeral: false,
      resumeThreadId: request.resumeThreadId ?? null,
      ...(request.developerInstructions !== undefined
        ? { developerInstructions: request.developerInstructions }
        : {}),
      ...(request.model !== undefined ? { model: request.model } : {}),
      ...(request.effort !== undefined ? { effort: request.effort } : {}),
      ...(request.timeoutMs !== undefined ? { timeoutMs: request.timeoutMs } : {}),
      ...(request.signal !== undefined ? { signal: request.signal } : {}),
    });

    if (!raw.turnSettled) {
      return {
        runId: request.runId,
        threadId: raw.threadId,
        turnId: raw.turnId,
        status: 'unknown',
        turnSettled: false,
        usage: raw.usage,
        executionError: raw.executionError,
        signalStatus: 'missing',
        signal: null,
        rawMessage: raw.finalMessageText,
      };
    }

    const parsed = parseWorkerSignal(raw.finalMessageText);
    return {
      runId: request.runId,
      threadId: raw.threadId,
      turnId: raw.turnId,
      status: raw.status,
      turnSettled: true,
      usage: raw.usage,
      executionError: raw.executionError,
      signalStatus: parsed.signalStatus,
      signal: parsed.signal,
      rawMessage: raw.finalMessageText,
    };
  }

  async archiveThread(threadId: string, cwd: string): Promise<void> {
    const normalizedThreadId = asNonEmptyString(threadId);
    if (!normalizedThreadId) return;

    const env: NodeJS.ProcessEnv = { ...process.env, ...(this.options.env ?? {}) };
    const workspace = await realpath(cwd).catch(() => path.resolve(cwd));
    const executable = await resolveCodexExecutable(this.options.executable, workspace, env);
    if (!executable) return;

    const args = this.options.args ?? ['app-server'];
    const requestTimeoutMs = this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    const shutdownGraceMs = this.options.shutdownGraceMs ?? DEFAULT_SHUTDOWN_GRACE_MS;
    const clientName = this.options.clientName ?? 'moonshot-relay';

    const spawner: SpawnAppServerFn = this.options.spawnProcess
      ?? ((cmd, cmdArgs, opts) => spawn(cmd, [...cmdArgs], {
        cwd: opts.cwd,
        env: opts.env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: opts.windowsHide,
      }));

    const child = spawner(executable, args, {
      cwd: workspace,
      env,
      windowsHide: true,
    });

    let childClosed = false;
    let resolveClosed!: () => void;
    const closedPromise = new Promise<void>((resolve) => {
      resolveClosed = resolve;
    });

    let nextId = 1;
    const pending = new Map<number, {
      resolve: (value: RecordValue) => void;
      reject: (error: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }>();

    const failPending = (error: Error): void => {
      for (const [id, waiter] of pending.entries()) {
        clearTimeout(waiter.timer);
        waiter.reject(error);
        pending.delete(id);
      }
    };

    const rpc = (method: string, params: RecordValue): Promise<RecordValue> => new Promise((resolve, reject) => {
      if (childClosed || child.stdin.destroyed) {
        reject(new Error(`codex_stdin_closed:${method}`));
        return;
      }
      const id = nextId;
      nextId += 1;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`codex_rpc_timeout:${method}`));
      }, requestTimeoutMs);
      pending.set(id, { resolve, reject, timer });
      try {
        child.stdin.write(JSON.stringify({ id, method, params }) + '\n');
      } catch (error) {
        clearTimeout(timer);
        pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });

    let stdoutBuffer = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdoutBuffer += chunk;
      while (true) {
        const newlineIndex = stdoutBuffer.indexOf('\n');
        if (newlineIndex < 0) break;
        const line = stdoutBuffer.slice(0, newlineIndex).trim();
        stdoutBuffer = stdoutBuffer.slice(newlineIndex + 1);
        if (!line || Buffer.byteLength(line, 'utf8') > MAX_LINE_BYTES) continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          continue;
        }
        const msg = asRecord(parsed);
        if (!msg || typeof msg.id !== 'number') continue;
        const waiter = pending.get(msg.id);
        if (!waiter) continue;
        pending.delete(msg.id);
        clearTimeout(waiter.timer);
        if (msg.error !== undefined) {
          const errObj = asRecord(msg.error);
          waiter.reject(new Error(asNonEmptyString(errObj?.message) ?? 'codex_rpc_error'));
        } else {
          waiter.resolve(asRecord(msg.result) ?? {});
        }
      }
    });

    child.stderr.on('data', () => {
      // Drain stderr to avoid backpressure
    });
    child.on('error', (error) => {
      childClosed = true;
      failPending(error);
      resolveClosed();
    });
    child.on('close', () => {
      childClosed = true;
      failPending(new Error('codex_app_server_closed'));
      resolveClosed();
    });

    try {
      await rpc('initialize', {
        clientInfo: { name: clientName, title: 'Moonshot Relay v2 Host', version: '2.0.0' },
      });
      child.stdin.write(JSON.stringify({ method: 'initialized', params: {} }) + '\n');
      await rpc('thread/archive', { threadId: normalizedThreadId });
    } catch {
      // Best-effort cleanup; archiving must never fail a run transition or completion.
    } finally {
      try {
        if (!child.stdin.destroyed) child.stdin.end();
      } catch {
        // Ignore
      }
      const graceful = await waitWithTimeout(closedPromise, shutdownGraceMs);
      if (graceful === null && !childClosed) {
        try {
          child.kill();
        } catch {
          // Ignore
        }
        await waitWithTimeout(closedPromise, Math.max(200, Math.ceil(shutdownGraceMs / 2)));
      }
    }
  }

  async runStructuredReadOnlyTurn(
    request: StructuredReadOnlyTurnRequest,
  ): Promise<StructuredReadOnlyTurnOutcome> {
    const raw = await this.executeCodexTurn({
      runId: request.runId,
      cwd: request.cwd,
      prompt: request.prompt,
      outputSchema: request.outputSchema,
      readOnly: true,
      ephemeral: true,
      resumeThreadId: null,
      ...(request.developerInstructions !== undefined
        ? { developerInstructions: request.developerInstructions }
        : {}),
      ...(request.model !== undefined ? { model: request.model } : {}),
      ...(request.effort !== undefined ? { effort: request.effort } : {}),
      ...(request.timeoutMs !== undefined ? { timeoutMs: request.timeoutMs } : {}),
      ...(request.signal !== undefined ? { signal: request.signal } : {}),
    });

    return {
      ok: raw.turnSettled && raw.status === 'completed' && raw.finalMessageText !== null,
      turnSettled: raw.turnSettled,
      status: raw.status,
      rawText: raw.finalMessageText,
      error: raw.executionError,
    };
  }

  private async executeCodexTurn(input: {
    runId: string;
    cwd: string;
    prompt: string;
    outputSchema: Record<string, unknown>;
    readOnly: boolean;
    ephemeral: boolean;
    resumeThreadId: string | null;
    developerInstructions?: string;
    model?: string;
    effort?: string;
    timeoutMs?: number;
    signal?: AbortSignal;
  }): Promise<InternalTurnResult> {
    if (input.signal?.aborted) {
      return {
        threadId: input.resumeThreadId,
        turnId: null,
        status: 'interrupted',
        turnSettled: true,
        usage: null,
        executionError: {
          code: 'codex_turn_aborted',
          message: 'Codex turn aborted before start',
        },
        finalMessageText: null,
      };
    }

    const env: NodeJS.ProcessEnv = { ...process.env, ...(this.options.env ?? {}) };
    const workspace = await realpath(input.cwd).catch(() => path.resolve(input.cwd));
    const executable = await resolveCodexExecutable(this.options.executable, workspace, env);

    if (!executable) {
      return {
        threadId: input.resumeThreadId,
        turnId: null,
        status: 'failed',
        turnSettled: true,
        usage: null,
        executionError: {
          code: 'codex_executable_not_found',
          message: 'Could not locate codex executable on PATH',
        },
        finalMessageText: null,
      };
    }

    const args = this.options.args ?? ['app-server'];
    const model = asNonEmptyString(input.model) ?? asNonEmptyString(this.options.model);
    const effort = asNonEmptyString(input.effort) ?? asNonEmptyString(this.options.effort);
    const requestTimeoutMs = this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    const idleTimeoutMs = input.timeoutMs ?? this.options.idleTimeoutMs ?? this.options.turnTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    const interruptGraceMs = this.options.interruptGraceMs ?? DEFAULT_INTERRUPT_GRACE_MS;
    const shutdownGraceMs = this.options.shutdownGraceMs ?? DEFAULT_SHUTDOWN_GRACE_MS;
    const clientName = this.options.clientName ?? 'moonshot-relay';

    const spawner: SpawnAppServerFn = this.options.spawnProcess
      ?? ((cmd, cmdArgs, opts) => spawn(cmd, [...cmdArgs], {
        cwd: opts.cwd,
        env: opts.env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: opts.windowsHide,
      }));

    const child = spawner(executable, args, {
      cwd: workspace,
      env,
      windowsHide: true,
    });

    let childClosed = false;
    let resolveClosed!: () => void;
    const closedPromise = new Promise<void>((resolve) => {
      resolveClosed = resolve;
    });

    let nextId = 1;
    const pending = new Map<number, {
      resolve: (value: RecordValue) => void;
      reject: (error: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }>();

    let threadId: string | null = input.resumeThreadId;
    let turnId: string | null = null;
    let turnStarted = false;
    let turnCompleted = false;
    let finalMessageText: string | null = null;
    let usage: WorkerUsage | null = null;
    let executionError: WorkerExecutionError | null = null;
    let buffered: ServerMessage[] = [];

    let resolveTurnDone!: (status: WorkerTurnStatus) => void;
    const turnDonePromise = new Promise<WorkerTurnStatus>((resolve) => {
      resolveTurnDone = resolve;
    });

    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    let resolveIdleTimeout: (() => void) | null = null;
    const clearIdleTimer = (): void => {
      if (idleTimer !== null) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
    };
    const resetIdleTimer = (): void => {
      if (!resolveIdleTimeout || turnCompleted || childClosed) return;
      clearIdleTimer();
      idleTimer = setTimeout(() => {
        idleTimer = null;
        resolveIdleTimeout?.();
      }, idleTimeoutMs);
    };

    const rejectAllPending = (err: Error): void => {
      for (const [, entry] of pending) {
        clearTimeout(entry.timer);
        entry.reject(err);
      }
      pending.clear();
    };

    const handleNotification = (message: ServerMessage): void => {
      const method = asNonEmptyString(message.method);
      if (!method) return;
      const params = asRecord(message.params);
      if (!params) return;

      if (!turnStarted) {
        if (buffered.length < 128) buffered.push(message);
        return;
      }

      const msgThreadId = asNonEmptyString(params.threadId);
      const observedTurnId = method === 'turn/completed'
        ? asNonEmptyString(asRecord(params.turn)?.id)
        : asNonEmptyString(params.turnId);

      if (msgThreadId !== threadId || (observedTurnId && turnId && observedTurnId !== turnId)) {
        return;
      }

      if (method === 'thread/tokenUsage/updated') {
        const tokenUsage = asRecord(params.tokenUsage);
        const total = asRecord(tokenUsage?.total);
        const last = asRecord(tokenUsage?.last);
        const toNum = (val: unknown): number | null => (
          typeof val === 'number' && Number.isSafeInteger(val) && val >= 0 ? val : null
        );
        const lastTotal = toNum(last?.totalTokens);
        usage = {
          inputTokens: toNum(total?.inputTokens),
          cachedInputTokens: toNum(total?.cachedInputTokens),
          outputTokens: toNum(total?.outputTokens),
          contextTokens: (lastTotal !== null && lastTotal > 0)
            ? lastTotal
            : (usage?.contextTokens ?? lastTotal),
        };
        return;
      }

      if (method === 'item/completed') {
        const item = asRecord(params.item);
        if (
          item?.type === 'agentMessage'
          && typeof item.text === 'string'
          && (item.phase === 'final_answer' || item.phase === null || item.phase === undefined)
        ) {
          finalMessageText = item.text;
        }
        return;
      }

      if (method === 'turn/completed' && !turnCompleted) {
        turnCompleted = true;
        const turnObj = asRecord(params.turn);
        const rawStatus = asNonEmptyString(turnObj?.status);
        const status: WorkerTurnStatus = rawStatus === 'completed' || rawStatus === 'failed' || rawStatus === 'interrupted'
          ? rawStatus
          : 'unknown';

        const turnErr = asRecord(turnObj?.error);
        if (turnErr || status === 'failed') {
          const errCode = asNonEmptyString(turnErr?.codexErrorInfo)
            ?? asNonEmptyString(turnErr?.code)
            ?? 'codex_turn_failed';
          const errMessage = asNonEmptyString(turnErr?.message)
            ?? 'Codex turn completed with failed status';
          executionError = executionError ?? { code: errCode, message: errMessage };
        }
        resolveTurnDone(status);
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
            const parsed = asRecord(JSON.parse(line)) as ServerMessage | null;
            if (parsed) {
              resetIdleTimer();
              if (typeof parsed.id === 'number' && pending.has(parsed.id)) {
                const entry = pending.get(parsed.id)!;
                pending.delete(parsed.id);
                clearTimeout(entry.timer);
                if (parsed.error != null) {
                  const errObj = asRecord(parsed.error);
                  entry.reject(new Error(asNonEmptyString(errObj?.message) ?? 'codex_rpc_error'));
                } else {
                  entry.resolve(asRecord(parsed.result) ?? {});
                }
              } else {
                handleNotification(parsed);
              }
            }
          } catch {
            // Ignore non-JSON diagnostic noise on stdout
          }
        }
        newlineIdx = stdoutBuffer.indexOf('\n');
      }
      if (Buffer.byteLength(stdoutBuffer, 'utf8') > MAX_LINE_BYTES) {
        stdoutBuffer = '';
      }
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', () => {
      // Drain stderr so child never blocks on pipe buffer
    });

    child.on('error', (err) => {
      executionError = executionError ?? {
        code: 'codex_app_server_spawn_error',
        message: err.message,
      };
      rejectAllPending(err);
    });

    child.on('close', () => {
      childClosed = true;
      rejectAllPending(new Error('codex_app_server_closed'));
      resolveClosed();
    });

    const rpc = (method: string, params: RecordValue): Promise<RecordValue> => {
      if (childClosed) return Promise.reject(new Error('codex_app_server_closed'));
      const id = nextId++;
      return new Promise<RecordValue>((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`codex_rpc_timeout:${method}`));
        }, requestTimeoutMs);
        pending.set(id, { resolve, reject, timer });
        try {
          child.stdin.write(JSON.stringify({ id, method, params }) + '\n', (writeErr) => {
            if (writeErr) {
              clearTimeout(timer);
              pending.delete(id);
              reject(writeErr);
            }
          });
        } catch (err) {
          clearTimeout(timer);
          pending.delete(id);
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      });
    };

    const stopOwnedAppServer = async (): Promise<boolean> => {
      if (childClosed) return true;
      try {
        child.stdin.end();
      } catch {
        // Ignore
      }
      const graceful = await waitWithTimeout(closedPromise, Math.min(400, shutdownGraceMs));
      if (graceful !== null || childClosed) return true;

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

    let interruptRequested = false;
    let interruptSent = false;
    const sendInterruptIfAddressable = async (): Promise<void> => {
      interruptRequested = true;
      if (interruptSent || !threadId || !turnId || turnCompleted || childClosed) return;
      interruptSent = true;
      await rpc('turn/interrupt', { threadId, turnId }).catch(() => undefined);
    };

    const onAbort = (): void => {
      void sendInterruptIfAddressable();
    };
    if (input.signal) {
      input.signal.addEventListener('abort', onAbort, { once: true });
    }

    let finalStatus: WorkerTurnStatus = 'unknown';

    try {
      await rpc('initialize', {
        clientInfo: { name: clientName, title: 'Moonshot Relay v2 Host', version: '2.0.0' },
      });
      child.stdin.write(JSON.stringify({ method: 'initialized', params: {} }) + '\n');

      if (interruptRequested || input.signal?.aborted) {
        finalStatus = 'interrupted';
        executionError = executionError ?? {
          code: 'codex_turn_aborted',
          message: 'Codex turn aborted before thread start',
        };
      } else {
        const sandboxMode = input.readOnly ? 'read-only' : 'workspace-write';
        const resumeId = asNonEmptyString(input.resumeThreadId);
        const threadBaseParams: RecordValue = {
          cwd: workspace,
          sandbox: sandboxMode,
          approvalPolicy: 'never',
          ...(model ? { model } : {}),
          ...(input.developerInstructions !== undefined
            ? { developerInstructions: input.developerInstructions }
            : {}),
          ...(effort ? { config: { model_reasoning_effort: effort } } : {}),
        };
        const threadResponse = resumeId
          ? await rpc('thread/resume', { threadId: resumeId, ...threadBaseParams })
          : await rpc('thread/start', { ephemeral: input.ephemeral, ...threadBaseParams });

        const resolvedThreadId = asNonEmptyString(asRecord(threadResponse.thread)?.id);
        if (!resolvedThreadId) {
          throw new Error('codex_thread_id_missing');
        }
        threadId = resolvedThreadId;

        if (interruptRequested || input.signal?.aborted) {
          finalStatus = 'interrupted';
          executionError = executionError ?? {
            code: 'codex_turn_aborted',
            message: 'Codex turn aborted before turn start',
          };
        } else {
          const turnResponse = await rpc('turn/start', {
            threadId,
            input: [{ type: 'text', text: input.prompt }],
            ...(model ? { model } : {}),
            ...(effort ? { effort } : {}),
            cwd: workspace,
            outputSchema: input.outputSchema,
            sandboxPolicy: input.readOnly
              ? { type: 'readOnly' }
              : {
                  type: 'workspaceWrite',
                  writableRoots: [workspace],
                  networkAccess: false,
                  excludeSlashTmp: true,
                  excludeTmpdirEnvVar: true,
                },
          });

          const resolvedTurnId = asNonEmptyString(asRecord(turnResponse.turn)?.id);
          if (!resolvedTurnId) {
            throw new Error('codex_turn_id_missing');
          }
          turnId = resolvedTurnId;
          turnStarted = true;
          const queued = buffered;
          buffered = [];
          for (const msg of queued) handleNotification(msg);

          if ((interruptRequested || input.signal?.aborted) && !turnCompleted) {
            await sendInterruptIfAddressable();
          }

          const idlePromise = new Promise<{ kind: 'idle_timeout' }>((resolve) => {
            resolveIdleTimeout = () => resolve({ kind: 'idle_timeout' });
          });
          resetIdleTimer();

          const raceResult = await Promise.race<
            | { kind: 'turn'; status: WorkerTurnStatus }
            | { kind: 'closed' }
            | { kind: 'idle_timeout' }
            | { kind: 'abort' }
          >([
            turnDonePromise.then((status) => ({ kind: 'turn' as const, status })),
            closedPromise.then(() => ({ kind: 'closed' as const })),
            idlePromise,
            ...(input.signal
              ? [new Promise<{ kind: 'abort' }>((resolve) => {
                  if (input.signal!.aborted) {
                    resolve({ kind: 'abort' });
                    return;
                  }
                  input.signal!.addEventListener('abort', () => resolve({ kind: 'abort' }), { once: true });
                })]
              : []),
          ]);
          clearIdleTimer();

          if (raceResult.kind === 'turn') {
            finalStatus = raceResult.status;
          } else if (raceResult.kind === 'idle_timeout' || raceResult.kind === 'abort') {
            executionError = executionError ?? {
              code: raceResult.kind === 'idle_timeout' ? 'codex_turn_idle_timeout' : 'codex_turn_aborted',
              message: raceResult.kind === 'idle_timeout'
                ? `Codex turn had no activity for ${idleTimeoutMs}ms`
                : 'Codex turn aborted by Host signal',
            };
            await sendInterruptIfAddressable();
            const settledAfterInterrupt = await waitWithTimeout(turnDonePromise, interruptGraceMs);
            finalStatus = settledAfterInterrupt ?? 'interrupted';
          } else {
            finalStatus = 'failed';
            executionError = executionError ?? {
              code: 'codex_app_server_exited_early',
              message: 'Codex app-server closed before emitting turn/completed',
            };
          }
        }
      }
    } catch (error) {
      finalStatus = 'failed';
      executionError = executionError ?? {
        code: 'codex_adapter_error',
        message: error instanceof Error ? error.message : String(error),
      };
    } finally {
      clearIdleTimer();
      resolveIdleTimeout = null;
      if (input.signal) {
        input.signal.removeEventListener('abort', onAbort);
      }
    }

    const appServerClosed = await stopOwnedAppServer();
    if (!appServerClosed) {
      return {
        threadId,
        turnId,
        status: 'unknown',
        turnSettled: false,
        usage,
        executionError: {
          code: 'codex_turn_settlement_unconfirmed',
          message: 'Owned Codex app-server did not confirm close after turn/interrupt',
        },
        finalMessageText,
      };
    }

    return {
      threadId,
      turnId,
      status: finalStatus,
      turnSettled: true,
      usage,
      executionError,
      finalMessageText,
    };
  }
}
