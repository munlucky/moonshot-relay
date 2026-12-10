import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { CodexWorkerAdapter } from '../src/adapters/codex-adapter.js';
import { createDefaultRetryPolicy } from '../src/contracts/policy.js';
import { normalizeTaskContract, type TaskContract } from '../src/contracts/task-contract.js';
import type { WorkerAdapter, WorkerTurnOutcome, WorkerTurnRequest } from '../src/contracts/worker-contract.js';
import { runRelayCli } from '../src/cli/relay.js';
import { ShellFactCollector } from '../src/core/fact-collector.js';
import type { InvestigationInput, InvestigationOutcome, InvestigationRunner, JevDecision, JevJudge, JevJudgeInput } from '../src/core/jev-judge.js';
import { LoopRunner } from '../src/core/loop-runner.js';
import { renderRunContext, type RunContext } from '../src/core/run-context.js';
import {
  buildRunTimeline,
  summarizeRunInvocations,
  summarizeRunUsageByRole,
} from '../src/storage/run-observability.js';
import { RunStore } from '../src/storage/run-store.js';

const safeRm = async (dir: string): Promise<void> => {
  await rm(dir, { recursive: true, force: true }).catch(() => undefined);
};

const createTempGitRepo = async (prefix: string): Promise<string> => {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Relay Test'], { cwd: dir, stdio: 'pipe' });
  await writeFile(path.join(dir, 'README.md'), '# test\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'pipe' });
  return dir;
};

const makeContract = (overrides: Partial<Parameters<typeof normalizeTaskContract>[0]> = {}): TaskContract => normalizeTaskContract({
  taskId: 'obs-task',
  objective: 'Verify fact integrity and observability',
  sotMarkdown: '# Task SOT\n- Must preserve logs and budget facts\n',
  execPlanMarkdown: '# Exec Plan\n- Step 1\n',
  slices: [
    {
      sliceId: 's1',
      title: 'Slice 1',
      objective: 'Implement feature',
      verificationCommands: [
        { command: 'node -e "process.exit(0)"', timeoutMs: 15_000 },
      ],
    },
  ],
  finalGateCommands: [
    { command: 'node -e "process.exit(0)"', timeoutMs: 20_000 },
  ],
  ...overrides,
});

test('ShellFactCollector: preserves rolling tail beyond 2MB cap, writes unique logs, and marks truncation in RunContext', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'relay-fact-tail-'));
  const logDir = path.join(dir, 'logs');
  t.after(() => safeRm(dir));

  // Emit >2MB stdout with a unique marker at the very end, plus exit 1.
  const scriptPath = path.join(dir, 'emit-large.mjs');
  await writeFile(
    scriptPath,
    [
      "process.stdout.write('HEAD_MARKER_START\\n');",
      "const chunk = 'x'.repeat(65536) + '\\n';",
      'for (let i = 0; i < 36; i++) process.stdout.write(chunk);', // >2.3MB
      "process.stdout.write('FINAL_FAILURE_MARKER_AFTER_2MB\\n');",
      'process.exitCode = 1;',
    ].join('\n'),
    'utf8',
  );

  const collector = new ShellFactCollector();
  const res = await collector.runChecks({
    cwd: dir,
    phase: 'slice',
    specs: [
      { command: `node "${scriptPath}"`, timeoutMs: 15_000 },
      { command: 'node -e "console.log(\'SECOND_CMD_OK\')"', timeoutMs: 15_000 },
    ],
    logDir,
    verificationIds: ['run1-attempt1-slice-1-aaa', 'run1-attempt1-slice-2-bbb'],
  });

  assert.equal(res.checks.length, 2);
  const first = res.checks[0]!;
  const second = res.checks[1]!;

  assert.equal(first.passed, false);
  assert.equal(first.stdoutFileTruncated, true);
  assert.ok(first.stdoutLogPath && existsSync(first.stdoutLogPath));
  assert.match(first.stdoutExcerpt, /HEAD_MARKER_START/);
  assert.match(first.stdoutExcerpt, /FINAL_FAILURE_MARKER_AFTER_2MB/);
  assert.match(first.stdoutExcerpt, /chars omitted/);

  const savedLog = await readFile(first.stdoutLogPath, 'utf8');
  assert.match(savedLog, /log file truncated at 2097152 bytes/);

  // Second command wrote to a distinct file and did not overwrite first.
  assert.equal(second.passed, true);
  assert.ok(second.stdoutLogPath && second.stdoutLogPath !== first.stdoutLogPath);
  assert.match(await readFile(second.stdoutLogPath, 'utf8'), /SECOND_CMD_OK/);

  // Re-verification with new verificationId writes a separate file.
  const rerun = await collector.runChecks({
    cwd: dir,
    phase: 'slice',
    specs: [{ command: 'node -e "console.log(\'RERUN_OUTPUT\')"', timeoutMs: 15_000 }],
    logDir,
    verificationIds: ['run1-attempt2-slice-1-ccc'],
  });
  const rerunLog = rerun.checks[0]!.stdoutLogPath!;
  assert.notEqual(rerunLog, second.stdoutLogPath);
  assert.match(await readFile(second.stdoutLogPath, 'utf8'), /SECOND_CMD_OK/);
  assert.match(await readFile(rerunLog, 'utf8'), /RERUN_OUTPUT/);

  // RunContext displays truncation note, log path, durationMs, and multi-line excerpt without 400-char flattening.
  const rendered = renderRunContext({
    target: 'jev',
    contract: makeContract(),
    activeSlice: makeContract().slices[0]!,
    completedSliceIds: [],
    startBaselineSha: 'abc123',
    verifiedCheckpointSha: null,
    verificationChecks: [first],
    conditionalNotes: [],
    directive: 'Inspect failure',
  });
  assert.match(rendered, /durationMs=\d+/);
  assert.match(rendered, /stdout log \(truncated at cap\): /);
  assert.match(rendered, /FINAL_FAILURE_MARKER_AFTER_2MB/);
  assert.match(rendered, /Slice Verification Commands:/);
  assert.match(rendered, /Final Gate Commands:/);
});

