#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AgyWorkerAdapter } from '../adapters/agy-adapter.js';
import { ClaudeWorkerAdapter } from '../adapters/claude-adapter.js';
import { CodexWorkerAdapter, type ReadOnlyStructuredRunner } from '../adapters/codex-adapter.js';
import { QwenWorkerAdapter } from '../adapters/qwen-adapter.js';
import type { BudgetPolicy, RetryPolicy, SessionTransitionPolicy } from '../contracts/policy.js';
import { loadTaskContractFromDir } from '../contracts/task-contract.js';
import type { WorkerAdapter } from '../contracts/worker-contract.js';
import type { FactCollector } from '../core/fact-collector.js';
import {
  CodexInvestigationRunner,
  CodexJevJudge,
  type InvestigationRunner,
  type JevJudge,
} from '../core/jev-judge.js';
import { LoopRunner } from '../core/loop-runner.js';
import {
  parseInstallRuntimes,
  runAccountRootInstall,
  type InstallScope,
  type RulesMode,
} from '../install/account-root-sync.js';
import {
  buildRunTimeline,
  summarizeRunInvocations,
  summarizeRunUsageByRole,
} from '../storage/run-observability.js';
import { RunStore, type AgentKind, type RoleModelConfig } from '../storage/run-store.js';
import { removeRunWorktree } from '../workspace/run-worktree.js';

export interface RelayCliDeps {
  adapter?: WorkerAdapter;
  jevJudge?: JevJudge;
  investigationRunner?: InvestigationRunner;
  factCollector?: FactCollector;
  budget?: Partial<BudgetPolicy>;
  retryPolicy?: RetryPolicy;
  sessionTransitionPolicy?: SessionTransitionPolicy;
  emitOutput?: (text: string) => void;
  emitError?: (text: string) => void;
  env?: NodeJS.ProcessEnv;
}

const getArgValue = (args: readonly string[], flag: string): string | null => {
  const index = args.indexOf(flag);
  if (index < 0 || index + 1 >= args.length) return null;
  return args[index + 1] ?? null;
};

const defaultStateDir = (env: NodeJS.ProcessEnv): string => {
  if (env.MOONSHOT_RELAY_HOME) return path.resolve(env.MOONSHOT_RELAY_HOME);
  if (env.MOON_RELAY_HOME) return path.resolve(env.MOON_RELAY_HOME);
  return path.join(os.homedir(), '.moonshot-relay');
};

const VALID_AGENTS = new Set<AgentKind>(['codex', 'claude', 'agy', 'qwen', 'ade']);

const parseAgentKind = (raw: string | null): AgentKind | null => {
  if (!raw) return null;
  const normalized = raw.trim().toLowerCase() as AgentKind;
  return VALID_AGENTS.has(normalized) ? normalized : null;
};

const createAdapterPair = (
  agent: AgentKind,
  env: NodeJS.ProcessEnv,
): { adapter: WorkerAdapter; runner: ReadOnlyStructuredRunner } => {
  if (agent === 'claude') {
    const adapter = new ClaudeWorkerAdapter({ env });
    return { adapter, runner: adapter };
  }
  if (agent === 'agy') {
    const adapter = new AgyWorkerAdapter({ env });
    return { adapter, runner: adapter };
  }
  if (agent === 'qwen') {
    const executable = env.MOONSHOT_RELAY_QWEN_BIN?.trim() || 'qwen';
    const adapter = new QwenWorkerAdapter({
      executable,
      agentPrefix: 'qwen',
      agentLabel: 'Qwen',
      env,
    });
    return { adapter, runner: adapter };
  }
  if (agent === 'ade') {
    const executable = env.MOONSHOT_RELAY_ADE_BIN?.trim() || 'ade';
    const adapter = new QwenWorkerAdapter({
      executable,
      agentPrefix: 'ade',
      agentLabel: 'Ade',
      env,
    });
    return { adapter, runner: adapter };
  }
  const adapter = new CodexWorkerAdapter({ env });
  return { adapter, runner: adapter };
};

