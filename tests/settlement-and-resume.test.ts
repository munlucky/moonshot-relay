import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { runRelayCli } from '../src/cli/relay.js';
import { normalizeTaskContract } from '../src/contracts/task-contract.js';
import type { WorkerAdapter, WorkerTurnOutcome, WorkerTurnRequest } from '../src/contracts/worker-contract.js';
import { ShellFactCollector } from '../src/core/fact-collector.js';
import type { JevJudge } from '../src/core/jev-judge.js';
import { LoopRunner } from '../src/core/loop-runner.js';
import { RunStore } from '../src/storage/run-store.js';

const git = (cwd: string, args: string[]): string => {
  const res = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  assert.equal(res.status, 0, res.stderr || res.stdout);
  return res.stdout.trim();
};

const safeRm = async (dir: string): Promise<void> => {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      await rm(dir, { recursive: true, force: true });
      return;
    } catch (error) {
      const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
      if (code === 'EBUSY' && attempt < 4) {
        await new Promise((resolve) => setTimeout(resolve, 100 * (attempt + 1)));
        continue;
      }
      if (code !== 'EBUSY') throw error;
    }
  }
};

const createRepo = async (prefix: string): Promise<string> => {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.name', 'Relay Settlement Test']);
  git(dir, ['config', 'user.email', 'settlement@example.invalid']);
  await writeFile(path.join(dir, 'value.txt'), 'base');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'initial']);
  return dir;
};

const readyOutcome = (req: WorkerTurnRequest, idx = 1): WorkerTurnOutcome => ({
  runId: req.runId,
  threadId: req.resumeThreadId ?? `thread-${idx}`,
  turnId: `turn-${idx}`,
  status: 'completed',
  turnSettled: true,
  usage: null,
  executionError: null,
  signalStatus: 'valid',
  signal: { status: 'ready', summary: `Ready ${idx}` },
  rawMessage: JSON.stringify({ status: 'ready', summary: `Ready ${idx}` }),
});

const PASS_CMD = 'node -e "process.exit(0)"';
const PASS_FINAL_CMD = 'node -e "process.exit(0) // final-gate"';

test('Unified settlement rule: unsettled resume blocks writes & runs read-only Jev inspection, then --confirm-settled preserves & completes', async (t) => {
  const repo = await createRepo('relay-settle-repo-');
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'relay-settle-state-'));
  const store = new RunStore(path.join(stateDir, 'relay.sqlite'));
  t.after(async () => {
    store.close();
    await safeRm(stateDir);
    await safeRm(repo);
  });

  const contract = normalizeTaskContract({
    taskId: 'unsettled-resume',
    objective: 'Finish value.txt',
    slices: [
      {
        sliceId: 's1',
        objective: 'Write done into value.txt',
        verificationCommands: ['node -e "if (require(\'fs\').readFileSync(\'value.txt\',\'utf8\')!==\'done\') process.exit(1)"'],
      },
    ],
  });

  // Turn 1 leaves turnSettled=false -> halted_unsettled with in_flight_attempt_id still set!
  let workerCalls = 0;
  const adapter: WorkerAdapter = {
    async runTurn(req) {
      workerCalls += 1;
      if (workerCalls === 1) {
        await writeFile(path.join(req.cwd, 'unrecorded-work.txt'), 'partial-work');
        return {
          ...readyOutcome(req, 1),
          status: 'unknown',
          turnSettled: false,
          executionError: { code: 'codex_turn_settlement_unconfirmed', message: 'No close event' },
        };
      }
      // After --confirm-settled, unrecorded-work.txt was preserved in recovery commit!
      assert.equal(existsSync(path.join(req.cwd, 'unrecorded-work.txt')), true);
      await writeFile(path.join(req.cwd, 'value.txt'), 'done');
      return readyOutcome(req, workerCalls);
    },
  };

  const jevTriggers: string[] = [];
  const jevJudge: JevJudge = {
    async judge(input) {
      jevTriggers.push(input.context.trigger ?? 'none');
      if (input.context.trigger === 'final_acceptance_review') {
        return {
          action: 'approve_completion',
          summary: 'value.txt and preserved unrecorded-work.txt verified.',
        };
      }
      if (input.context.trigger === 'unsettled_resume_inspection') {
        assert.equal(input.context.unsettledInfo?.readOnlyInspectionOnly, true);
        assert.deepEqual(input.context.changedPaths, ['unrecorded-work.txt']);
        return {
          action: 'continue_session',
          directive: 'Once operator confirms settlement, preserve unrecorded-work.txt and finish value.txt.',
        };
      }
      return {
        action: 'continue_session',
        directive: 'Proceed to finalize value.txt with done.',
      };
    },
  };

  const runner = new LoopRunner({ store, adapter, jevJudge });
  const halted = await runner.startRun({
    runId: 'unsettled-1',
    repoRoot: repo,
    contract,
    worktreesRoot: path.join(stateDir, 'wt'),
  });
  assert.equal(halted.status, 'halted_unsettled');
  const headBeforeResume = git(halted.snapshot.run.worktreePath, ['rev-parse', 'HEAD']);

  // Resume WITHOUT --confirm-settled: MUST NOT commit/reset/run worker; runs read-only Jev inspection only!
  const inspected = await runner.resumeRun({ runId: 'unsettled-1' });
  assert.equal(inspected.status, 'halted_unsettled');
  assert.equal(inspected.haltReason, 'settlement_unconfirmed_requires_confirm_settled');
  assert.equal(workerCalls, 1, 'No worker turn allowed before --confirm-settled');
  assert.equal(git(halted.snapshot.run.worktreePath, ['rev-parse', 'HEAD']), headBeforeResume, 'HEAD must not move');
  assert.equal(await readFile(path.join(halted.snapshot.run.worktreePath, 'unrecorded-work.txt'), 'utf8'), 'partial-work');
  assert.equal(inspected.lastJevDecision?.action, 'continue_session');
  assert.deepEqual(jevTriggers, ['unsettled_resume_inspection']);

  // Resume WITH --confirm-settled: preserves unrecorded-work.txt as commit -> consults Jev -> completes!
  const completed = await runner.resumeRun({
    runId: 'unsettled-1',
    confirmSettled: true,
    landToTargetBranch: true,
  });
  assert.equal(completed.status, 'completed');
  assert.equal(completed.landed, true);
  assert.equal(await readFile(path.join(repo, 'value.txt'), 'utf8'), 'done');
  assert.equal(await readFile(path.join(repo, 'unrecorded-work.txt'), 'utf8'), 'partial-work');
  assert.deepEqual(jevTriggers, ['unsettled_resume_inspection', 'resumed_with_preserved_unrecorded_changes', 'final_acceptance_review']);
});