test('ShellFactCollector: log persistence failure never crashes process, preserves facts/excerpt, and reports logPersistError', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'relay-fact-logerr-'));
  t.after(() => safeRm(dir));

  // Create a regular file where logDir is expected so mkdirSync fails with EEXIST/ENOTDIR.
  const blockedLogDir = path.join(dir, 'not-a-directory');
  await writeFile(blockedLogDir, 'blocking file\n', 'utf8');

  const collector = new ShellFactCollector();
  const res = await collector.runChecks({
    cwd: dir,
    phase: 'slice',
    specs: [
      { command: 'node -e "console.log(\'ACTUAL_FAILURE_EXCERPT\'); process.exitCode = 1;"', timeoutMs: 10_000 },
    ],
    logDir: blockedLogDir,
    verificationIds: ['v-logerr-1'],
  });

  assert.equal(res.checks.length, 1);
  const check = res.checks[0]!;
  assert.equal(check.exitCode, 1);
  assert.equal(check.processSettled, true);
  assert.equal(check.passed, false);
  assert.match(check.stdoutExcerpt, /ACTUAL_FAILURE_EXCERPT/);
  assert.equal(check.stdoutLogPath, null, 'failed log write must not return a fake logPath');
  assert.ok(check.logPersistError && check.logPersistError.includes('stdout:'));

  const rendered = renderRunContext({
    target: 'jev',
    contract: makeContract(),
    activeSlice: makeContract().slices[0]!,
    completedSliceIds: [],
    startBaselineSha: 'abc123',
    verifiedCheckpointSha: null,
    verificationChecks: [check],
    conditionalNotes: [],
    directive: 'Inspect failure',
  });
  assert.match(rendered, /log persistence error: stdout:/);
  assert.match(rendered, /ACTUAL_FAILURE_EXCERPT/);
});

test('CodexWorkerAdapter: preserves bounded stderr tail on init crash and mid-turn early exit', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'relay-codex-stderr-'));
  t.after(() => safeRm(dir));

  // 1) Initialization crash with >4KB stderr
  const initCrashBin = path.join(dir, 'fake-codex-init-crash.mjs');
  await writeFile(
    initCrashBin,
    [
      '#!/usr/bin/env node',
      "process.stderr.write('EARLY_STDERR_NOISE\\n' + 'z'.repeat(6000) + '\\nINIT_CRASH_ROOT_CAUSE_AUTH_401\\n');",
      'process.exit(2);',
    ].join('\n'),
    'utf8',
  );
  await chmod(initCrashBin, 0o755);

  const initAdapter = new CodexWorkerAdapter({ executable: initCrashBin });
  const initOutcome = await initAdapter.runTurn({
    runId: 'r-init-crash',
    cwd: dir,
    prompt: 'hello',
    resumeThreadId: null,
  });
  assert.equal(initOutcome.turnSettled, true);
  assert.equal(initOutcome.status, 'failed');
  assert.ok(initOutcome.executionError);
  assert.equal(initOutcome.executionError.code, 'codex_adapter_error');
  assert.match(initOutcome.executionError.message, /INIT_CRASH_ROOT_CAUSE_AUTH_401/);
  assert.ok(initOutcome.executionError.message.length < 4600, 'stderr tail must remain bounded');

  // 2) Mid-turn early exit after turn/start
  const midCrashBin = path.join(dir, 'fake-codex-mid-crash.mjs');
  await writeFile(
    midCrashBin,
    [
      '#!/usr/bin/env node',
      "import readline from 'node:readline';",
      'const rl = readline.createInterface({ input: process.stdin });',
      'rl.on("line", (line) => {',
      '  const msg = JSON.parse(line);',
      '  if (msg.method === "initialize") {',
      '    process.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + "\\n");',
      '  } else if (msg.method === "thread/start") {',
      '    process.stdout.write(JSON.stringify({ id: msg.id, result: { thread: { id: "th-1" } } }) + "\\n");',
      '  } else if (msg.method === "turn/start") {',
      '    process.stdout.write(JSON.stringify({ id: msg.id, result: { turn: { id: "tu-1" } } }) + "\\n");',
      '    process.stderr.write("MID_TURN_FATAL_RATE_LIMIT_429\\n");',
      '    setTimeout(() => process.exit(1), 20);',
      '  }',
      '});',
    ].join('\n'),
    'utf8',
  );
  await chmod(midCrashBin, 0o755);

  const midAdapter = new CodexWorkerAdapter({ executable: midCrashBin });
  const midOutcome = await midAdapter.runTurn({
    runId: 'r-mid-crash',
    cwd: dir,
    prompt: 'hello',
    resumeThreadId: null,
  });
  assert.equal(midOutcome.turnSettled, true);
  assert.equal(midOutcome.status, 'failed');
  assert.ok(midOutcome.executionError);
  assert.equal(midOutcome.executionError.code, 'codex_app_server_exited_early');
  assert.match(midOutcome.executionError.message, /MID_TURN_FATAL_RATE_LIMIT_429/);
});