const parseRoleModelsFromArgs = (args: readonly string[]): RoleModelConfig | undefined => {
  const workerModel = getArgValue(args, '--worker-model');
  const workerEffort = getArgValue(args, '--worker-effort');
  const jevModel = getArgValue(args, '--jev-model');
  const jevEffort = getArgValue(args, '--jev-effort');
  const advisorModel = getArgValue(args, '--advisor-model');
  const advisorEffort = getArgValue(args, '--advisor-effort');
  if (!workerModel && !workerEffort && !jevModel && !jevEffort && !advisorModel && !advisorEffort) {
    return undefined;
  }
  return {
    ...(workerModel ? { workerModel } : {}),
    ...(workerEffort ? { workerEffort } : {}),
    ...(jevModel ? { jevModel } : {}),
    ...(jevEffort ? { jevEffort } : {}),
    ...(advisorModel ? { advisorModel } : {}),
    ...(advisorEffort ? { advisorEffort } : {}),
  };
};

const usageText = (): string => [
  'relay <command> [options]',
  '',
  'Commands:',
  '  run     --repo <dir> (--contract <dir> | --request-file <file>) [--state-dir <dir>] [--run-id <id>] [--agent <codex|claude|agy|qwen|ade>] [--base-ref <ref>] [--model <id>] [--effort <level>] [--worker-model <id>] [--worker-effort <level>] [--jev-model <id>] [--jev-effort <level>] [--advisor-model <id>] [--advisor-effort <level>] [--land] [--target-branch <branch>] [--json]',
  '  resume  --run-id <id> [--state-dir <dir>] [--answer <text>] [--confirm-settled] [--model <id>] [--effort <level>] [--worker-model <id>] [--worker-effort <level>] [--jev-model <id>] [--jev-effort <level>] [--advisor-model <id>] [--advisor-effort <level>] [--land] [--json]',
  '  status  [--run-id <id>] [--state-dir <dir>] [--timeline] [--json]',
  '  clean   --run-id <id> [--state-dir <dir>] [--json]',
  '  install [--scope <harness|all>] [--runtime <all|agy|codex|claude|qwen>] [--rules-mode <merge|overwrite>] [--dry-run] [--link-bin] [--state-dir <dir>] [--home-dir <dir>] [--json]',
].join('\n');

