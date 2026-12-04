#!/usr/bin/env node
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CodexWorkerAdapter } from '../adapters/codex-adapter.js';
import type { BudgetPolicy, RetryPolicy, SessionTransitionPolicy } from '../contracts/policy.js';
import { loadTaskContractFromDir } from '../contracts/task-contract.js';
import type { WorkerAdapter } from '../contracts/worker-contract.js';
import type { FactCollector } from '../core/fact-collector.js';
import { CodexJevJudge, type JevJudge } from '../core/jev-judge.js';
import { LoopRunner } from '../core/loop-runner.js';
import { RunStore } from '../storage/run-store.js';

export interface RelayCliDeps {
  adapter?: WorkerAdapter;
  jevJudge?: JevJudge;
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

const usageText = (): string => [
  'relay <command> [options]',
  '',
  'Commands:',
  '  run     --repo <dir> --contract <dir> [--state-dir <dir>] [--run-id <id>] [--model <id>] [--effort <level>] [--land] [--target-branch <branch>] [--json]',
  '  resume  --run-id <id> [--state-dir <dir>] [--answer <text>] [--confirm-settled] [--model <id>] [--effort <level>] [--land] [--json]',
  '  status  [--run-id <id>] [--state-dir <dir>] [--json]',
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
  const dbPath = path.join(stateDir, 'relay.sqlite');
  const worktreesRoot = path.join(stateDir, 'worktrees');
  const store = new RunStore(dbPath);

  try {
    if (command === 'status') {
      const runId = getArgValue(argv, '--run-id');
      if (runId) {
        const snapshot = store.getRunSnapshot(runId);
        if (!snapshot) {
          emitError(`Run not found: ${runId}`);
          return { exitCode: 1 };
        }
        const summary = {
          runId: snapshot.run.runId,
          status: snapshot.run.status,
          executionPhase: snapshot.run.executionPhase,
          haltReason: snapshot.run.haltReason,
          activeSliceId: snapshot.run.activeSliceId,
          inFlightAttemptId: snapshot.run.inFlightAttemptId,
          totalModelCalls: snapshot.run.totalModelCalls,
          model: snapshot.run.model,
          effort: snapshot.run.effort,
          startBaselineSha: snapshot.run.startBaselineSha,
          verifiedCheckpointSha: snapshot.run.verifiedCheckpointSha,
          finalCommitSha: snapshot.run.finalCommitSha,
          landed: snapshot.run.landed,
          landReason: snapshot.run.landReason,
          worktreePath: snapshot.run.worktreePath,
          attempts: snapshot.attempts.length,
          lastJevReport: snapshot.run.lastJevReport,
          slices: snapshot.slices.map((s) => ({
            sliceId: s.sliceId,
            status: s.status,
            modelCalls: s.modelCalls,
            verifiedCommitSha: s.verifiedCommitSha,
          })),
        };
        emitOutput(asJson ? JSON.stringify(summary) : JSON.stringify(summary, null, 2));
        return { exitCode: 0, payload: summary };
      }

      const runs = store.listRuns().map((run) => ({
        runId: run.runId,
        status: run.status,
        executionPhase: run.executionPhase,
        activeSliceId: run.activeSliceId,
        totalModelCalls: run.totalModelCalls,
        verifiedCheckpointSha: run.verifiedCheckpointSha,
        landed: run.landed,
        updatedAt: run.updatedAt,
      }));
      emitOutput(asJson ? JSON.stringify({ runs }) : JSON.stringify({ runs }, null, 2));
      return { exitCode: 0, payload: { runs } };
    }

    const defaultCodexAdapter = deps.adapter ? null : new CodexWorkerAdapter();
    const adapter = deps.adapter ?? defaultCodexAdapter!;
    const jevJudge = deps.jevJudge
      ?? new CodexJevJudge({ runner: defaultCodexAdapter ?? new CodexWorkerAdapter() });

    const runner = new LoopRunner({
      store,
      adapter,
      jevJudge,
      ...(deps.factCollector ? { factCollector: deps.factCollector } : {}),
      ...(deps.budget ? { budget: deps.budget } : {}),
      ...(deps.retryPolicy ? { retryPolicy: deps.retryPolicy } : {}),
      ...(deps.sessionTransitionPolicy ? { sessionTransitionPolicy: deps.sessionTransitionPolicy } : {}),
    });

    if (command === 'run') {
      const repoRoot = getArgValue(argv, '--repo');
      const contractDir = getArgValue(argv, '--contract');
      if (!repoRoot || !contractDir) {
        emitError('Missing required flags: --repo <dir> --contract <dir>');
        return { exitCode: 1 };
      }
      const contract = await loadTaskContractFromDir(path.resolve(contractDir));
      const runId = getArgValue(argv, '--run-id');
      const model = getArgValue(argv, '--model');
      const effort = getArgValue(argv, '--effort');
      const targetBranch = getArgValue(argv, '--target-branch');
      const landRequested = argv.includes('--land');
      const result = await runner.startRun({
        repoRoot: path.resolve(repoRoot),
        contract,
        contractDir: path.resolve(contractDir),
        worktreesRoot,
        landToTargetBranch: landRequested,
        ...(runId ? { runId } : {}),
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
        ...(targetBranch ? { targetBranch } : {}),
      });
      const output = {
        runId: result.runId,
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
      const answer = getArgValue(argv, '--answer');
      const confirmSettled = argv.includes('--confirm-settled');
      const model = getArgValue(argv, '--model');
      const effort = getArgValue(argv, '--effort');
      const landRequested = argv.includes('--land');
      const result = await runner.resumeRun({
        runId,
        clarificationAnswer: answer,
        confirmSettled,
        landToTargetBranch: landRequested,
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
      });
      const output = {
        runId: result.runId,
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