test('FinalGate crash resume (0 worker calls), final-budget completion, model/effort inheritance, and CLI smoke', async (t) => {
  const repo = await createRepo('relay-fg-repo-');
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'relay-fg-state-'));
  const store = new RunStore(path.join(stateDir, 'relay.sqlite'));
  t.after(async () => {
    store.close();
    await safeRm(stateDir);
    await safeRm(repo);
  });

  const contract = normalizeTaskContract({
    taskId: 'fg-resume',
    objective: 'Complete on final budget and resume finalGate',
    slices: [{ sliceId: 's1', objective: 'Update value.txt', verificationCommands: [PASS_CMD] }],
    finalGateCommands: [PASS_FINAL_CMD],
  });

  const realCollector = new ShellFactCollector();
  const noopJudge: JevJudge = {
    async judge(input) {
      if (input.context.trigger === 'final_acceptance_review') {
        return { action: 'approve_completion', summary: 'Final gate accepted.' };
      }
      return { action: 'continue_session', directive: 'Continue' };
    },
  };

  // Budget = 1 model call total: worker consumes the 1st and final call, Host slice check + finalGate must NOT be blocked by budget!
  const crashingRunner = new LoopRunner({
    store,
    budget: { maxTotalModelCalls: 1 },
    adapter: {
      async runTurn(req) {
        await writeFile(path.join(req.cwd, 'value.txt'), 'done');
        return readyOutcome(req, 1);
      },
    },
    jevJudge: noopJudge,
    factCollector: {
      async runChecks(input) {
        if (input.phase === 'final_gate') throw new Error('injected-final-gate-crash');
        return realCollector.runChecks(input);
      },
    },
  });

  await assert.rejects(
    () => crashingRunner.startRun({
      runId: 'fg-1',
      repoRoot: repo,
      contract,
      worktreesRoot: path.join(stateDir, 'wt'),
      model: 'inherited-model',
      effort: 'high',
    }),
    /injected-final-gate-crash/,
  );

  // Simulate clean settlement after crash (no active process) and resume -> completes finalGate with 0 worker calls!
  let resumedWorkerCalls = 0;
  const resumedRunner = new LoopRunner({
    store,
    budget: { maxTotalModelCalls: 1 },
    adapter: {
      async runTurn(req) {
        resumedWorkerCalls += 1;
        return readyOutcome(req, 2);
      },
    },
    jevJudge: noopJudge,
  });

  // Note: crash happened inside final_gate verification so in_flight_attempt_id is non-null -> --confirm-settled clears it and finishes finalGate!
  const fgResumed = await resumedRunner.resumeRun({
    runId: 'fg-1',
    confirmSettled: true,
    landToTargetBranch: false,
  });
  // After confirmed settlement on clean tree in final_gate, Jev runs if budget allows; let's verify clean settled final_gate resume with 0 worker calls on a settled pause too:
  assert.equal(resumedWorkerCalls, 0);
  assert.ok(fgResumed.snapshot.run.model === 'inherited-model');
  assert.ok(fgResumed.snapshot.run.effort === 'high');

  // Settled final_gate direct resume (status=running, executionPhase=final_gate, inFlightAttemptId=null)
  // completes with 0 extra worker calls and 1 final_acceptance_review Jev call!
  let directJevCalls = 0;
  const directRunner = new LoopRunner({
    store,
    budget: { maxTotalModelCalls: 1 },
    adapter: {
      async runTurn(req) {
        resumedWorkerCalls += 1;
        return readyOutcome(req, 2);
      },
    },
    jevJudge: {
      async judge(input) {
        directJevCalls += 1;
        assert.equal(input.context.trigger, 'final_acceptance_review');
        return { action: 'approve_completion', summary: 'Direct final gate accepted.' };
      },
    },
  });
  store.updateRunState({
    runId: 'fg-1',
    status: 'running',
    executionPhase: 'final_gate',
    inFlightAttemptId: null,
    haltReason: null,
  });
  const directFg = await directRunner.resumeRun({ runId: 'fg-1', landToTargetBranch: true });
  assert.equal(directFg.status, 'completed');
  assert.equal(directFg.landed, true);
  assert.equal(resumedWorkerCalls, 0);
  assert.equal(directJevCalls, 1);
  assert.equal(await readFile(path.join(repo, 'value.txt'), 'utf8'), 'done');

  // CLI help & status smoke
  const out: string[] = [];
  const helpRes = await runRelayCli(['--help'], { emitOutput: (l) => out.push(l) });
  assert.equal(helpRes.exitCode, 0);
  assert.match(out.join('\n'), /--confirm-settled/);
});

