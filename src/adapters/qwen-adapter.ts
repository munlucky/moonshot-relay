import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import {
  parseWorkerSignal,
  WORKER_SIGNAL_JSON_SCHEMA,
  type WorkerAdapter,
  type WorkerTurnOutcome,
  type WorkerTurnRequest,
  type WorkerUsage,
} from '../contracts/worker-contract.js';
import {
  asNonEmptyString,
  asRecord,
  DEFAULT_IDLE_TIMEOUT_MS,
  DEFAULT_SHUTDOWN_GRACE_MS,
  mergeWorkerUsage,
  normalizeErrorCode,
  runNdjsonCliTurn,
  toNonNegInt,
  type NdjsonCliTurnState,
  type RecordValue,
} from './adapter-runtime.js';
import type {
  ReadOnlyStructuredRunner,
  SpawnAppServerFn,
  StructuredReadOnlyTurnOutcome,
  StructuredReadOnlyTurnRequest,
} from './codex-adapter.js';

export interface QwenWorkerAdapterOptions {
  executable?: string;
  agentPrefix?: string;
  agentLabel?: string;
  args?: string[];
  env?: NodeJS.ProcessEnv;
  model?: string;
  effort?: string;
  idleTimeoutMs?: number;
  shutdownGraceMs?: number;
  spawnProcess?: SpawnAppServerFn;
}

const STDIN_PROMPT_DIRECTIVE =
  'Follow the instructions and context provided on stdin and respond with ONLY a single valid JSON object matching the required output schema.';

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

const extractNpmCmdNodeScript = async (cmdPath: string): Promise<string | null> => {
  try {
    const content = await readFile(cmdPath, 'utf8');
    const match = content.match(/"%dp0%\\([^"]+\.(?:cjs|mjs|js))"/i)
      ?? content.match(/"%~dp0\\([^"]+\.(?:cjs|mjs|js))"/i);
    if (!match || !match[1]) return null;
    const scriptPath = path.resolve(path.dirname(cmdPath), match[1]);
    return (await isFile(scriptPath)) ? scriptPath : null;
  } catch {
    return null;
  }
};

export const resolveQwenInvocation = async (input: {
  executable: string;
  args: readonly string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  nodeExecPath?: string;
}): Promise<{ executable: string; args: string[] }> => {
  const platform = input.platform ?? process.platform;
  const nodeExecPath = input.nodeExecPath ?? process.execPath;
  const ext = path.extname(input.executable).toLowerCase();

  if (ext === '.js' || ext === '.mjs' || ext === '.cjs') {
    return {
      executable: nodeExecPath,
      args: [input.executable, ...input.args],
    };
  }

  if (platform !== 'win32') {
    return {
      executable: input.executable,
      args: [...input.args],
    };
  }

  let resolvedPath: string | null = null;
  const hasPathSep = input.executable.includes('\\') || input.executable.includes('/');
  if (hasPathSep) {
    const candidate = path.resolve(input.cwd, input.executable);
    if (await isFile(candidate)) {
      resolvedPath = candidate;
    }
  } else {
    const extensions = ext
      ? ['']
      : (envLookup(input.env, 'PATHEXT') ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean);
    const pathDirs = [input.cwd, ...(envLookup(input.env, 'PATH') ?? '').split(';')].filter(Boolean);
    for (const directory of pathDirs) {
      for (const extension of extensions) {
        const candidate = path.resolve(input.cwd, directory.replace(/^"|"$/g, ''), `${input.executable}${extension}`);
        if (await isFile(candidate)) {
          resolvedPath = candidate;
          break;
        }
      }
      if (resolvedPath) break;
    }
  }

  if (!resolvedPath) {
    return {
      executable: input.executable,
      args: [...input.args],
    };
  }

  const resolvedExt = path.extname(resolvedPath).toLowerCase();
  if (resolvedExt === '.cmd' || resolvedExt === '.bat') {
    const nodeScript = await extractNpmCmdNodeScript(resolvedPath);
    if (nodeScript) {
      return {
        executable: nodeExecPath,
        args: [nodeScript, ...input.args],
      };
    }
    const comspec = envLookup(input.env, 'ComSpec') ?? 'cmd.exe';
    return {
      executable: comspec,
      args: ['/d', '/s', '/c', resolvedPath, ...input.args],
    };
  }

  return {
    executable: resolvedPath,
    args: [...input.args],
  };
};

const parseQwenUsage = (rawUsage: RecordValue | null): WorkerUsage | null => {
  if (!rawUsage) return null;
  const inputTokens = toNonNegInt(rawUsage.input_tokens);
  const cachedInputTokens = toNonNegInt(rawUsage.cache_read_input_tokens);
  const outputTokens = toNonNegInt(rawUsage.output_tokens);
  const totalTokens = toNonNegInt(rawUsage.total_tokens);
  const contextTokens = inputTokens !== null
    ? inputTokens + (cachedInputTokens ?? 0)
    : totalTokens;
  return { inputTokens, cachedInputTokens, outputTokens, contextTokens };
};