test('End-to-end: verification failure -> halt -> resume propagates logPath & durationMs, fresh budget across worker/Jev retry/advisor/investigation, and relay clean preserves logs', async (t) => {
  const repoRoot = await createTempGitRepo('relay-e2e-obs-repo-');
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'relay-e2e-obs-state-'));
  t.after(async () => {
    await safeRm(repoRoot);
    await safeRm(stateDir);
  });

  const store = new RunStore(path.join(stateDir, 'relay.sqlite'));
  t.after(() => store.close());

  const seenWorkerPrompts: string[] = [];
  let workerTurnCount = 0;
  const adapter: WorkerAdapter = {
    async runTurn(req: WorkerTurnRequest): Promise<WorkerTurnOutcome> {
      workerTurnCount += 1;
      seenWorkerPrompts.push(req.prompt);
      await writeFile(path.join(req.cwd, 'work.txt'), `turn-${workerTurnCount}\n`, 'utf8');
      if (workerTurnCount === 1) {
        // First turn: emit ready, fail verification (missing pass.flag)
        return {
          runId: req.runId,
          threadId: 'th-w1',
          turnId: 'tu-w1',
          status: 'completed',
          turnSettled: true,
          usage: { inputTokens: 120, cachedInputTokens: null, outputTokens: 30, contextTokens: 150 },
          executionError: null,
          signalStatus: 'valid',
          signal: { status: 'ready', summary: 'initial impl' },
          rawMessage: null,
        };
      }
      // Second turn: create pass.flag so verification passes
      await writeFile(path.join(req.cwd, 'pass.flag'), 'ok\n', 'utf8');
      return {
        runId: req.runId,
        threadId: 'th-w1',
        turnId: 'tu-w2',
        status: 'completed',
        turnSettled: true,
        usage: null, // intentional missing usage
        executionError: null,
        signalStatus: 'valid',
        signal: { status: 'ready', summary: 'fixed impl' },
        rawMessage: null,
      };
    },
  };

  const seenJevContexts: RunContext[] = [];
  let jevCallIdx = 0;
  const jevJudge: JevJudge = {
    async judge(input: JevJudgeInput): Promise<JevDecision> {
      jevCallIdx += 1;
      seenJevContexts.push(input.context);
      const rendered = renderRunContext(input.context);
      input.onPromptRendered?.(rendered);
      input.onUsage?.({ inputTokens: 200, cachedInputTokens: 50, outputTokens: 40, contextTokens: 240 });

      if (jevCallIdx === 1) {
        // First attempt on slice failure -> throw transient error to test retry budget refresh
        throw new Error('transient_jev_503');
      }
      if (jevCallIdx === 2) {
        // Retry succeeds -> pause_blocked so we test resume propagation of verification logPath & durationMs!
        return { action: 'pause_blocked', reason: 'waiting_for_external_fix' };
      }
      if (jevCallIdx === 3) {
        // After resume -> escalate to advisor
        return { action: 'consult_advisor', question: 'Should we investigate first?' };
      }
      if (jevCallIdx === 4) {
        // Advisor -> investigate
        return { action: 'investigate', directive: 'Check work.txt' };
      }
      if (jevCallIdx === 5) {
        // Advisor after investigation -> continue_session to worker
        return { action: 'continue_session', directive: 'Create pass.flag and re-verify' };
      }
      // Final acceptance review -> approve
      return { action: 'approve_completion', summary: 'All checks passed' };
    },
  };

  const seenInvPrompts: string[] = [];
  const investigationRunner: InvestigationRunner = {
    async investigate(input: InvestigationInput): Promise<InvestigationOutcome> {
      seenInvPrompts.push(input.prompt);
      input.onPromptRendered?.(input.prompt);
      return {
        ok: true,
        report: 'work.txt exists; pass.flag missing',
        rawText: '{"report":"work.txt exists; pass.flag missing"}',
        errorMessage: null,
        turnSettled: true,
        usage: { inputTokens: 80, cachedInputTokens: 10, outputTokens: 20, contextTokens: 100 },
      };
    },
  };

  const contract = makeContract({
    slices: [
      {
        sliceId: 's1',
        title: 'Slice 1',
        objective: 'Create pass.flag',
        verificationCommands: [
          {
            command: 'node -e "const fs=require(\'fs\'); if(!fs.existsSync(\'pass.flag\')){console.error(\'MISSING_PASS_FLAG\'); process.exit(1);} console.log(\'PASS_OK\');"',
            timeoutMs: 12_000,
          },
        ],
      },
    ],
    finalGateCommands: [
      {
        command: 'node -e "const fs=require(\'fs\'); process.exit(fs.existsSync(\'pass.flag\')?0:1)"',
        timeoutMs: 12_000,
      },
    ],
  });

  const runner = new LoopRunner({
    store,
    adapter,
    jevJudge,
    investigationRunner,
    budget: { maxTotalModelCalls: 10 },
    retryPolicy: createDefaultRetryPolicy(1),
  });

  const firstRes = await runner.startRun({
    runId: 'run-obs-1',
    repoRoot,
    contract,
    worktreesRoot: path.join(stateDir, 'worktrees'),
    roleModels: {
      workerModel: 'worker-m1',
      workerEffort: 'medium',
      jevModel: 'jev-m1',
      jevEffort: 'low',
      advisorModel: 'advisor-m1',
      advisorEffort: 'high',
    },
  });
  assert.equal(firstRes.status, 'paused_blocked');

  // Verify worker saw Slice Verification Commands, Final Gate Commands, and window budget 1/10 (9 remaining)
  assert.match(seenWorkerPrompts[0]!, /Slice Verification Commands:/);
  assert.match(seenWorkerPrompts[0]!, /timeoutMs=12000/);
  assert.match(seenWorkerPrompts[0]!, /Current Window Model Calls \(including this call\): 1 \/ 10 \(9 remaining after this call\)/);
  assert.match(seenWorkerPrompts[0]!, /role=worker, model=worker-m1, effort=medium/);

  // Verify Jev call 1 saw 2/10 and Jev retry call 2 saw updated 3/10!
  assert.equal(seenJevContexts[0]!.callBudget?.windowCallsUsed, 2);
  assert.equal(seenJevContexts[0]!.callBudget?.windowCallsRemaining, 8);
  assert.equal(seenJevContexts[1]!.callBudget?.windowCallsUsed, 3);
  assert.equal(seenJevContexts[1]!.callBudget?.windowCallsRemaining, 7);

  // Resume run -> fresh window budget (1/10) while cumulativeTotalCalls continues from 4!
  const secondRes = await runner.resumeRun({ runId: 'run-obs-1' });
  assert.equal(secondRes.status, 'completed');

  // Resumed Jev (jevCallIdx 3) must see logPath + durationMs from the failed verification AND readable log file!
  const resumedJevCtx = seenJevContexts[2]!;
  assert.equal(resumedJevCtx.callBudget?.windowCallsUsed, 1);
  assert.equal(resumedJevCtx.callBudget?.cumulativeTotalCalls, 4);
  assert.ok(resumedJevCtx.verificationChecks && resumedJevCtx.verificationChecks.length === 1);
  const propagatedCheck = resumedJevCtx.verificationChecks[0]!;
  assert.equal(typeof propagatedCheck.durationMs, 'number');
  assert.ok(propagatedCheck.stderrLogPath && existsSync(propagatedCheck.stderrLogPath));
  assert.match(await readFile(propagatedCheck.stderrLogPath, 'utf8'), /MISSING_PASS_FLAG/);

  // Advisor (jevCallIdx 4) saw role=advisor & budget 2/10; Investigation saw role=investigation & budget 3/10
  assert.equal(seenJevContexts[3]!.activeModelMeta?.role, 'advisor');
  assert.equal(seenJevContexts[3]!.activeModelMeta?.model, 'advisor-m1');
  assert.equal(seenJevContexts[3]!.callBudget?.windowCallsUsed, 2);
  assert.match(seenInvPrompts[0]!, /role=investigation, model=jev-m1, effort=low/);
  assert.match(seenInvPrompts[0]!, /Current Window Model Calls \(including this call\): 3 \/ 10/);

  // Second worker turn (pendingPrompt reuse) must NOT duplicate "## Call Budget & Active Model"
  const budgetHeaderMatches = seenWorkerPrompts[1]!.match(/## Call Budget & Active Model/g) ?? [];
  assert.equal(budgetHeaderMatches.length, 1);

  // Check CLI status --timeline --json
  const statusOut: string[] = [];
  const statusRes = await runRelayCli(
    ['status', '--run-id', 'run-obs-1', '--state-dir', stateDir, '--timeline', '--json'],
    { emitOutput: (s) => statusOut.push(s) },
  );
  assert.equal(statusRes.exitCode, 0);
  const parsed = JSON.parse(statusOut[0]!) as {
    usageByRole: ReturnType<typeof summarizeRunUsageByRole>;
    invocations: ReturnType<typeof summarizeRunInvocations>;
    timeline: ReturnType<typeof buildRunTimeline>;
  };

  // Worker had 2 turns: turn 1 partial usage (input=120, cached=null, output=30), turn 2 null usage
  assert.equal(parsed.usageByRole.worker.calls, 2);
  assert.equal(parsed.usageByRole.worker.usageReportedCalls, 1);
  assert.equal(parsed.usageByRole.worker.usageMissingCalls, 1);
  assert.deepEqual(parsed.usageByRole.worker.inputTokens, { sum: 120, reportedCalls: 1, missingCalls: 1 });
  assert.deepEqual(parsed.usageByRole.worker.cachedInputTokens, { sum: null, reportedCalls: 0, missingCalls: 2 });
  assert.deepEqual(parsed.usageByRole.worker.outputTokens, { sum: 30, reportedCalls: 1, missingCalls: 1 });
  assert.equal(parsed.usageByRole.unattributedModelCalls, 0);

  // Invocations: 1 run (ended paused_blocked with modelBlockedReason) + 1 resume (completed)
  assert.equal(parsed.invocations.total, 2);
  assert.equal(parsed.invocations.resumeCount, 1);
  assert.equal(parsed.invocations.history[0]!.endStatus, 'paused_blocked');
  assert.equal(parsed.invocations.history[0]!.modelBlockedReason, 'waiting_for_external_fix');
  assert.equal(parsed.invocations.history[0]!.endRecorded, true);
  assert.equal(parsed.invocations.history[1]!.endStatus, 'completed');

  // Timeline: verifications have timestampKind='recorded' and are linked to their respective invocations
  const verEvents = parsed.timeline.filter((e) => e.eventType === 'verification');
  assert.ok(verEvents.length >= 2);
  assert.ok(verEvents.every((e) => e.timestampKind === 'recorded'));
  assert.equal(verEvents[0]!.invocationId, parsed.invocations.history[0]!.invocationId);
  assert.equal(verEvents[1]!.invocationId, parsed.invocations.history[1]!.invocationId);

  // relay clean removes worktree but preserves verification log files
  const cleanRes = await runRelayCli(
    ['clean', '--run-id', 'run-obs-1', '--state-dir', stateDir, '--json'],
    { emitOutput: () => {} },
  );
  assert.equal(cleanRes.exitCode, 0);
  assert.ok(existsSync(propagatedCheck.stderrLogPath), 'verification log must survive relay clean');
});