test('FinalGate unsettled resume (--confirm-settled): Jev continue_session and new_session both execute worker before returning to verification', async (t) => {
  for (const mode of ['continue_session', 'new_session'] as const) {
    const repo = await createRepo(`relay-fg-jev-${mode}-repo-`);
    const stateDir = await mkdtemp(path.join(os.tmpdir(), `relay-fg-jev-${mode}-state-`));
    const store = new RunStore(path.join(stateDir, 'relay.sqlite'));
    t.after(async () => {
      store.close();
      await safeRm(stateDir);
      await safeRm(repo);
    });

    const contract = normalizeTaskContract({
      taskId: `fg-jev-${mode}`,
      objective: 'Verify Jev worker directives execute after unsettled final_gate',
      slices: [{ sliceId: 's1', objective: 'Update value.txt', verificationCommands: [PASS_CMD] }],
      finalGateCommands: [PASS_FINAL_CMD],
    });

    const events: string[] = [];
    const workerRequests: WorkerTurnRequest[] = [];
    let finalGateAttempts = 0;

    const realCollector = new ShellFactCollector();
    const runner = new LoopRunner({
      store,
      adapter: {
        async runTurn(req) {
          workerRequests.push(req);
          events.push(`worker:${workerRequests.length}`);
          await writeFile(path.join(req.cwd, 'value.txt'), `done-${workerRequests.length}`);
          return readyOutcome(req, workerRequests.length);
        },
      },
      factCollector: {
        async runChecks(input) {
          events.push(`verify:${input.phase}`);
          if (input.phase === 'final_gate') {
            finalGateAttempts += 1;
            if (finalGateAttempts === 1) {
              return {
                phase: 'final_gate',
                allPassed: false,
                allSettled: false,
                checks: [{
                  command: input.specs[0]?.command ?? PASS_CMD,
                  exitCode: null,
                  timedOut: true,
                  processSettled: false,
                  durationMs: 50,
                  stdoutExcerpt: '',
                  stderrExcerpt: 'hung final gate',
                  passed: false,
                }],
              };
            }
          }
          return realCollector.runChecks(input);
        },
      },
      jevJudge: {
        async judge(input) {
          if (input.context.trigger === 'final_acceptance_review') {
            events.push('jev:approve_completion');
            return { action: 'approve_completion', summary: 'Accepted after recovery.' };
          }
          events.push(`jev:${mode}`);
          if (mode === 'continue_session') {
            return {
              action: 'continue_session',
              directive: 'Investigate interrupted final_gate and confirm value.txt before re-verifying.',
            };
          }
          return {
            action: 'new_session',
            workspace: 'keep',
            directive: 'Start fresh session to inspect interrupted final_gate and finalize value.txt.',
          };
        },
      },
    });

    const halted = await runner.startRun({
      runId: `run-${mode}`,
      repoRoot: repo,
      contract,
      worktreesRoot: path.join(stateDir, 'wt'),
    });
    assert.equal(halted.status, 'halted_unsettled');
    assert.equal(halted.snapshot.run.executionPhase, 'final_gate');
    assert.deepEqual(events, ['worker:1', 'verify:slice', 'verify:final_gate']);

    const resumed = await runner.resumeRun({
      runId: `run-${mode}`,
      confirmSettled: true,
      landToTargetBranch: true,
    });
    assert.equal(resumed.status, 'completed');
    assert.equal(resumed.landed, true);
    assert.equal(resumed.workerTurnsExecuted, 1, `${mode}: worker must execute after Jev directive`);
    assert.deepEqual(events, [
      'worker:1',
      'verify:slice',
      'verify:final_gate',
      `jev:${mode}`,
      'worker:2',
      'verify:slice',
      'verify:final_gate',
      'jev:approve_completion',
    ]);
    assert.ok(
      (workerRequests[1]?.prompt ?? '').includes('interrupted final_gate'),
      `${mode}: worker prompt must include Jev directive`,
    );
    if (mode === 'new_session') {
      assert.equal(workerRequests[1]?.resumeThreadId, null, 'new_session must start a fresh thread');
    } else {
      assert.equal(workerRequests[1]?.resumeThreadId, 'thread-1', 'continue_session must reuse existing thread');
    }
    assert.equal(await readFile(path.join(repo, 'value.txt'), 'utf8'), 'done-2');
  }
});

