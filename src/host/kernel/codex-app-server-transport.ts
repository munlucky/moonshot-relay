// Optional Host-owned Codex App Server connection. This is a bounded,
// read-only lifecycle probe, not a worker-completion or OS process authority.
// A trusted Host explicitly creates and closes the connection; no provider
// default, Kernel completion rule, or persisted worker layer is changed.

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { readFile, readdir, realpath, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { bindNativeCommandEvent, type NativeExecutionOwner, type NativeExecutionObserver } from './adapter-dispatch.js';
import { reserveHostWorkspaceWriter } from './workspace-writer-reservation.js';

type RecordValue = Record<string, unknown>;
type ServerMessage = RecordValue & { id?: unknown; method?: unknown; params?: unknown };
type Pending = {
  resolve: (value: RecordValue) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

export interface CodexAppServerTurn {
  cwd: string;
  prompt: string;
  developerInstructions?: string;
  model: string;
  effort: string;
  timeoutMs?: number;
  executionOwner?: NativeExecutionOwner | null;
  onNativeExecution?: NativeExecutionObserver | null;
  // Host may attach its pending cancel only after this exact Turn becomes
  // active; the transport queues cancellation until the Turn ID is known.
  onReady?: () => void;
  // Host-selected schema. The matching final agent message remains a model
  // claim; neither JSON shape nor Turn completion grants Report authority.
  outputSchema?: RecordValue;
  onUsage?: (usage: CodexAppServerUsage) => void;
  // Host-only generation policy. Read-only sandboxing alone permits tools.
  toolPolicy?: 'none';
  // Explicit Host-only opt-in. The reservation root must be inaccessible to
  // the Worker sandbox; this does not change the default read-only transport.
  writableWorker?: { reservationRoot: string } | null;
  // When false, asks Codex App Server to persist the thread on disk so a later
  // Host process can resume the same conversation via `resumeThreadId`.
  ephemeral?: boolean;
  // Resume an existing persisted Codex thread (`thread/resume`) instead of
  // starting a new thread (`thread/start`).
  resumeThreadId?: string | null;
}

export interface CodexAppServerTurnResult {
  threadId: string;
  turnId: string;
  turnStatus: 'completed' | 'failed' | 'interrupted' | 'unknown';
  // A completed model turn is NOT proof that command descendants have exited.
  writerExitVerified: false;
  finalMessage?: string | null;
  // Configuration resolved by App Server, not provider-observed enforcement.
  resolvedModel?: string | null;
  resolvedEffort?: string | null;
  usage?: CodexAppServerUsage | null;
  contextTokens?: number | null;
}

export interface CodexAppServerUsage {
  inputTokens: number | null;
  cachedInputTokens: number | null;
  cacheWriteInputTokens: number | null;
  outputTokens: number | null;
  reasoningOutputTokens: number | null;
}

export interface CodexAppServerTurnObservation {
  connection: 'connected' | 'unavailable';
  turn: 'idle' | 'starting' | 'running' | 'interrupt-requested' | 'unknown';
  threadId: string | null;
  turnId: string | null;
  contextRunId?: string;
  contextWorkspace?: string;
  // This observes only the owned App Server connection, never OS descendants.
  writerExitVerified: false;
}

export interface CodexAppServerInterruptResult {
  status: 'requested' | 'queued' | 'not-running' | 'not-addressable' | 'unavailable' | 'unknown';
  writerExitVerified: false;
}

export interface CodexAppServerProcessInfo {
  pid: number | null;
  pgid: number | null;
  detached: boolean;
  startedAt: Date;
  executable: string;
  args: string[];
}

export interface CodexAppServerTransport {
  runTurn(input: CodexAppServerTurn, options?: { freshForRun?: string }): Promise<CodexAppServerTurnResult>;
  compactContext(): Promise<CodexContextCompaction>;
  observeTurn(): CodexAppServerTurnObservation;
  processInfo(): CodexAppServerProcessInfo;
  currentTurnSettlement(): Promise<CodexAppServerTurnResult['turnStatus']> | null;
  interruptActiveTurn(): Promise<CodexAppServerInterruptResult>;
  close(): Promise<{ appServerExited: boolean; writerExitVerified: false }>;
}

export type CodexContextCompaction =
  | { status: 'compacted'; threadId: string; turnId: string; contextTokens: number | null }
  | { status: 'deferred'; reason: string };

export interface CodexAppServerTransportOptions {
  executable?: string;
  args?: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  requestTimeoutMs?: number;
  clientName?: string;
  retainReadOnlyThreadForRun?: string;
  // Spawn the App Server in its own POSIX process group so the Host can retire
  // the entire Writer process group before entering verification/settlement.
  detachedProcessGroup?: boolean;
}

const MAX_LINE_BYTES = 4 * 1024 * 1024;
const MAX_BEFORE_ACK = 128;
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
const DEFAULT_TURN_TIMEOUT_MS = 60_000;

const object = (value: unknown): RecordValue | null => (
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as RecordValue
    : null
);
const name = (value: unknown): string | null => (
  typeof value === 'string' && value.trim().length ? value : null
);
const error = (code: string): Error & { code: string } => (
  Object.assign(new Error(code), { code })
);
const timeBudget = (value: number | undefined, fallback: number): number => {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value <= 0 || value > 10 * 60_000) {
    throw error('codex_app_server_timeout_invalid');
  }
  return value;
};

// Resolve the command Windows would select from this invocation's environment.
// A shell/npm launcher is not the server we must own and observe at shutdown.
const windowsCodexLaunch = async (cwd: string, env: NodeJS.ProcessEnv) => {
  const envValue = (key: string): string | undefined => env[Object.keys(env).sort()
    .find(candidate => candidate.toLowerCase() === key.toLowerCase()) || key];
  const isFile = async (file: string): Promise<boolean> => {
    try { return (await stat(file)).isFile(); } catch (cause) {
      if (['ENOENT', 'ENOTDIR'].includes(String((cause as NodeJS.ErrnoException).code))) return false;
      throw cause;
    }
  };
  const extensions = (envValue('PATHEXT') ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean);
  let command: string | null = null;
  for (const directory of [cwd, ...(envValue('PATH') ?? '').split(';')]) {
    for (const extension of extensions) {
      const candidate = path.resolve(cwd, directory.replace(/^"|"$/g, ''), `codex${extension}`);
      if (await isFile(candidate)) { command = candidate; break; }
    }
    if (command) break;
  }
  if (!command) throw error('codex_app_server_executable_not_found');
  if (path.extname(command).toLowerCase() === '.exe') return { executable: command, env };
  if (path.extname(command).toLowerCase() !== '.cmd') throw error('codex_app_server_launcher_unsupported');
  try {
    const require = createRequire(command);
    const packageFile = require.resolve('@openai/codex/package.json');
    const packageRoot = await realpath(path.dirname(packageFile));
    const metadata = JSON.parse(await readFile(packageFile, 'utf8')) as RecordValue;
    const bin = object(metadata.bin)?.codex;
    if (metadata.name !== '@openai/codex' || typeof bin !== 'string') throw error('invalid_package');
    // Verify the selected shim actually targets this package, rather than an
    // unrelated codex.cmd next to another installation's node_modules.
    const shim = await readFile(command, 'utf8');
    const references = [...shim.matchAll(/%~?dp0%?([^"\r\n]*codex\.js)/gi)];
    const entry = await realpath(path.resolve(packageRoot, bin));
    let matches = false;
    for (const reference of references) {
      const target = path.resolve(path.dirname(command), reference[1]!.replace(/^[\\/]+/, ''));
      if (await isFile(target) && (await realpath(target)).toLowerCase() === entry.toLowerCase()) matches = true;
    }
    if (!matches) throw error('invalid_shim');
    const packageRequire = createRequire(packageFile);
    const platformPackages: string[] = [];
    for (const dependency of Object.keys(object(metadata.optionalDependencies) || {})) {
      if (!dependency.startsWith('@openai/codex-')) continue;
      let dependencyFile: string;
      try { dependencyFile = packageRequire.resolve(`${dependency}/package.json`); }
      catch (cause) {
        if ((cause as NodeJS.ErrnoException).code === 'MODULE_NOT_FOUND') continue;
        throw cause;
      }
      const platform = JSON.parse(await readFile(dependencyFile, 'utf8')) as RecordValue;
      if (Array.isArray(platform.os) && platform.os.includes('win32')
        && Array.isArray(platform.cpu) && platform.cpu.includes(process.arch)) {
        platformPackages.push(path.dirname(dependencyFile));
      }
    }
    if (platformPackages.length > 1) throw error('ambiguous_platform_package');
    const vendor = path.join(platformPackages[0] || packageRoot, 'vendor');
    const binaries: string[] = [];
    for (const target of await readdir(vendor, { withFileTypes: true })) {
      const candidate = path.join(vendor, target.name, 'bin', 'codex.exe');
      if (target.isDirectory() && await isFile(candidate)) binaries.push(candidate);
    }
    if (binaries.length !== 1) throw error('native_binary_missing_or_ambiguous');
    // npm/pnpm cmd shims share this package layout. The packageManager field
    // describes the project's build tooling, not ownership of this install.
    let manager = 'NPM';
    for (let directory = path.dirname(command); ; directory = path.dirname(directory)) {
      const modules = path.join(directory, 'node_modules');
      if (await isFile(path.join(modules, '.modules.yaml'))) {
        try {
          if ((await realpath(path.join(modules, '@openai', 'codex'))).toLowerCase() === packageRoot.toLowerCase()) manager = 'PNPM';
        } catch { /* A different pnpm installation does not own this package. */ }
      }
      if (path.dirname(directory) === directory) break;
    }
    const launchEnv = { ...env };
    for (const key of Object.keys(launchEnv)) {
      if (/^CODEX_MANAGED_(?:PACKAGE_ROOT|BY_(?:NPM|PNPM|BUN|VITE_PLUS))$/i.test(key)) delete launchEnv[key];
    }
    launchEnv.CODEX_MANAGED_PACKAGE_ROOT = packageRoot;
    launchEnv[`CODEX_MANAGED_BY_${manager}`] = '1';
    return { executable: await realpath(binaries[0]!), env: launchEnv };
  } catch (cause) {
    throw Object.assign(error('codex_app_server_native_resolution_failed'), { cause });
  }
};

export async function createCodexAppServerTransport({
  executable = 'codex',
  args = ['app-server'],
  cwd,
  env = process.env,
  requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  clientName = 'moonshot-relay-host',
  retainReadOnlyThreadForRun,
  detachedProcessGroup = false,
}: CodexAppServerTransportOptions = {}): Promise<CodexAppServerTransport> {
  const retainReadOnlyThread = Boolean(name(retainReadOnlyThreadForRun));
  const useDetachedGroup = detachedProcessGroup === true && process.platform !== 'win32';
  const timeout = timeBudget(requestTimeoutMs, DEFAULT_REQUEST_TIMEOUT_MS);
  if (!name(executable) || !Array.isArray(args) || !args.every(name) || !name(clientName)) {
    throw error('codex_app_server_launch_invalid');
  }

  const launch = process.platform === 'win32' && executable === 'codex'
    ? await windowsCodexLaunch(path.resolve(cwd || process.cwd()), env)
    : { executable, env };
  const startedAt = new Date();
  const child: ChildProcessWithoutNullStreams = spawn(launch.executable, args, {
    cwd, env: launch.env, stdio: ['pipe', 'pipe', 'pipe'], shell: false,
    ...(useDetachedGroup ? { detached: true } : {}),
  });
  const childPid = typeof child.pid === 'number' && Number.isInteger(child.pid) && child.pid > 0 ? child.pid : null;
  const childPgid = useDetachedGroup && childPid !== null ? childPid : null;
  child.stderr.resume(); // Consume stderr without exposing credentials or logs.
  let exited = false;
  let drained = false;
  let retiringNoTools = false;
  let closed = false;
  let poisoned = false;
  let poisonReason: string | null = null;
  let nextId = 1;
  let buffer = '';
  let active = false;
  let contextWorkspace: string | null = null;
  let retainedThread: { response: RecordValue; id: string; model: string; effort: string; developerInstructions?: string } | null = null;
  let compactEligible = false;
  let activeTurn: { threadId: string; turnId: string } | null = null;
  let turnSettlement: ReturnType<CodexAppServerTransport['currentTurnSettlement']> = null;
  let interruptRequest: Promise<CodexAppServerInterruptResult> | null = null;
  let interruptRequested = false;
  let shutdown: Promise<boolean> | null = null;
  const attemptedWorkspaces = new Set<string>();
  const pending = new Map<number, Pending>();
  const listeners = new Set<(message: ServerMessage) => void>();
  let activeReject: ((e: Error) => void) | null = null;

  const fail = (reason: string): void => {
    if (poisoned) return;
    poisoned = true;
    poisonReason = reason;
    const failure = error(reason);
    for (const request of pending.values()) {
      clearTimeout(request.timer);
      request.reject(failure);
    }
    pending.clear();
    activeReject?.(failure);
  };

  child.once('error', () => {
    fail('codex_app_server_process_error');
  });
  child.once('exit', () => {
    exited = true;
    if (!retiringNoTools) fail('codex_app_server_connection_lost');
  });
  child.once('close', () => { drained = true; });
  // Own only this App Server process, never its unknown tool descendants.
  // Reuse one shutdown across initialization failures and repeated close().
  const stopOwnedAppServer = (): Promise<boolean> => {
    if (shutdown) return shutdown;
    shutdown = (async () => {
      const waitForExit = (timeoutMs: number): Promise<boolean> => new Promise((resolve) => {
        if (exited) { resolve(true); return; }
        let done = false;
        const finish = (): void => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          child.removeListener('exit', finish);
          resolve(exited);
        };
        child.once('exit', finish);
        const timer = setTimeout(finish, timeoutMs);
        if (exited) finish();
      });
      if (!exited && child.pid !== undefined) {
        if (childPgid !== null) {
          try { process.kill(-childPgid, 'SIGTERM'); } catch { /* Group may already have exited. */ }
        }
        child.kill('SIGTERM');
        if (!await waitForExit(2000)) {
          if (childPgid !== null) {
            try { process.kill(-childPgid, 'SIGKILL'); } catch { /* Group may already have exited. */ }
          }
          child.kill('SIGKILL');
          await waitForExit(2000);
        }
      } else if (childPgid !== null) {
        try { process.kill(-childPgid, 'SIGTERM'); } catch { /* Group already retired. */ }
      }
      // A spawn failure has no owned PID. A close event also waits for inherited
      // pipe handles, and must not be confused with the server's exit event.
      if (!drained) await new Promise<void>((resolve) => {
        const finish = () => { clearTimeout(timer); child.removeListener('close', finish); resolve(); };
        const timer = setTimeout(finish, 2000);
        child.once('close', finish);
        if (drained) finish();
      });
      return (exited || child.pid === undefined) && drained;
    })();
    return shutdown;
  };
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (data: string) => {
    if (poisoned || closed) return;
    buffer += data;
    if (Buffer.byteLength(buffer, 'utf8') > MAX_LINE_BYTES && !buffer.includes('\n')) {
      fail('codex_app_server_frame_too_large');
      return;
    }
    for (;;) {
      const end = buffer.indexOf('\n');
      if (end === -1 || poisoned) break;
      const line = buffer.slice(0, end).trim();
      buffer = buffer.slice(end + 1);
      if (!line) continue;
      if (Buffer.byteLength(line, 'utf8') > MAX_LINE_BYTES) {
        fail('codex_app_server_frame_too_large');
        break;
      }
      let message: ServerMessage;
      try {
        const parsed: unknown = JSON.parse(line);
        const value = object(parsed);
        if (!value) throw error('invalid_object');
        message = value;
      } catch {
        fail('codex_app_server_protocol_invalid');
        break;
      }
      // JSON-RPC requests have a method; responses do not. Distinguish them
      // before matching pending client request IDs: a server approval request
      // can independently reuse the same numeric ID as an in-flight RPC.
      if (typeof message.method === 'string' && message.id === undefined) {
        for (const listener of listeners) listener(message);
      } else if (typeof message.method === 'string') {
        // There is no user-authorized approval channel in this transport.
        // Deny the request and poison the Turn rather than allow false success.
        try {
          child.stdin.write(JSON.stringify({
            id: message.id,
            error: { code: -32601, message: 'Host-owned transport does not accept server requests' },
          }) + '\n');
        } catch {
          fail('codex_app_server_stdin_failed');
        }
        fail('codex_app_server_unhandled_server_request');
      } else if (Number.isSafeInteger(message.id) && pending.has(message.id as number)) {
        const found = pending.get(message.id as number)!;
        pending.delete(message.id as number);
        clearTimeout(found.timer);
        if (message.error != null) found.reject(Object.assign(error('codex_app_server_rpc_failed'), {
          rpcCode: object(message.error)?.code,
        }));
        else if (object(message.result)) found.resolve(object(message.result)!);
        else found.reject(error('codex_app_server_rpc_invalid'));
      }
    }
    if (Buffer.byteLength(buffer, 'utf8') > MAX_LINE_BYTES) fail('codex_app_server_frame_too_large');
  });

  const rpc = (method: string, params: RecordValue): Promise<RecordValue> => {
    if (closed || poisoned || exited) return Promise.reject(error('codex_app_server_unavailable'));
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        // Interrupt is advisory and bound to one known Turn. A missing ACK
        // cannot override a terminal event or poison a different Turn.
        if (method === 'turn/interrupt') {
          pending.delete(id);
          reject(error('codex_app_server_rpc_timeout'));
        } else {
          fail('codex_app_server_rpc_timeout');
        }
      }, timeout);
      pending.set(id, { resolve, reject, timer });
      try {
        child.stdin.write(JSON.stringify({ id, method, params }) + '\n', (writeError) => {
          if (writeError) fail('codex_app_server_stdin_failed');
        });
      } catch {
        fail('codex_app_server_stdin_failed');
      }
    });
  };

  try {
    await rpc('initialize', {
      clientInfo: { name: clientName, title: 'Moonshot Relay Host', version: '0.0.1' },
    });
    child.stdin.write(JSON.stringify({ method: 'initialized', params: {} }) + '\n');
  } catch (cause) {
    closed = true;
    // The caller receives no transport on initialize failure. Do not abandon
    // a live owned App Server after a timeout or rejected initialize RPC.
    if (!await stopOwnedAppServer()) {
      throw Object.assign(error('codex_app_server_shutdown_unconfirmed'), { cause });
    }
    throw cause;
  }

  const sendInterrupt = (): Promise<CodexAppServerInterruptResult> => {
    if (interruptRequest) return interruptRequest;
    if (!activeTurn) return Promise.resolve({ status: 'not-addressable', writerExitVerified: false });
    interruptRequest = rpc('turn/interrupt', { threadId: activeTurn.threadId, turnId: activeTurn.turnId })
      .then(() => ({ status: 'requested' as const, writerExitVerified: false as const }))
      .catch(() => ({ status: 'unknown' as const, writerExitVerified: false as const }));
    return interruptRequest;
  };

  return {
    async compactContext() {
      if (!retainedThread || !compactEligible || active || closed || poisoned || exited) {
        return { status: 'deferred', reason: 'codex_app_server_no_settled_context' };
      }
      const threadId = retainedThread.id;
      active = true;
      compactEligible = false;
      let turnId: string | null = null;
      let itemId: string | null = null;
      let contextTokens: number | null = null;
      let finish: (outcome: CodexContextCompaction) => void;
      const completed = new Promise<CodexContextCompaction>(resolve => { finish = resolve; });
      const observe = (message: ServerMessage) => {
        const params = object(message.params);
        if (params?.threadId !== threadId) return;
        const turn = object(params.turn);
        if (message.method === 'turn/started') turnId = name(turn?.id);
        if (!turnId || (name(turn?.id) || name(params.turnId)) !== turnId) return;
        if (message.method === 'item/completed') {
          const item = object(params.item);
          if (item?.type === 'contextCompaction') itemId = name(item.id);
        }
        if (message.method === 'thread/tokenUsage/updated') {
          const tokens = object(object(params.tokenUsage)?.last)?.totalTokens;
          if (typeof tokens === 'number' && Number.isSafeInteger(tokens) && tokens >= 0) contextTokens = tokens;
        }
        if (message.method === 'turn/completed') {
          finish(itemId && turn?.status === 'completed'
            ? { status: 'compacted', threadId, turnId, contextTokens }
            : { status: 'deferred', reason: 'codex_app_server_compaction_unconfirmed' });
        }
      };
      listeners.add(observe);
      activeReject = () => finish({ status: 'deferred', reason: 'codex_app_server_compaction_unconfirmed' });
      const timer = setTimeout(() => fail('codex_app_server_compaction_timeout'), DEFAULT_TURN_TIMEOUT_MS);
      try {
        await rpc('thread/compact/start', { threadId });
        const outcome = await completed;
        if (outcome.status !== 'compacted') fail(outcome.reason);
        return outcome;
      } catch (cause) {
        if (object(cause)?.rpcCode === -32601 && !turnId && !poisoned) {
          return { status: 'deferred', reason: 'codex_app_server_compaction_unsupported' };
        }
        // Without a terminal event, a later turn could race an accepted request.
        fail('codex_app_server_compaction_unconfirmed');
        return { status: 'deferred', reason: 'codex_app_server_compaction_unconfirmed' };
      } finally {
        clearTimeout(timer);
        listeners.delete(observe);
        activeReject = null;
        active = false;
      }
    },

    observeTurn() {
      const available = !closed && !poisoned && !exited;
      return {
        connection: available ? 'connected' as const : 'unavailable' as const,
        turn: !available ? 'unknown' as const
          : interruptRequested ? 'interrupt-requested' as const
          : activeTurn ? 'running' as const
          : active ? 'starting' as const : 'idle' as const,
        threadId: activeTurn?.threadId || retainedThread?.id || null,
        turnId: activeTurn?.turnId || null,
        ...(contextWorkspace && retainReadOnlyThreadForRun
          ? { contextRunId: retainReadOnlyThreadForRun, contextWorkspace } : {}),
        writerExitVerified: false as const,
      };
    },

    processInfo() {
      return {
        pid: childPid,
        pgid: childPgid,
        detached: useDetachedGroup,
        startedAt,
        executable: launch.executable,
        args: [...args],
      };
    },

    currentTurnSettlement() {
      return turnSettlement;
    },

    interruptActiveTurn() {
      if (closed || poisoned || exited) return Promise.resolve({ status: 'unavailable' as const, writerExitVerified: false as const });
      if (!active) return Promise.resolve({ status: 'not-running' as const, writerExitVerified: false as const });
      // Keep the request on this exact Host Turn until turn/start returns its
      // identity. The Host must never cancel an unspecified or later Turn.
      interruptRequested = true;
      if (!activeTurn) return Promise.resolve({ status: 'queued' as const, writerExitVerified: false as const });
      // An RPC ACK is not a Turn interrupt event or an OS Writer exit proof.
      return sendInterrupt();
    },

    async runTurn({ cwd: requestedCwd, prompt, developerInstructions, model, effort, timeoutMs: turnTimeout, executionOwner = null, onNativeExecution = null, onReady = undefined, outputSchema = undefined, onUsage = undefined, toolPolicy = undefined, writableWorker = null, ephemeral = true, resumeThreadId = null }, { freshForRun } = {}) {
      if (closed || poisoned || exited) throw error('codex_app_server_unavailable');
      if (active) throw error('codex_app_server_turn_already_running');
      if (!name(prompt) || !name(model) || !name(effort) || !name(requestedCwd)) {
        throw error('codex_app_server_turn_input_invalid');
      }
      if (Boolean(executionOwner) !== Boolean(onNativeExecution)
        || (writableWorker !== null && (!executionOwner || !onNativeExecution))) {
        throw error('codex_app_server_observation_owner_required');
      }
      if (toolPolicy !== undefined && (toolPolicy !== 'none' || writableWorker || executionOwner)) {
        throw error('codex_app_server_tool_policy_invalid');
      }
      if (retainReadOnlyThread && (writableWorker || executionOwner || toolPolicy)) {
        throw error('codex_app_server_retained_thread_requires_read_only');
      }
      if (freshForRun !== undefined && (!retainedThread || freshForRun !== retainReadOnlyThreadForRun)) {
        throw error('codex_app_server_fresh_thread_binding_mismatch');
      }
      const reusedThread = freshForRun === undefined ? retainedThread : null;
      const effectiveTimeout = timeBudget(turnTimeout, DEFAULT_TURN_TIMEOUT_MS);
      // Reserve before the first await so concurrent callers cannot both
      // pass the admission check while resolving the same Workspace.
      active = true;
      activeTurn = null;
      let resolveSettlement!: (status: CodexAppServerTurnResult['turnStatus']) => void;
      turnSettlement = new Promise(resolve => { resolveSettlement = resolve; });
      interruptRequest = null;
      interruptRequested = false;
      let workspace: string;
      try {
        onReady?.();
        workspace = await realpath(requestedCwd);
        if ((contextWorkspace && workspace !== contextWorkspace)
          || (reusedThread && (model !== reusedThread.model || effort !== reusedThread.effort
            || developerInstructions !== reusedThread.developerInstructions))) {
          throw error('codex_app_server_retained_thread_scope_changed');
        }
        if (!retainReadOnlyThread && attemptedWorkspaces.has(workspace)) {
          throw error('codex_app_server_workspace_reuse_unverified');
        }
        if (writableWorker) {
          // This is admission before any thread/start or turn/start RPC.
          // Unknown/failed admission never invokes a writable model Turn.
          await reserveHostWorkspaceWriter({
            workspaceRoot: workspace,
            reservationRoot: writableWorker.reservationRoot,
            runId: executionOwner!.runId,
            attemptId: executionOwner!.attemptId,
            workspaceId: executionOwner!.workspaceId,
          });
        }
      } catch (cause) {
        active = false;
        turnSettlement = null;
        resolveSettlement('unknown');
        throw cause;
      }
      let startedTurn: { threadId: string; turnId: string } | null = null;
      let buffered: ServerMessage[] = [];
      let finalMessage: { id: string; text: string } | null = null;
      let usage: CodexAppServerUsage | null = null;
      let usagePublished = false;
      const publishUsage = () => {
        if (!usage || usagePublished) return;
        usagePublished = true;
        try { onUsage?.({ ...usage }); }
        catch { fail('codex_app_server_observer_failed'); }
      };
      let contextTokens: number | null = null;
      const finalText = (): string | null => finalMessage?.text ?? null;
      let turnCompleted = false;
      let completionResolve: ((status: CodexAppServerTurnResult['turnStatus']) => void) | null = null;
      let completionReject: ((e: Error) => void) | null = null;
      const completed = new Promise<CodexAppServerTurnResult['turnStatus']>((resolve, reject) => {
        completionResolve = resolve;
        completionReject = reject;
      });
      // This promise may be rejected by the process while thread/start awaits.
      // Attach a rejection observer before making any RPC requests.
      void completed.catch(() => undefined);
      const observe = (message: ServerMessage): void => {
        if (turnCompleted && toolPolicy !== 'none') return;
        if (!startedTurn) {
          if (buffered.length === MAX_BEFORE_ACK) {
            fail('codex_app_server_early_events_overflow');
            return;
          }
          if ((toolPolicy === 'none' && String(message.method).startsWith('item/')) || message.method === 'item/started' || message.method === 'item/completed' || message.method === 'turn/completed' || message.method === 'thread/tokenUsage/updated') buffered.push(message);
          return;
        }
        const params = object(message.params);
        const observedTurnId = message.method === 'turn/completed'
          ? name(object(params?.turn)?.id)
          : name(params?.turnId);
        if (params?.threadId !== startedTurn.threadId || observedTurnId !== startedTurn.turnId) return;
        if (toolPolicy === 'none' && String(message.method).startsWith('item/')) {
          const type = object(params?.item)?.type;
          const permitted = message.method === 'item/started' || message.method === 'item/completed'
            ? ['agentMessage', 'userMessage', 'reasoning'].includes(String(type))
            : ['item/agentMessage/delta', 'item/reasoning/textDelta', 'item/reasoning/summaryTextDelta', 'item/reasoning/summaryPartAdded'].includes(String(message.method));
          if (!permitted) { fail('codex_app_server_tool_event_forbidden'); return; }
        }
        if (turnCompleted) return;
        if (message.method === 'thread/tokenUsage/updated') {
          const tokenUsage = object(params.tokenUsage);
          const tokens = object(tokenUsage?.last)?.totalTokens;
          if (typeof tokens === 'number' && Number.isSafeInteger(tokens) && tokens >= 0) contextTokens = tokens;
          // One fresh thread and one Turn: total includes every model request
          // in this Turn. "last" would omit earlier tool/model requests.
          const total = object(tokenUsage?.total);
          if (!total) return;
          const count = (key: string): number | null => {
            const value = total[key];
            return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
          };
          const accumulated = { inputTokens: count('inputTokens'), cachedInputTokens: count('cachedInputTokens'),
            cacheWriteInputTokens: count('cacheWriteInputTokens'), outputTokens: count('outputTokens'),
            reasoningOutputTokens: count('reasoningOutputTokens') };
          // A retained thread's cumulative counter is not per-turn usage.
          usage = reusedThread ? null : accumulated;
        } else if (message.method === 'item/started' || message.method === 'item/completed') {
          const item = object(params?.item);
          if ((outputSchema || toolPolicy === 'none') && message.method === 'item/completed' && item?.type === 'agentMessage'
            && (item.phase === 'final_answer' || item.phase === null || item.phase === undefined)) {
            if (!name(item.id) || typeof item.text !== 'string') {
              fail('codex_app_server_final_message_invalid');
              return;
            }
            if (finalMessage && (finalMessage.id !== item.id || finalMessage.text !== item.text)) {
              fail('codex_app_server_final_message_ambiguous');
              return;
            }
            finalMessage = { id: item.id as string, text: item.text };
          }
          if (executionOwner && onNativeExecution) {
            const observation = bindNativeCommandEvent(executionOwner, message, startedTurn);
            if (observation) {
              try { onNativeExecution(observation); }
              catch { fail('codex_app_server_observer_failed'); }
            }
          }
        } else if (message.method === 'turn/completed') {
          turnCompleted = true;
          const rawStatus = object(params?.turn)?.status;
          const turnStatus = rawStatus === 'completed' || rawStatus === 'failed' || rawStatus === 'interrupted'
            ? rawStatus : 'unknown';
          completionResolve?.(turnStatus);
        }
      };
      listeners.add(observe);
      activeReject = (e) => { completionReject?.(e); };
      let settlementStatus: CodexAppServerTurnResult['turnStatus'] | null = null;
      try {
        let noToolsConfig: RecordValue = {};
        if (toolPolicy === 'none') {
          // Discover names, never forward credentials/settings from the parent
          // catalogs. An unreadable config is a failure, not a tools-on fallback.
          const configuration = object((await rpc('config/read', { includeLayers: false, cwd: workspace })).config);
          if (!configuration) throw error('codex_app_server_tool_config_unavailable');
          const disableCatalog = (key: string) => Object.fromEntries(Object.keys(object(configuration[key]) || {})
            .map(id => [id, { enabled: false }]));
          noToolsConfig = {
            features: { shell_tool: false, multi_agent: false, multi_agent_v2: false,
              apps: false, browser_use: false, in_app_browser: false, computer_use: false,
              image_generation: false, view_image: false, code_mode_host: false, code_mode: false, code_mode_only: false,
              skill_search: false, sleep_tool: false, tool_suggest: false,
              hooks: false, goals: false, workspace_dependencies: false, remote_plugin: false },
            web_search: 'disabled',
            tools: { update_plan: { enabled: false }, experimental_request_user_input: { enabled: false } },
            mcp_servers: disableCatalog('mcp_servers'), plugins: disableCatalog('plugins'),
            apps: { ...disableCatalog('apps'), _default: { enabled: false, default_tools_enabled: false } },
          };
        }
        const resumeId = name(resumeThreadId);
        const thread = reusedThread?.response ?? (resumeId
          ? await rpc('thread/resume', {
              threadId: resumeId,
              cwd: workspace, sandbox: writableWorker ? 'workspace-write' : 'read-only',
              approvalPolicy: 'never', model,
              ...(developerInstructions === undefined ? {} : { developerInstructions }),
              config: { model_reasoning_effort: effort, ...noToolsConfig },
            })
          : await rpc('thread/start', {
              cwd: workspace, sandbox: writableWorker ? 'workspace-write' : 'read-only',
              approvalPolicy: 'never', ephemeral: ephemeral !== false, model,
              ...(developerInstructions === undefined ? {} : { developerInstructions }),
              config: { model_reasoning_effort: effort, ...noToolsConfig },
            }));
        const threadId = name(object(thread.thread)?.id);
        if (!threadId) throw error('codex_app_server_thread_missing');
        if (freshForRun !== undefined && threadId === retainedThread?.id) {
          throw error('codex_app_server_fresh_thread_reused');
        }
        if (retainReadOnlyThread) contextWorkspace ??= workspace;
        // Reserve this physical Workspace before asking the server to spawn a
        // model Turn. A failed/unknown turn/start cannot be retried blindly.
        attemptedWorkspaces.add(workspace);
        const turn = await rpc('turn/start', {
          threadId, input: [{ type: 'text', text: prompt }],
          model, effort, cwd: workspace,
          ...(outputSchema ? { outputSchema } : {}),
          sandboxPolicy: writableWorker
            ? { type: 'workspaceWrite', writableRoots: [workspace], networkAccess: false,
              excludeSlashTmp: true, excludeTmpdirEnvVar: true }
            : { type: 'readOnly' },
        });
        const turnId = name(object(turn.turn)?.id);
        if (!turnId) throw error('codex_app_server_turn_missing');
        startedTurn = { threadId, turnId };
        activeTurn = startedTurn;
        for (const message of buffered) observe(message);
        buffered = [];
        if (interruptRequested && !turnCompleted) void sendInterrupt();
        const turnTimer = setTimeout(() => {
          fail('codex_app_server_turn_timeout');
        }, effectiveTimeout);
        try {
          const turnStatus = await completed;
          if (toolPolicy === 'none') {
            // Keep observing through process exit and pipe drain. A terminal
            // Turn followed by a tool event in the remaining stream is not
            // an acceptable generation. This still proves no OS descendants.
            retiringNoTools = true;
            if (!await stopOwnedAppServer()) throw error(exited
              ? 'codex_app_server_drain_unconfirmed' : 'codex_app_server_shutdown_unconfirmed');
          }
          publishUsage();
          if (poisoned) throw error(poisonReason || 'codex_app_server_unavailable');
          settlementStatus = turnStatus;
          if (retainReadOnlyThread) {
            retainedThread = { response: thread, id: threadId, model, effort,
              ...(developerInstructions === undefined ? {} : { developerInstructions }) };
            compactEligible = turnStatus === 'completed';
          }
          return { threadId, turnId, turnStatus, writerExitVerified: false,
            resolvedModel: name(thread.model), resolvedEffort: name(thread.reasoningEffort), usage,
            ...(retainReadOnlyThread ? { contextTokens } : {}),
            ...(outputSchema || toolPolicy === 'none' ? { finalMessage: finalText() } : {}) };
        } finally {
          clearTimeout(turnTimer);
        }
      } finally {
        publishUsage();
        if (settlementStatus === null) poisoned = true;
        activeReject = null;
        listeners.delete(observe);
        // Unknown/incomplete execution poisons the connection. Even completed
        // turns do not release their Workspace for another Writer.
        activeTurn = null;
        interruptRequest = null;
        interruptRequested = false;
        active = false;
        turnSettlement = null;
        resolveSettlement(settlementStatus ?? 'unknown');
      }
    },

    async close() {
      if (!closed) {
        closed = true;
        fail('codex_app_server_closed');
      }
      // A repeated close() must wait for the first shutdown, not claim exit
      // while the previously issued SIGTERM/SIGKILL is still pending.
      const appServerExited = await stopOwnedAppServer();
      if (!appServerExited && exited) throw error('codex_app_server_drain_unconfirmed');
      return { appServerExited, writerExitVerified: false };
    },
  };
}