test('Pending worker attempt crash -> resume blocks writes until confirmSettled, counts once, and surfaces unattributed calls', async (t) => {
  const repoRoot = await createTempGitRepo('relay-pending-crash-repo-');
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'relay-pending-crash-state-'));
  t.after(async () => {
    await safeRm(repoRoot);
    await safeRm(stateDir);
  });

  const store = new RunStore(path.join(stateDir, 'relay.sqlite'));
  t.after(() => store.close());

  const contract = makeContract();

  // Crash adapter throws inside runTurn AFTER prepareWorkerAttempt has written pending row
  const crashingAdapter: WorkerAdapter = {
    async runTurn(): Promise<WorkerTurnOutcome> {
      throw new Error('simulated_process_crash_mid_turn');
    },
  };
  const noopJev: JevJudge = {
    async judge(): Promise<JevDecision> {
      return { action: 'approve_completion', summary: 'ok' };
    },
  };

  const crashingRunner = new LoopRunner({
    store,
    adapter: crashingAdapter,
    jevJudge: noopJev,
  });

  await assert.rejects(
    () => crashingRunner.startRun({
      runId: 'run-crash-1',
      repoRoot,
      contract,
      worktreesRoot: path.join(stateDir, 'worktrees'),
    }),
    /simulated_process_crash_mid_turn/,
  );

  // After crash: inFlightAttemptId is still set, 1 worker_turn attempt exists with unknown status & missing usage
  const snapAfterCrash = store.getRunSnapshot('run-crash-1')!;
  assert.ok(snapAfterCrash.run.inFlightAttemptId);
  assert.equal(snapAfterCrash.attempts.length, 1);
  assert.equal(snapAfterCrash.attempts[0]!.attemptKind, 'worker_turn');
  assert.equal(snapAfterCrash.attempts[0]!.facts.turnStatus, 'unknown');
  assert.equal(snapAfterCrash.attempts[0]!.facts.turnSettled, false);

  const usageAfterCrash = summarizeRunUsageByRole(snapAfterCrash, store.listDecisionCalls('run-crash-1'));
  assert.equal(usageAfterCrash.worker.calls, 1);
  assert.equal(usageAfterCrash.worker.usageMissingCalls, 1);
  assert.equal(usageAfterCrash.unattributedModelCalls, 0);

  // Host exception must be captured in the invocation finish snapshot (not lost as observedError=null)
  const invsAfterCrash = summarizeRunInvocations(store.listInvocations('run-crash-1'));
  assert.equal(invsAfterCrash.total, 1);
  assert.equal(invsAfterCrash.history[0]!.endRecorded, true);
  assert.equal(invsAfterCrash.history[0]!.haltReason, 'host_exception');
  assert.match(invsAfterCrash.history[0]!.observedError ?? '', /host_exception: simulated_process_crash_mid_turn/);
  assert.equal(invsAfterCrash.history[0]!.settled, false);

  // Resume WITHOUT confirmSettled must block writes (halted_unsettled)
  const resumedWithoutConfirm = await crashingRunner.resumeRun({ runId: 'run-crash-1' });
  assert.equal(resumedWithoutConfirm.status, 'halted_unsettled');

  // Simulate dirty worktree before confirmed resume -> preserved_changes attempt must NOT inflate worker.calls
  await writeFile(path.join(snapAfterCrash.run.worktreePath, 'unrecorded.txt'), 'dirty\n', 'utf8');
  const resumeJev: JevJudge = {
    async judge(): Promise<JevDecision> {
      return { action: 'pause_blocked', reason: 'needs_review' };
    },
  };
  const recoveryRunner = new LoopRunner({
    store,
    adapter: crashingAdapter,
    jevJudge: resumeJev,
  });
  const resumedConfirmed = await recoveryRunner.resumeRun({
    runId: 'run-crash-1',
    confirmSettled: true,
  });
  assert.equal(resumedConfirmed.status, 'paused_blocked');

  const snapAfterRecovery = store.getRunSnapshot('run-crash-1')!;
  const usageAfterRecovery = summarizeRunUsageByRole(snapAfterRecovery, store.listDecisionCalls('run-crash-1'));
  assert.equal(usageAfterRecovery.worker.calls, 1, 'preserved_changes must not be counted as worker call');
  assert.equal(usageAfterRecovery.preservedChangesAttempts, 1);

  // Simulate a gap between Gateway increment and call-row creation -> must surface unattributedModelCalls
  store.incrementModelCall('run-crash-1', null);
  const snapWithGap = store.getRunSnapshot('run-crash-1')!;
  const usageWithGap = summarizeRunUsageByRole(snapWithGap, store.listDecisionCalls('run-crash-1'));
  assert.equal(usageWithGap.unattributedModelCalls, 1);
});