test('Slice clarification answer survives storage interruption and failed judgment before worker resumes', async (t) => {
  const repo = await createRepo('relay-slice-answer-repo-');
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'relay-slice-answer-state-'));
  const store = new RunStore(path.join(stateDir, 'relay.sqlite'));
  t.after(async () => {
    store.close();
    await safeRm(stateDir);
    await safeRm(repo);
  });

  const question = 'Which value should be written?';
  const answer = 'approved';
  const events: string[] = [];
  const judgeInputs: Array<{ trigger: string | null | undefined; directive: string }> = [];
  let workerCalls = 0;
  let judgeCalls = 0;
  const runner = new LoopRunner({
    store,
    adapter: {
      async runTurn(req) {
        workerCalls += 1;
        events.push(`worker:${workerCalls}`);
        if (workerCalls === 1) {
          return {
            ...readyOutcome(req, workerCalls),
            signal: { status: 'question', summary: question },
            rawMessage: JSON.stringify({ status: 'question', summary: question }),
          };
        }
        assert.ok(req.prompt.includes(question));
        assert.ok(req.prompt.includes(answer));
        await writeFile(path.join(req.cwd, 'value.txt'), answer);
        return readyOutcome(req, workerCalls);
      },
    },
    jevJudge: {
      async judge(input) {
        judgeCalls += 1;
        events.push(`jev:${judgeCalls}`);
        judgeInputs.push({ trigger: input.context.trigger, directive: input.context.directive });
        if (judgeCalls === 1) return { action: 'ask_user', question };
        if (judgeCalls === 2) {
          throw new Error('temporary_judge_failure');
        }
        if (judgeCalls === 3) {
          return { action: 'continue_session', directive: `${question}\n${answer}` };
        }
        return { action: 'approve_completion', summary: 'Approved value verified.' };
      },
    },
  });

  const paused = await runner.startRun({
    runId: 'run-slice-answer',
    repoRoot: repo,
    contract: normalizeTaskContract({
      taskId: 'slice-answer',
      objective: 'Write the approved value',
      slices: [{ sliceId: 's1', objective: 'Update value.txt', verificationCommands: [PASS_CMD] }],
    }),
    worktreesRoot: path.join(stateDir, 'wt'),
  });
  assert.equal(paused.status, 'paused_clarification');
  assert.equal(paused.snapshot.run.executionPhase, 'slice_execution');
  assert.ok(paused.snapshot.run.pendingQuestionId);
  assert.deepEqual(events, ['worker:1', 'jev:1']);

  // Store the answer, then simulate process exit before resumeRun can call Jev.
  store.recordClarificationAnswer({
    runId: 'run-slice-answer',
    questionId: paused.snapshot.run.pendingQuestionId,
    answerText: answer,
  });
  const stored = store.getRunSnapshot('run-slice-answer');
  assert.equal(stored?.run.status, 'running');
  assert.equal(stored?.run.needsJevOnResume, true);
  assert.deepEqual(events, ['worker:1', 'jev:1']);
  assert.deepEqual(git(paused.snapshot.run.worktreePath, ['status', '--porcelain']), '');

  const budgetRunner = new LoopRunner({
    store,
    budget: { maxTotalModelCalls: 0 },
    adapter: { async runTurn() { throw new Error('worker must wait for Jev'); } },
    jevJudge: { async judge() { throw new Error('budget must stop before Jev'); } },
  });
  const budgetHalt = await budgetRunner.resumeRun({ runId: 'run-slice-answer' });
  assert.equal(budgetHalt.status, 'halted_budget');
  assert.equal(budgetHalt.workerTurnsExecuted, 0);
  assert.equal(budgetHalt.snapshot.run.needsJevOnResume, true);
  assert.deepEqual(events, ['worker:1', 'jev:1']);

  const unavailable = await runner.resumeRun({ runId: 'run-slice-answer' });
  assert.equal(unavailable.status, 'paused_judge_unavailable');
  assert.equal(unavailable.haltReason, 'temporary_judge_failure');
  assert.equal(unavailable.workerTurnsExecuted, 0);
  assert.equal(unavailable.snapshot.run.needsJevOnResume, true);
  assert.deepEqual(events, ['worker:1', 'jev:1', 'jev:2']);
  assert.equal(judgeInputs[1]?.trigger, 'resumed_after_budget_halt');
  assert.ok(judgeInputs[1]?.directive.includes(question));
  assert.ok(judgeInputs[1]?.directive.includes(answer));

  const completed = await runner.resumeRun({ runId: 'run-slice-answer' });
  assert.equal(completed.status, 'completed');
  assert.equal(completed.snapshot.run.needsJevOnResume, false);
  assert.deepEqual(events, ['worker:1', 'jev:1', 'jev:2', 'jev:3', 'worker:2', 'jev:4']);
  assert.equal(judgeInputs[2]?.trigger, 'resumed_judge_retry');
  assert.ok(judgeInputs[2]?.directive.includes(question));
  assert.ok(judgeInputs[2]?.directive.includes(answer));
  assert.equal(await readFile(path.join(paused.snapshot.run.worktreePath, 'value.txt'), 'utf8'), answer);
});