const buildQwenStdinPrompt = (input: {
  prompt: string;
  outputSchema: Record<string, unknown>;
  developerInstructions?: string;
}): string => {
  const sections: string[] = [];
  if (input.developerInstructions && input.developerInstructions.trim()) {
    sections.push(`[System Instructions]\n${input.developerInstructions.trim()}`);
  }
  sections.push(input.prompt);
  sections.push(
    [
      '[Required Output JSON Schema]',
      'Your final response MUST be ONLY a single valid JSON object conforming strictly to the JSON Schema below (no extra commentary outside JSON):',
      JSON.stringify(input.outputSchema, null, 2),
    ].join('\n'),
  );
  return sections.join('\n\n');
};

const createQwenEventHandler = (agentPrefix: string, agentLabel: string) => (
  event: RecordValue,
  state: NdjsonCliTurnState,
): void => {
  const sid = asNonEmptyString(event.session_id);
  if (sid) state.sessionId = sid;

  const eventType = asNonEmptyString(event.type);
  if (eventType === 'assistant') {
    if (event.parent_tool_use_id === null || event.parent_tool_use_id === undefined) {
      const msg = asRecord(event.message);
      state.usage = mergeWorkerUsage(state.usage, parseQwenUsage(asRecord(msg?.usage)));
    }
    return;
  }

  if (eventType === 'result') {
    state.resultReceived = true;
    const resUsage = parseQwenUsage(asRecord(event.usage));
    if (resUsage) {
      state.usage = mergeWorkerUsage(state.usage, {
        ...resUsage,
        contextTokens: state.usage?.contextTokens ?? resUsage.contextTokens,
      });
    }

    const structured = asRecord(event.structured_result) ?? asRecord(event.structured_output);
    if (structured) {
      state.finalMessageText = JSON.stringify(structured);
    } else if (typeof event.result === 'string' && event.result.trim().length > 0) {
      state.finalMessageText = event.result.trim();
    }

    const isError = event.is_error === true;
    const subtype = asNonEmptyString(event.subtype);
    if (isError || (subtype !== null && subtype !== 'success')) {
      state.resultStatus = 'failed';
      const errObj = asRecord(event.error);
      const errObjMessage = asNonEmptyString(errObj?.message);
      const errorsArr = Array.isArray(event.errors) ? event.errors : [];
      const firstErr = errorsArr.find((e): e is string => typeof e === 'string' && e.trim().length > 0);
      state.executionError = state.executionError ?? {
        code: normalizeErrorCode(subtype, `${agentPrefix}_turn_failed`),
        message: errObjMessage ?? firstErr ?? asNonEmptyString(event.result) ?? `${agentLabel} turn completed with error`,
      };
    } else {
      state.resultStatus = 'completed';
    }
  }
};

export class QwenWorkerAdapter implements WorkerAdapter, ReadOnlyStructuredRunner {
  private readonly options: QwenWorkerAdapterOptions;

  constructor(options: QwenWorkerAdapterOptions = {}) {
    this.options = options;
  }

  async runTurn(request: WorkerTurnRequest): Promise<WorkerTurnOutcome> {
    const raw = await this.executeQwenTurn({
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
    const raw = await this.executeQwenTurn({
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
      usage: raw.usage,
    };
  }

  private async executeQwenTurn(input: {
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
  }) {
    const agentPrefix = this.options.agentPrefix ?? 'qwen';
    const agentLabel = this.options.agentLabel ?? 'Qwen';
    const model = asNonEmptyString(input.model) ?? asNonEmptyString(this.options.model);
    const stdinText = buildQwenStdinPrompt({
      prompt: input.prompt,
      outputSchema: input.outputSchema,
      ...(input.developerInstructions !== undefined
        ? { developerInstructions: input.developerInstructions }
        : {}),
    });

    const cliArgs: string[] = [
      ...(this.options.args ?? []),
      '-o', 'stream-json',
    ];

    if (input.readOnly) {
      cliArgs.push('--approval-mode', 'plan', '--safe-mode');
    } else {
      cliArgs.push('--approval-mode', 'yolo');
      const resumeId = asNonEmptyString(input.resumeSessionId);
      if (resumeId) cliArgs.push('-r', resumeId);
    }

    if (model) cliArgs.push('-m', model);
    cliArgs.push('-p', STDIN_PROMPT_DIRECTIVE);

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      QWEN_CODE_SUPPRESS_YOLO_WARNING: '1',
      ...(this.options.env ?? {}),
    };

    const configuredExecutable = this.options.executable ?? 'qwen';
    const invocation = this.options.spawnProcess
      ? { executable: configuredExecutable, args: cliArgs }
      : await resolveQwenInvocation({
          executable: configuredExecutable,
          args: cliArgs,
          cwd: input.cwd,
          env,
        });

    return runNdjsonCliTurn({
      agentPrefix,
      agentLabel,
      executable: invocation.executable,
      args: invocation.args,
      cwd: input.cwd,
      env,
      stdinText,
      initialSessionId: input.resumeSessionId,
      idleTimeoutMs: input.timeoutMs ?? this.options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS,
      shutdownGraceMs: this.options.shutdownGraceMs ?? DEFAULT_SHUTDOWN_GRACE_MS,
      ...(input.signal ? { signal: input.signal } : {}),
      ...(this.options.spawnProcess ? { spawnProcess: this.options.spawnProcess } : {}),
      onEvent: createQwenEventHandler(agentPrefix, agentLabel),
    });
  }
}