test('RunStore real v4 -> v5 migration preserves all rows, marks legacy attempts unclassified without hiding unattributed calls, and represents unterminated invocations with endRecorded=false', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'relay-v4-mig-'));
  const dbPath = path.join(dir, 'relay.sqlite');
  t.after(() => safeRm(dir));

  const ts = '2026-01-01T00:00:00.000Z';
  const contractJson = JSON.stringify(makeContract());

  // Construct a genuine v4 SQLite schema (NO v5 columns, NO run_invocations table, PRAGMA user_version = 4)
  const v4Db = new DatabaseSync(dbPath);
  v4Db.exec(`
    CREATE TABLE runs (
      run_id TEXT PRIMARY KEY, repo_root TEXT NOT NULL, contract_dir TEXT,
      contract_json TEXT, target_branch TEXT, worktree_path TEXT NOT NULL,
      run_branch TEXT NOT NULL, start_baseline_sha TEXT NOT NULL,
      verified_checkpoint_sha TEXT, final_commit_sha TEXT,
      landed INTEGER NOT NULL DEFAULT 0, land_reason TEXT,
      execution_phase TEXT NOT NULL DEFAULT 'slice_execution', in_flight_attempt_id TEXT,
      needs_jev_on_resume INTEGER NOT NULL DEFAULT 0, last_jev_report_json TEXT,
      total_model_calls INTEGER NOT NULL DEFAULT 0, agent TEXT NOT NULL DEFAULT 'codex',
      model TEXT, effort TEXT, active_slice_id TEXT, active_thread_id TEXT,
      status TEXT NOT NULL, halt_reason TEXT, pending_prompt TEXT,
      pending_question_id TEXT, conditional_notes_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      request_text TEXT, request_source TEXT, draft_contract_json TEXT,
      role_models_json TEXT, pending_advisor_question TEXT, pending_advisor_parent_call_id TEXT
    );
    CREATE TABLE slices (
      run_id TEXT NOT NULL, slice_id TEXT NOT NULL, sequence INTEGER NOT NULL,
      title TEXT NOT NULL, independent_boundary INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL, model_calls INTEGER NOT NULL DEFAULT 0,
      verified_commit_sha TEXT, updated_at TEXT NOT NULL,
      PRIMARY KEY (run_id, slice_id),
      FOREIGN KEY (run_id) REFERENCES runs(run_id) ON DELETE CASCADE
    );
    CREATE TABLE attempts (
      attempt_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, slice_id TEXT NOT NULL,
      attempt_number INTEGER NOT NULL, thread_id TEXT, turn_id TEXT,
      parent_commit_sha TEXT, attempt_commit_sha TEXT,
      turn_status TEXT NOT NULL, turn_settled INTEGER NOT NULL,
      changed_paths_json TEXT NOT NULL DEFAULT '[]',
      mutated_paths_json TEXT NOT NULL DEFAULT '[]',
      usage_json TEXT, execution_error_json TEXT,
      signal_status TEXT NOT NULL, worker_signal_json TEXT, raw_message TEXT,
      restore_action TEXT NOT NULL DEFAULT 'none', restored_to_sha TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY (run_id) REFERENCES runs(run_id) ON DELETE CASCADE
    );
    CREATE TABLE verifications (
      verification_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, slice_id TEXT NOT NULL,
      attempt_id TEXT NOT NULL, phase TEXT NOT NULL, command TEXT NOT NULL,
      exit_code INTEGER, timed_out INTEGER NOT NULL DEFAULT 0,
      process_settled INTEGER NOT NULL DEFAULT 1, duration_ms INTEGER NOT NULL,
      stdout_excerpt TEXT NOT NULL DEFAULT '', stderr_excerpt TEXT NOT NULL DEFAULT '',
      passed INTEGER NOT NULL, created_at TEXT NOT NULL,
      FOREIGN KEY (run_id) REFERENCES runs(run_id) ON DELETE CASCADE
    );
    CREATE TABLE clarification_questions (
      question_id TEXT PRIMARY KEY, run_id TEXT NOT NULL,
      source_attempt_id TEXT, source_call_id TEXT,
      question_text TEXT NOT NULL, answer_text TEXT,
      answered_at TEXT, created_at TEXT NOT NULL,
      FOREIGN KEY (run_id) REFERENCES runs(run_id) ON DELETE CASCADE
    );
    CREATE TABLE decision_calls (
      call_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'jev',
      source_attempt_id TEXT, parent_call_id TEXT, trigger TEXT NOT NULL,
      model TEXT, effort TEXT, decision_json TEXT, error_message TEXT,
      created_at TEXT NOT NULL, report_text TEXT,
      role TEXT NOT NULL DEFAULT 'jev', usage_json TEXT,
      FOREIGN KEY (run_id) REFERENCES runs(run_id) ON DELETE CASCADE
    );
    PRAGMA user_version = 4;
  `);

  // Populate v4 data: total_model_calls = 3 (1 real worker + 1 Jev + 1 unrecorded call),
  // plus 2 legacy attempts (1 worker + 1 preserved-changes) -> must NOT hide the unrecorded call as 0!
  v4Db.prepare(`
    INSERT INTO runs (run_id, repo_root, contract_json, target_branch, worktree_path, run_branch,
      start_baseline_sha, total_model_calls, status, created_at, updated_at)
    VALUES ('legacy-r1', '/repo', ?, 'main', '/wt', 'relay/run/legacy-r1', 'sha0', 3, 'paused_blocked', ?, ?)
  `).run(contractJson, ts, ts);
  v4Db.prepare(`
    INSERT INTO slices (run_id, slice_id, sequence, title, status, model_calls, updated_at)
    VALUES ('legacy-r1', 's1', 1, 'Slice 1', 'active', 2, ?)
  `).run(ts);
  v4Db.prepare(`
    INSERT INTO attempts (attempt_id, run_id, slice_id, attempt_number, thread_id, turn_id,
      parent_commit_sha, attempt_commit_sha, turn_status, turn_settled, signal_status, created_at)
    VALUES
      ('legacy-a1', 'legacy-r1', 's1', 1, 'th-old', 'tu-old', 'sha0', 'sha1', 'completed', 1, 'valid', ?),
      ('legacy-a2', 'legacy-r1', 's1', 2, 'th-old', NULL, 'sha1', 'sha2', 'interrupted', 1, 'missing', ?)
  `).run(ts, ts);
  v4Db.prepare(`
    INSERT INTO verifications (verification_id, run_id, slice_id, attempt_id, phase, command,
      exit_code, duration_ms, stdout_excerpt, stderr_excerpt, passed, created_at)
    VALUES ('legacy-v1', 'legacy-r1', 's1', 'legacy-a1', 'slice', 'npm test', 1, 250, 'out', 'err', 0, ?)
  `).run(ts);
  v4Db.prepare(`
    INSERT INTO decision_calls (call_id, run_id, kind, role, source_attempt_id, trigger, decision_json, created_at)
    VALUES ('legacy-c1', 'legacy-r1', 'jev', 'jev', 'legacy-a1', 'slice_verification_failed', '{"action":"ask_user","question":"Proceed?"}', ?)
  `).run(ts);
  v4Db.prepare(`
    INSERT INTO clarification_questions (question_id, run_id, source_attempt_id, source_call_id,
      question_text, answer_text, answered_at, created_at)
    VALUES ('legacy-q1', 'legacy-r1', 'legacy-a1', 'legacy-c1', 'Proceed?', 'Yes', ?, ?)
  `).run(ts, ts);
  v4Db.close();

  // Open with RunStore -> executes real migrate4to5
  const store1 = new RunStore(dbPath);
  const snap1 = store1.getRunSnapshot('legacy-r1')!;
  const calls1 = store1.listDecisionCalls('legacy-r1');
  const clarifs1 = store1.listClarificationQuestions('legacy-r1');

  assert.equal(snap1.attempts.length, 2);
  assert.equal(snap1.attempts[0]!.attemptKind, 'legacy_unknown');
  assert.equal(snap1.attempts[0]!.invocationId, null);
  assert.equal(snap1.attempts[1]!.attemptKind, 'legacy_unknown');
  assert.equal(snap1.verifications.length, 1);
  assert.equal(snap1.verifications[0]!.stdoutLogPath, null);
  assert.equal(snap1.verifications[0]!.stdoutFileTruncated, false);
  assert.equal(snap1.verifications[0]!.logPersistError, null);
  assert.equal(calls1.length, 1);
  assert.equal(calls1[0]!.invocationId, null);
  assert.equal(clarifs1.length, 1);
  assert.equal(clarifs1[0]!.answerText, 'Yes');

  // Legacy unclassified attempts must NOT be added to attributedCalls to falsely report unattributedModelCalls=0
  const usage1 = summarizeRunUsageByRole(snap1, calls1);
  assert.equal(usage1.legacyUnclassifiedAttempts, 2);
  assert.equal(usage1.worker.calls, 0);
  assert.equal(usage1.jev.calls, 1);
  assert.equal(usage1.unattributedModelCalls, null);
  assert.equal(usage1.unattributedModelCallsMax, 2);

  // Add an unterminated invocation and re-open to verify migration idempotency + endRecorded=false
  store1.startInvocation({
    invocationId: 'inv-killed',
    runId: 'legacy-r1',
    kind: 'resume',
    windowMaxCalls: 40,
  });
  store1.close();

  const rawDb = new DatabaseSync(dbPath);
  const verRow = rawDb.prepare('PRAGMA user_version').get() as Record<string, unknown>;
  const fk = rawDb.prepare('PRAGMA foreign_key_check').all();
  rawDb.close();
  assert.equal(Number(verRow.user_version), 6);
  assert.equal(fk.length, 0);

  // Second open (idempotent)
  const store2 = new RunStore(dbPath);
  t.after(() => store2.close());
  const invs = summarizeRunInvocations(store2.listInvocations('legacy-r1'));
  assert.equal(invs.total, 1);
  assert.equal(invs.unterminatedCount, 1);
  assert.equal(invs.history[0]!.endRecorded, false);
  assert.equal(invs.history[0]!.durationMs, null);
  assert.equal(invs.totalMeasuredDurationMs, null);
  assert.equal(invs.hasIncompleteDuration, true);
});