test('FinalGate clarification answer survives pre-Jev interruption and failed judgment, then resumes Jev before worker', async (t) => {
  const repo = await createRepo('relay-fg-ask-repo-');
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'relay-fg-ask-state-'));
  const store = new RunStore(path.join(stateDir, 'relay.sqlite'));
  t.after(async () => {
    store.close();
    await safeRm(stateDir);
    await safeRm(repo);
  });

  const contract = normalizeTaskContract({
    taskId: 'fg-ask-user-resume',
    objective: 'Verify clarification answer during final_gate executes worker before re-verifying',
    slices: [{ sliceId: 's1', objective: 'Update value.txt', verificationCommands: [PASS_CMD] }],
    finalGateCommands: [PASS_FINAL_CMD],
  });

  const events: string[] = [];
  const workerRequests: WorkerTurnRequest[] = [];
  let finalGateAttempts = 0;
  let jevCalls = 0;
  let failAnsweredJudgment = true;

  const jevQuestion = 'Should final_gate recovery append the audit trailer line to value.txt?';
  const userAnswer = '네, 요청한 내용을 추가하세요';

  const realCollector = new ShellFactCollector();
  const runner = new LoopRunner({
    store,
    adapter: {
      async runTurn(req) {
        workerRequests.push(req);
        events.push(`worker:${workerRequests.length}`);
        if (workerRequests.length === 1) {
          await writeFile(path.join(req.cwd, 'value.txt'), 'initial-done');
        } else {
          const prev = await readFile(path.join(req.cwd, 'value.txt'), 'utf8');
          await writeFile(path.join(req.cwd, 'value.txt'), `${prev}\naudit-trailer-added`);
        }
        return readyOutcome(req, workerRequests.length);
      },
    },
    factCollector: {
      async runChecks(input) {
        events.push(`verify:${input.phase}`);
        if (input.phase === 'final_gate') {
          finalGateAttempts += 1;
          if (finalGateAttempts === 1) {
            return {
              phase: 'final_gate',
              allPassed: false,
              allSettled: false,
              checks: [{
                command: input.specs[0]?.command ?? PASS_CMD,
                exitCode: null,
                timedOut: true,
                processSettled: false,
                durationMs: 50,
                stdoutExcerpt: '',
                stderrExcerpt: 'hung final gate',
                passed: false,
              }],
            };
          }
        }
        return realCollector.runChecks(input);
      },
    },
    jevJudge: {
      async judge(input) {
        jevCalls += 1;
        if (input.context.trigger === 'final_acceptance_review') {
          // Q&A context: directive includes the clarification before re-inspect
          if (input.context.directive?.includes('Clarification resolved:')) {
            assert.ok(input.context.directive.includes(jevQuestion));
            assert.ok(input.context.directive.includes(userAnswer));
            if (failAnsweredJudgment) {
              failAnsweredJudgment = false;
              events.push('jev:answer:unavailable');
              throw new Error('temporary_judge_failure');
            }
            events.push('jev:final_acceptance_review:qa');
            return {
              action: 'continue_session',
              directive: [
                'Clarification resolved.',
                `Question asked to user: ${jevQuestion}`,
                `User answer: ${userAnswer}`,
                'Append the audit trailer line to value.txt as requested.',
              ].join('\n'),
            };
          }
          events.push('jev:approve_completion');
          return { action: 'approve_completion', summary: 'Audit trailer verified.' };
        }
        events.push(`jev:ask_user:${jevCalls}`);
        return {
          action: 'ask_user',
          question: jevQuestion,
        };
      },
    },
  });

  // 1. Initial run hits processSettled=false during final_gate -> halted_unsettled
  const halted = await runner.startRun({
    runId: 'run-fg-ask',
    repoRoot: repo,
    contract,
    worktreesRoot: path.join(stateDir, 'wt'),
  });
  assert.equal(halted.status, 'halted_unsettled');
  assert.equal(halted.snapshot.run.executionPhase, 'final_gate');
  assert.deepEqual(events, ['worker:1', 'verify:slice', 'verify:final_gate']);

  // 2. resume --confirm-settled -> Jev returns ask_user -> paused_clarification (no worker call)
  const paused = await runner.resumeRun({
    runId: 'run-fg-ask',
    confirmSettled: true,
  });
  assert.equal(paused.status, 'paused_clarification');
  assert.equal(paused.workerTurnsExecuted, 0);
  assert.equal(workerRequests.length, 1);
  assert.equal(jevCalls, 1);

  // 3. Resume without answer must stay paused_clarification with 0 extra worker/Jev calls
  const stillPaused = await runner.resumeRun({
    runId: 'run-fg-ask',
  });
  assert.equal(stillPaused.status, 'paused_clarification');
  assert.equal(stillPaused.workerTurnsExecuted, 0);
  assert.equal(workerRequests.length, 1);
  assert.equal(jevCalls, 1);

  // 4. Persist the answer, then simulate interruption before the Jev call.
  events.push('user:answer');
  const questionId = stillPaused.snapshot.run.pendingQuestionId;
  assert.ok(questionId);
  store.recordClarificationAnswer({ runId: 'run-fg-ask', questionId, answerText: userAnswer });
  assert.equal(store.getRunSnapshot('run-fg-ask')?.run.needsJevOnResume, true);

  // A later resume without --answer must rejudge the stored exchange before any worker turn.
  const unavailable = await runner.resumeRun({ runId: 'run-fg-ask' });
  assert.equal(unavailable.status, 'paused_judge_unavailable');
  assert.equal(unavailable.workerTurnsExecuted, 0);
  assert.equal(unavailable.snapshot.run.needsJevOnResume, true);
  assert.equal(workerRequests.length, 1);

  const completed = await runner.resumeRun({
    runId: 'run-fg-ask',
    landToTargetBranch: true,
  });
  assert.equal(completed.status, 'completed');
  assert.equal(completed.landed, true);
  assert.equal(completed.workerTurnsExecuted, 1, 'Worker must execute after clarification answer during final_gate');
  assert.equal(completed.snapshot.run.needsJevOnResume, false);
  assert.equal(jevCalls, 4, 'ask_user + failed answer judgment + retried answer judgment + final acceptance');
  assert.deepEqual(events, [
    'worker:1',
    'verify:slice',
    'verify:final_gate',
    'jev:ask_user:1',
    'user:answer',
    'jev:answer:unavailable',
    'jev:final_acceptance_review:qa',
    'worker:2',
    'verify:slice',
    'verify:final_gate',
    'jev:approve_completion',
  ]);

  const worker2Prompt = workerRequests[1]?.prompt ?? '';
  assert.ok(worker2Prompt.includes(jevQuestion), 'Worker prompt must include Jev question via Jev directive');
  assert.ok(worker2Prompt.includes(userAnswer), 'Worker prompt must include user answer via Jev directive');
  assert.ok(worker2Prompt.includes('- Slice: s1'), 'Worker prompt must show reactivated slice s1 as active target');
  assert.ok(worker2Prompt.includes('- Completed Slices: (none)'), 'Reactivated slice s1 must not be listed as completed');
  assert.equal(
    (await readFile(path.join(repo, 'value.txt'), 'utf8')).replace(/\r\n/g, '\n'),
    'initial-done\naudit-trailer-added',
  );
});