export async function runRelayCli(
  argv: readonly string[],
  deps: RelayCliDeps = {},
): Promise<{ exitCode: number; payload?: unknown }> {
  const env = deps.env ?? process.env;
  const emitOutput = deps.emitOutput ?? ((line) => console.log(line));
  const emitError = deps.emitError ?? ((line) => console.error(line));

  const command = argv[0];
  const asJson = argv.includes('--json');

  if (!command || command === '--help' || command === '-h' || command === 'help') {
    emitOutput(usageText());
    return { exitCode: 0 };
  }

  const stateDir = path.resolve(getArgValue(argv, '--state-dir') ?? defaultStateDir(env));

  if (command === 'install') {
    const rawScope = (getArgValue(argv, '--scope') ?? 'harness').trim().toLowerCase();
    if (rawScope !== 'harness' && rawScope !== 'all') {
      emitError(`Invalid --scope value "${rawScope}". Expected one of: harness, all`);
      return { exitCode: 1 };
    }
    const scope: InstallScope = rawScope;

    const rawRuntime = getArgValue(argv, '--runtime');
    const runtimes = parseInstallRuntimes(rawRuntime);
    if (!runtimes) {
      emitError(`Invalid --runtime value "${rawRuntime}". Expected one of: all, agy, codex, claude, qwen`);
      return { exitCode: 1 };
    }

    const rawRulesMode = (getArgValue(argv, '--rules-mode') ?? 'merge').trim().toLowerCase();
    if (rawRulesMode !== 'merge' && rawRulesMode !== 'overwrite') {
      emitError(`Invalid --rules-mode value "${rawRulesMode}". Expected one of: merge, overwrite`);
      return { exitCode: 1 };
    }
    const rulesMode: RulesMode = rawRulesMode;

    const dryRun = argv.includes('--dry-run');
    const linkBin = argv.includes('--link-bin');
    const homeDir = getArgValue(argv, '--home-dir') ?? undefined;
    const result = await runAccountRootInstall({
      scope,
      runtimes,
      rulesMode,
      dryRun,
      linkBin,
      stateDir,
      ...(homeDir ? { homeDir } : {}),
      env,
    });
    emitOutput(asJson ? JSON.stringify(result) : JSON.stringify(result, null, 2));
    return { exitCode: 0, payload: result };
  }

  const dbPath = path.join(stateDir, 'relay.sqlite');
  const worktreesRoot = path.join(stateDir, 'worktrees');
  const store = new RunStore(dbPath);

  try {
    if (command === 'status') {
      const runId = getArgValue(argv, '--run-id');
      const includeTimeline = argv.includes('--timeline');
      if (runId) {
        const snapshot = store.getRunSnapshot(runId);
        if (!snapshot) {
          emitError(`Run not found: ${runId}`);
          return { exitCode: 1 };
        }
        const decisionCallRecords = store.listDecisionCalls(runId);
        const invocationRecords = store.listInvocations(runId);
        const usageByRole = summarizeRunUsageByRole(snapshot, decisionCallRecords);
        const invocations = summarizeRunInvocations(invocationRecords);
        const verificationsPassed = snapshot.verifications.filter((v) => v.passed).length;
        const summary = {
          runId: snapshot.run.runId,
          status: snapshot.run.status,
          executionPhase: snapshot.run.executionPhase,
          haltReason: snapshot.run.haltReason,
          activeSliceId: snapshot.run.activeSliceId,
          inFlightAttemptId: snapshot.run.inFlightAttemptId,
          totalModelCalls: snapshot.run.totalModelCalls,
          agent: snapshot.run.agent,
          model: snapshot.run.model,
          effort: snapshot.run.effort,
          roleModels: snapshot.run.roleModels,
          startBaselineSha: snapshot.run.startBaselineSha,
          verifiedCheckpointSha: snapshot.run.verifiedCheckpointSha,
          finalCommitSha: snapshot.run.finalCommitSha,
          landed: snapshot.run.landed,
          landReason: snapshot.run.landReason,
          worktreePath: snapshot.run.worktreePath,
          attempts: snapshot.attempts.length,
          usageByRole,
          invocations,
          verifications: {
            total: snapshot.verifications.length,
            passed: verificationsPassed,
            failed: snapshot.verifications.length - verificationsPassed,
          },
          decisionCalls: decisionCallRecords.map((c) => ({
            callId: c.callId,
            kind: c.kind,
            role: c.role,
            invocationId: c.invocationId,
            sourceAttemptId: c.sourceAttemptId,
            model: c.model,
            effort: c.effort,
            trigger: c.trigger,
            parentCallId: c.parentCallId,
            promptChars: c.promptChars,
            contractChars: c.contractChars,
            durationMs: c.durationMs,
            usage: c.usage,
            errorMessage: c.errorMessage,
          })),
          lastJevReport: snapshot.run.lastJevReport,
          slices: snapshot.slices.map((s) => ({
            sliceId: s.sliceId,
            status: s.status,
            modelCalls: s.modelCalls,
            verifiedCommitSha: s.verifiedCommitSha,
          })),
          ...(includeTimeline
            ? {
                timeline: buildRunTimeline({
                  attempts: snapshot.attempts,
                  verifications: snapshot.verifications,
                  decisionCalls: decisionCallRecords,
                  invocations: invocationRecords,
                }),
              }
            : {}),
        };
        emitOutput(asJson ? JSON.stringify(summary) : JSON.stringify(summary, null, 2));
        return { exitCode: 0, payload: summary };
      }

      const runs = store.listRuns().map((run) => ({
        runId: run.runId,
        status: run.status,
        executionPhase: run.executionPhase,
        activeSliceId: run.activeSliceId,
        agent: run.agent,
        totalModelCalls: run.totalModelCalls,
        verifiedCheckpointSha: run.verifiedCheckpointSha,
        landed: run.landed,
        updatedAt: run.updatedAt,
      }));
      emitOutput(asJson ? JSON.stringify({ runs }) : JSON.stringify({ runs }, null, 2));
      return { exitCode: 0, payload: { runs } };
    }

    if (command === 'clean') {
      const runId = getArgValue(argv, '--run-id');
      if (!runId) {
        emitError('Missing required flag: --run-id <id>');
        return { exitCode: 1 };
      }
      const snapshot = store.getRunSnapshot(runId);
      if (!snapshot) {
        emitError(`Run not found: ${runId}`);
        return { exitCode: 1 };
      }
      if (snapshot.run.inFlightAttemptId !== null) {
        emitError(`Cannot clean run with in-flight attempt: ${snapshot.run.inFlightAttemptId}`);
        return { exitCode: 1 };
      }
      const res = removeRunWorktree({
        repoRoot: snapshot.run.repoRoot,
        worktreePath: snapshot.run.worktreePath,
      });
      const payload = {
        runId: snapshot.run.runId,
        worktreePath: snapshot.run.worktreePath,
        removed: res.removed,
      };
      emitOutput(asJson ? JSON.stringify(payload) : JSON.stringify(payload, null, 2));
      return { exitCode: 0, payload };
    }

    const buildRunnerForAgent = (agent: AgentKind): LoopRunner => {
      const pair = deps.adapter ? null : createAdapterPair(agent, env);
      const adapter = deps.adapter ?? pair!.adapter;
      const readOnlyRunner = pair?.runner ?? (
        (!deps.jevJudge || !deps.investigationRunner) ? createAdapterPair(agent, env).runner : null
      );
      const jevJudge = deps.jevJudge ?? new CodexJevJudge({ runner: readOnlyRunner! });
      const investigationRunner = deps.investigationRunner
        ?? (readOnlyRunner ? new CodexInvestigationRunner({ runner: readOnlyRunner }) : undefined);

      return new LoopRunner({
        store,
        adapter,
        jevJudge,
        ...(investigationRunner ? { investigationRunner } : {}),
        ...(deps.factCollector ? { factCollector: deps.factCollector } : {}),
        ...(deps.budget ? { budget: deps.budget } : {}),
        ...(deps.retryPolicy ? { retryPolicy: deps.retryPolicy } : {}),
        ...(deps.sessionTransitionPolicy ? { sessionTransitionPolicy: deps.sessionTransitionPolicy } : {}),
      });
    };

    if (command === 'run') {
      const repoRoot = getArgValue(argv, '--repo');
      const contractDir = getArgValue(argv, '--contract');
      const requestFile = getArgValue(argv, '--request-file');
      if (!repoRoot || (!contractDir && !requestFile)) {
        emitError('Missing required flags: --repo <dir> and at least one of --contract <dir> or --request-file <file>');
        return { exitCode: 1 };
      }
      const rawAgent = getArgValue(argv, '--agent');
      const agent = rawAgent ? parseAgentKind(rawAgent) : 'codex';
      if (!agent) {
        emitError(`Invalid --agent value "${rawAgent}". Expected one of: codex, claude, agy, qwen, ade`);
        return { exitCode: 1 };
      }
      const runner = buildRunnerForAgent(agent);
      const resolvedContractDir = contractDir ? path.resolve(contractDir) : null;
      const contract = resolvedContractDir ? await loadTaskContractFromDir(resolvedContractDir) : null;
      const resolvedRequestFile = requestFile ? path.resolve(requestFile) : null;
      const requestText = resolvedRequestFile ? (await readFile(resolvedRequestFile, 'utf8')).trim() : null;
      if (resolvedRequestFile && !requestText) {
        emitError(`Request file is empty: ${resolvedRequestFile}`);
        return { exitCode: 1 };
      }
      const runId = getArgValue(argv, '--run-id');
      const baseRef = getArgValue(argv, '--base-ref');
      const model = getArgValue(argv, '--model');
      const effort = getArgValue(argv, '--effort');
      const roleModels = parseRoleModelsFromArgs(argv);
      const targetBranch = getArgValue(argv, '--target-branch');
      const landRequested = argv.includes('--land');
      const result = await runner.startRun({
        repoRoot: path.resolve(repoRoot),
        contract,
        contractDir: resolvedContractDir,
        ...(requestText ? { requestText, requestSource: resolvedRequestFile, prepareBeforeExecution: true } : {}),
        worktreesRoot,
        landToTargetBranch: landRequested,
        agent,
        ...(runId ? { runId } : {}),
        ...(baseRef ? { baseRef } : {}),
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
        ...(roleModels ? { roleModels } : {}),
        ...(targetBranch ? { targetBranch } : {}),
      });
      const output = {
        runId: result.runId,
        agent: result.snapshot.run.agent,
        status: result.status,
        haltReason: result.haltReason,
        finalCommitSha: result.finalCommitSha,
        landed: result.landed,
        landReason: result.snapshot.run.landReason,
        verifiedCheckpointSha: result.verifiedCheckpointSha,
        workerTurnsExecuted: result.workerTurnsExecuted,
        totalModelCalls: result.snapshot.run.totalModelCalls,
        lastJevDecision: result.lastJevDecision,
      };
      emitOutput(asJson ? JSON.stringify(output) : JSON.stringify(output, null, 2));
      const ok = result.status === 'completed' && (!landRequested || result.landed);
      return { exitCode: ok ? 0 : 1, payload: output };
    }

    if (command === 'resume') {
      const runId = getArgValue(argv, '--run-id');
      if (!runId) {
        emitError('Missing required flag: --run-id <id>');
        return { exitCode: 1 };
      }
      const existing = store.getRunSnapshot(runId);
      if (!existing) {
        emitError(`Run not found: ${runId}`);
        return { exitCode: 1 };
      }
      const runner = buildRunnerForAgent(existing.run.agent);
      const answer = getArgValue(argv, '--answer');
      const confirmSettled = argv.includes('--confirm-settled');
      const model = getArgValue(argv, '--model');
      const effort = getArgValue(argv, '--effort');
      const roleModels = parseRoleModelsFromArgs(argv);
      const landRequested = argv.includes('--land');
      const result = await runner.resumeRun({
        runId,
        clarificationAnswer: answer,
        confirmSettled,
        landToTargetBranch: landRequested,
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
        ...(roleModels ? { roleModels } : {}),
      });
      const output = {
        runId: result.runId,
        agent: result.snapshot.run.agent,
        status: result.status,
        haltReason: result.haltReason,
        finalCommitSha: result.finalCommitSha,
        landed: result.landed,
        landReason: result.snapshot.run.landReason,
        verifiedCheckpointSha: result.verifiedCheckpointSha,
        workerTurnsExecuted: result.workerTurnsExecuted,
        totalModelCalls: result.snapshot.run.totalModelCalls,
        lastJevDecision: result.lastJevDecision,
      };
      emitOutput(asJson ? JSON.stringify(output) : JSON.stringify(output, null, 2));
      const ok = result.status === 'completed' && (!landRequested || result.landed);
      return { exitCode: ok ? 0 : 1, payload: output };
    }

    emitError(`Unknown command: ${command}`);
    return { exitCode: 1 };
  } finally {
    store.close();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { exitCode } = await runRelayCli(process.argv.slice(2));
  process.exitCode = exitCode;
}