test('RunStore v5 (without log_persist_error) -> v6 migration upgrades cleanly and supports recording new verifications', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'relay-v5-mig-'));
  const dbPath = path.join(dir, 'relay.sqlite');
  t.after(() => safeRm(dir));

  const ts = '2026-01-01T00:00:00.000Z';
  const contractJson = JSON.stringify(makeContract());

  // Construct an existing v5 DB (PRAGMA user_version = 5, verifications WITHOUT log_persist_error)
  const v5Db = new DatabaseSync(dbPath);
  v5Db.exec(`
    CREATE TABLE runs (
      run_id TEXT PRIMARY KEY, repo_root TEXT NOT NULL, contract_dir TEXT,
      contract_json TEXT, target_branch TEXT, worktree_path TEXT NOT NULL,
      run_branch TEXT NOT NULL, start_baseline_sha TEXT NOT NULL,
      verified_checkpoint_sha TEXT, final_commit_sha TEXT,
      landed INTEGER NOT NULL DEFAULT 0, land_reason TEXT,
      execution_phase TEXT NOT NULL DEFAULT 'slice_execution', in_flight_attempt_id TEXT,
      needs_jev_on_resume INTEGER NOT NULL DEFAULT 0, last_jev_report_json TEXT,
      total_model_calls INTEGER NOT NULL DEFAULT 0, agent TEXT NOT NULL DEFAULT 'codex',
      model TEXT, effort TEXT, active_slice_id TEXT, active_thread_id TEXT,
      status TEXT NOT NULL, halt_reason TEXT, pending_prompt TEXT,
      pending_question_id TEXT, conditional_notes_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      request_text TEXT, request_source TEXT, draft_contract_json TEXT,
      role_models_json TEXT, pending_advisor_question TEXT, pending_advisor_parent_call_id TEXT
    );
    CREATE TABLE slices (
      run_id TEXT NOT NULL, slice_id TEXT NOT NULL, sequence INTEGER NOT NULL,
      title TEXT NOT NULL, independent_boundary INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL, model_calls INTEGER NOT NULL DEFAULT 0,
      verified_commit_sha TEXT, updated_at TEXT NOT NULL,
      PRIMARY KEY (run_id, slice_id),
      FOREIGN KEY (run_id) REFERENCES runs(run_id) ON DELETE CASCADE
    );
    CREATE TABLE attempts (
      attempt_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, slice_id TEXT NOT NULL,
      attempt_number INTEGER NOT NULL, thread_id TEXT, turn_id TEXT,
      parent_commit_sha TEXT, attempt_commit_sha TEXT,
      turn_status TEXT NOT NULL, turn_settled INTEGER NOT NULL,
      changed_paths_json TEXT NOT NULL DEFAULT '[]',
      mutated_paths_json TEXT NOT NULL DEFAULT '[]',
      usage_json TEXT, execution_error_json TEXT,
      signal_status TEXT NOT NULL, worker_signal_json TEXT, raw_message TEXT,
      restore_action TEXT NOT NULL DEFAULT 'none', restored_to_sha TEXT,
      created_at TEXT NOT NULL,
      attempt_kind TEXT NOT NULL DEFAULT 'legacy_unknown',
      invocation_id TEXT, started_at TEXT, ended_at TEXT,
      prompt_chars INTEGER, contract_chars INTEGER, duration_ms INTEGER,
      FOREIGN KEY (run_id) REFERENCES runs(run_id) ON DELETE CASCADE
    );
    CREATE TABLE verifications (
      verification_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, slice_id TEXT NOT NULL,
      attempt_id TEXT NOT NULL, phase TEXT NOT NULL, command TEXT NOT NULL,
      exit_code INTEGER, timed_out INTEGER NOT NULL DEFAULT 0,
      process_settled INTEGER NOT NULL DEFAULT 1, duration_ms INTEGER NOT NULL,
      stdout_excerpt TEXT NOT NULL DEFAULT '', stderr_excerpt TEXT NOT NULL DEFAULT '',
      passed INTEGER NOT NULL, created_at TEXT NOT NULL,
      invocation_id TEXT, command_index INTEGER,
      stdout_log_path TEXT, stderr_log_path TEXT,
      stdout_file_truncated INTEGER NOT NULL DEFAULT 0,
      stderr_file_truncated INTEGER NOT NULL DEFAULT 0,
      FOREIGN KEY (run_id) REFERENCES runs(run_id) ON DELETE CASCADE
    );
    CREATE TABLE clarification_questions (
      question_id TEXT PRIMARY KEY, run_id TEXT NOT NULL,
      source_attempt_id TEXT, source_call_id TEXT,
      question_text TEXT NOT NULL, answer_text TEXT,
      answered_at TEXT, created_at TEXT NOT NULL,
      FOREIGN KEY (run_id) REFERENCES runs(run_id) ON DELETE CASCADE
    );
    CREATE TABLE decision_calls (
      call_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'jev',
      source_attempt_id TEXT, parent_call_id TEXT, trigger TEXT NOT NULL,
      model TEXT, effort TEXT, decision_json TEXT, error_message TEXT,
      created_at TEXT NOT NULL, report_text TEXT,
      role TEXT NOT NULL DEFAULT 'jev', usage_json TEXT,
      invocation_id TEXT, started_at TEXT, ended_at TEXT,
      prompt_chars INTEGER, contract_chars INTEGER, duration_ms INTEGER,
      FOREIGN KEY (run_id) REFERENCES runs(run_id) ON DELETE CASCADE
    );
    CREATE TABLE run_invocations (
      invocation_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, kind TEXT NOT NULL,
      started_at TEXT NOT NULL, ended_at TEXT, duration_ms INTEGER,
      window_calls_used INTEGER, window_max_calls INTEGER,
      end_phase TEXT, end_status TEXT, halt_reason TEXT,
      observed_error TEXT, model_blocked_reason TEXT, settled INTEGER,
      FOREIGN KEY (run_id) REFERENCES runs(run_id) ON DELETE CASCADE
    );
    PRAGMA user_version = 5;
  `);

  v5Db.prepare(`
    INSERT INTO runs (run_id, repo_root, contract_json, target_branch, worktree_path, run_branch,
      start_baseline_sha, total_model_calls, status, created_at, updated_at)
    VALUES ('v5-r1', '/repo', ?, 'main', '/wt', 'relay/run/v5-r1', 'sha0', 1, 'running', ?, ?)
  `).run(contractJson, ts, ts);
  v5Db.prepare(`
    INSERT INTO verifications (verification_id, run_id, slice_id, attempt_id, phase, command,
      exit_code, duration_ms, stdout_excerpt, stderr_excerpt, passed, created_at, command_index)
    VALUES ('v5-ver-1', 'v5-r1', 's1', 'a1', 'slice', 'npm test', 0, 100, 'ok', '', 1, ?, 0)
  `).run(ts);
  v5Db.close();

  // Open existing v5 DB -> migrates to v6 and allows inserting new verification with logPersistError
  const store1 = new RunStore(dbPath);
  store1.recordVerifications([
    {
      verificationId: 'v6-ver-2',
      runId: 'v5-r1',
      sliceId: 's1',
      attemptId: 'a2',
      invocationId: 'inv-2',
      commandIndex: 0,
      phase: 'slice',
      command: 'npm test',
      exitCode: 1,
      timedOut: false,
      processSettled: true,
      durationMs: 120,
      stdoutExcerpt: 'FAIL',
      stderrExcerpt: '',
      stdoutLogPath: null,
      stderrLogPath: null,
      stdoutFileTruncated: false,
      stderrFileTruncated: false,
      logPersistError: 'stdout: EACCES',
      passed: false,
    },
  ]);
  store1.close();

  const rawDb = new DatabaseSync(dbPath);
  const verRow = rawDb.prepare('PRAGMA user_version').get() as Record<string, unknown>;
  const fk = rawDb.prepare('PRAGMA foreign_key_check').all();
  rawDb.close();
  assert.equal(Number(verRow.user_version), 6);
  assert.equal(fk.length, 0);

  // Re-open idempotently and verify both old v5 and new v6 verification rows
  const store2 = new RunStore(dbPath);
  t.after(() => store2.close());
  const snap = store2.getRunSnapshot('v5-r1')!;
  assert.equal(snap.verifications.length, 2);
  assert.equal(snap.verifications[0]!.verificationId, 'v5-ver-1');
  assert.equal(snap.verifications[0]!.logPersistError, null);
  assert.equal(snap.verifications[1]!.verificationId, 'v6-ver-2');
  assert.equal(snap.verifications[1]!.logPersistError, 'stdout: EACCES');
});