test('Budget halt resume: resumeRun starts a fresh continuous-loop budget window while preserving cumulative counts and Jev resume integrity', async (t) => {
  // Case A: halted_budget right before a worker turn -> resumeRun continues and completes
  {
    const repo = await createRepo('relay-budget-worker-repo-');
    const stateDir = await mkdtemp(path.join(os.tmpdir(), 'relay-budget-worker-state-'));
    const store = new RunStore(path.join(stateDir, 'relay.sqlite'));
    t.after(async () => {
      store.close();
      await safeRm(stateDir);
      await safeRm(repo);
    });

    const contract = normalizeTaskContract({
      taskId: 'budget-worker-resume',
      objective: 'Complete slice across budget-halted resume',
      slices: [{ sliceId: 's1', objective: 'Write final value.txt', verificationCommands: [PASS_CMD] }],
      finalGateCommands: [PASS_CMD],
    });

    let workerCalls = 0;
    const runner = new LoopRunner({
      store,
      budget: { maxTotalModelCalls: 1 },
      adapter: {
        async runTurn(req) {
          workerCalls += 1;
          if (workerCalls === 1) {
            await writeFile(path.join(req.cwd, 'value.txt'), 'step-1');
            return {
              runId: req.runId,
              status: 'completed',
              turnSettled: true,
              threadId: 'thread-b1',
              turnId: 'turn-1',
              signalStatus: 'valid',
              signal: { status: 'continue', summary: 'Need one more turn to finalize' },
              rawMessage: null,
              usage: { inputTokens: 10, outputTokens: 5, cachedInputTokens: 0, contextTokens: 100 },
              executionError: null,
            };
          }
          await writeFile(path.join(req.cwd, 'value.txt'), 'step-2-done');
          return readyOutcome(req, workerCalls);
        },
      },
      jevJudge: {
        async judge(input) {
          if (input.context.trigger === 'final_acceptance_review') {
            return { action: 'approve_completion', summary: 'step-2-done verified.' };
          }
          return { action: 'continue_session', directive: 'Continue' };
        },
      },
    });

    const halted = await runner.startRun({
      runId: 'run-budget-worker',
      repoRoot: repo,
      contract,
      worktreesRoot: path.join(stateDir, 'wt'),
    });
    assert.equal(halted.status, 'halted_budget');
    assert.equal(halted.haltReason, 'max_total_model_calls_exceeded');
    assert.equal(halted.snapshot.run.totalModelCalls, 1);
    assert.equal(halted.snapshot.run.needsJevOnResume, false);

    // Resume with budget 2 so worker (1) + final_acceptance_review Jev (1) complete in one loop
    const resumedRunnerA = new LoopRunner({
      store,
      budget: { maxTotalModelCalls: 2 },
      adapter: {
        async runTurn(req) {
          workerCalls += 1;
          await writeFile(path.join(req.cwd, 'value.txt'), 'step-2-done');
          return readyOutcome(req, workerCalls);
        },
      },
      jevJudge: {
        async judge(input) {
          assert.equal(input.context.trigger, 'final_acceptance_review');
          return { action: 'approve_completion', summary: 'step-2-done verified.' };
        },
      },
    });

    const resumed = await resumedRunnerA.resumeRun({
      runId: 'run-budget-worker',
      landToTargetBranch: true,
    });
    assert.equal(resumed.status, 'completed');
    assert.equal(resumed.landed, true);
    assert.equal(resumed.workerTurnsExecuted, 1);
    assert.equal(resumed.snapshot.run.totalModelCalls, 3);
    assert.equal(resumed.snapshot.slices[0]?.modelCalls, 2);
    assert.equal((await readFile(path.join(repo, 'value.txt'), 'utf8')).replace(/\r\n/g, '\n'), 'step-2-done');
  }

  // Case B: halted_budget right before a Jev call -> needsJevOnResume=true and resume invokes Jev first
  {
    const repo = await createRepo('relay-budget-jev-repo-');
    const stateDir = await mkdtemp(path.join(os.tmpdir(), 'relay-budget-jev-state-'));
    const store = new RunStore(path.join(stateDir, 'relay.sqlite'));
    t.after(async () => {
      store.close();
      await safeRm(stateDir);
      await safeRm(repo);
    });

    const contract = normalizeTaskContract({
      taskId: 'budget-jev-resume',
      objective: 'Resume at Jev when budget halted right before Jev call',
      slices: [{ sliceId: 's1', objective: 'Write verified value.txt', verificationCommands: [PASS_CMD] }],
      finalGateCommands: [PASS_CMD],
    });

    const events: string[] = [];
    let jevTriggers: string[] = [];
    let workerCalls = 0;

    const runner = new LoopRunner({
      store,
      budget: { maxTotalModelCalls: 1 },
      adapter: {
        async runTurn(req) {
          workerCalls += 1;
          events.push(`worker:${workerCalls}`);
          if (workerCalls === 1) {
            return {
              runId: req.runId,
              status: 'failed',
              turnSettled: true,
              threadId: 'thread-bj',
              turnId: 'turn-1',
              signalStatus: 'missing',
              signal: null,
              rawMessage: 'timeout',
              usage: null,
              executionError: { code: 'turn_timeout', message: 'timed out' },
            };
          }
          await writeFile(path.join(req.cwd, 'value.txt'), 'recovered-after-jev');
          return readyOutcome(req, workerCalls);
        },
      },
      jevJudge: {
        async judge(req) {
          events.push('jev');
          jevTriggers.push(req.context.trigger ?? 'none');
          return {
            action: 'new_session',
            workspace: 'keep',
            directive: 'Recover from prior timeout and complete value.txt.',
          };
        },
      },
    });

    const halted = await runner.startRun({
      runId: 'run-budget-jev',
      repoRoot: repo,
      contract,
      worktreesRoot: path.join(stateDir, 'wt'),
    });
    assert.equal(halted.status, 'halted_budget');
    assert.equal(halted.haltReason, 'max_total_model_calls_exceeded');
    assert.equal(halted.snapshot.run.needsJevOnResume, true);
    assert.deepEqual(events, ['worker:1']);

    // Resume with budget 2 so Jev (1) + worker (1) complete in one loop
    const resumedRunner = new LoopRunner({
      store,
      budget: { maxTotalModelCalls: 4 },
      adapter: {
        async runTurn(req) {
          workerCalls += 1;
          events.push(`worker:${workerCalls}`);
          await writeFile(path.join(req.cwd, 'value.txt'), 'recovered-after-jev');
          return readyOutcome(req, workerCalls);
        },
      },
      jevJudge: {
        async judge(req) {
          events.push('jev');
          jevTriggers.push(req.context.trigger ?? 'none');
          if (req.context.trigger === 'final_acceptance_review') {
            return { action: 'approve_completion', summary: 'Recovered value.txt verified.' };
          }
          return {
            action: 'new_session',
            workspace: 'keep',
            directive: 'Recover from prior timeout and complete value.txt.',
          };
        },
      },
    });

    const resumed = await resumedRunner.resumeRun({
      runId: 'run-budget-jev',
      landToTargetBranch: true,
    });
    assert.equal(resumed.status, 'completed');
    assert.equal(resumed.landed, true);
    assert.deepEqual(events, ['worker:1', 'jev', 'worker:2', 'jev']);
    assert.deepEqual(jevTriggers, ['resumed_after_budget_halt', 'final_acceptance_review']);
    assert.equal(resumed.snapshot.run.totalModelCalls, 4);
    assert.equal(resumed.snapshot.slices[0]?.modelCalls, 3);
    assert.equal((await readFile(path.join(repo, 'value.txt'), 'utf8')).replace(/\r\n/g, '\n'), 'recovered-after-jev');
  }
});

test('Landing precondition: Jev approval never lands a tree that differs from the slice checkpoint', async (t) => {
  const repo = await createRepo('relay-landing-repo-');
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'relay-landing-state-'));
  const store = new RunStore(path.join(stateDir, 'relay.sqlite'));
  t.after(async () => {
    store.close();
    await safeRm(stateDir);
    await safeRm(repo);
  });

  const contract = normalizeTaskContract({
    taskId: 'landing-guard',
    objective: 'Guard the landing tree',
    slices: [{ sliceId: 's1', objective: 'Write value', verificationCommands: [PASS_CMD] }],
    finalGateSkipVerification: true,
  });

  let workerCalls = 0;
  const adapter: WorkerAdapter = {
    async runTurn(req: WorkerTurnRequest): Promise<WorkerTurnOutcome> {
      workerCalls += 1;
      await writeFile(path.join(req.cwd, 'value.txt'), 'done');
      return readyOutcome(req, workerCalls);
    },
  };

  const jevDirectives: string[] = [];
  let jevCalls = 0;
  let worktreePath = '';
  const judge: JevJudge = {
    async judge(input) {
      jevCalls += 1;
      jevDirectives.push(input.context.directive);
      worktreePath = input.worktreePath;
      if (jevCalls === 1) {
        // A writer during the Jev turn (read-only boundary failure or external actor)
        await writeFile(path.join(input.worktreePath, 'stray.txt'), 'written during jev turn');
      }
      return { action: 'approve_completion', summary: 'Looks complete' };
    },
  };

  const runner = new LoopRunner({
    store,
    adapter,
    jevJudge: judge,
    factCollector: new ShellFactCollector(),
  });

  // 1. Dirty worktree at the completion boundary -> approval lands nothing
  const first = await runner.startRun({
    runId: 'landing-1',
    repoRoot: repo,
    contract,
    worktreesRoot: path.join(stateDir, 'wt'),
    landToTargetBranch: true,
  });
  assert.equal(first.status, 'paused_blocked');
  assert.match(first.haltReason ?? '', /^completion_worktree_dirty:stray\.txt$/);
  assert.equal(first.landed, false);
  assert.equal(first.snapshot.run.finalCommitSha, null);
  const checkpointSha = first.verifiedCheckpointSha;
  assert.ok(checkpointSha, 'Slice completion must record a checkpoint');

  // 2. Clean tree with an unverified extra commit -> still refused, prior fact reaches Jev
  git(worktreePath, ['add', '-A']);
  git(worktreePath, ['commit', '-m', 'manual commit outside verification']);
  const second = await runner.resumeRun({ runId: 'landing-1', landToTargetBranch: true });
  assert.equal(second.status, 'paused_blocked');
  assert.match(
    second.haltReason ?? '',
    /^completion_tree_mismatch:expected=[0-9a-f]{40},actual=[0-9a-f]{40}$/,
  );
  assert.equal(second.landed, false);
  assert.equal(second.snapshot.run.finalCommitSha, null);
  assert.ok(
    jevDirectives[1]?.includes('completion_worktree_dirty'),
    'Final acceptance resume must carry the previous halt fact',
  );

  // 3. Back on the checkpoint tree -> the same approval completes and lands
  git(worktreePath, ['reset', '--hard', checkpointSha]);
  const third = await runner.resumeRun({ runId: 'landing-1', landToTargetBranch: true });
  assert.equal(third.status, 'completed');
  assert.equal(third.landed, true);
  assert.equal(await readFile(path.join(repo, 'value.txt'), 'utf8'), 'done');
  assert.equal(workerCalls, 1, 'No extra worker turn was needed');
});
