import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { loadTaskContractFromDir, normalizeTaskContract } from '../src/contracts/task-contract.js';
import type { WorkerAdapter, WorkerSignal, WorkerTurnOutcome, WorkerTurnRequest } from '../src/contracts/worker-contract.js';
import type { JevDecision, JevJudge, JevJudgeInput } from '../src/core/jev-judge.js';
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

const createTempRepo = async (prefix: string): Promise<string> => {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), prefix));
  git(repoRoot, ['init', '-b', 'main']);
  git(repoRoot, ['config', 'user.name', 'Relay E2E']);
  git(repoRoot, ['config', 'user.email', 'relay-e2e@example.invalid']);
  await mkdir(path.join(repoRoot, 'src'), { recursive: true });
  await writeFile(path.join(repoRoot, 'src', '.gitkeep'), '');
  await writeFile(path.join(repoRoot, 'value.txt'), 'base');
  git(repoRoot, ['add', '.']);
  git(repoRoot, ['commit', '-m', 'initial']);
  return repoRoot;
};

const makeOutcome = (
  req: WorkerTurnRequest,
  turnIndex: number,
  signal: WorkerSignal | null = { status: 'ready', summary: `Ready ${turnIndex}` },
  overrides: Partial<WorkerTurnOutcome> = {},
): WorkerTurnOutcome => ({
  runId: req.runId,
  threadId: req.resumeThreadId ?? `thread-${turnIndex}`,
  turnId: `turn-${turnIndex}`,
  status: 'completed',
  turnSettled: true,
  usage: { inputTokens: 400, cachedInputTokens: 50, outputTokens: 100, contextTokens: 12_000 },
  executionError: null,
  signalStatus: signal ? 'valid' : 'invalid',
  signal,
  rawMessage: signal ? JSON.stringify(signal) : 'Non-JSON worker output',
  ...overrides,
});

test('E2E 1: Jev owns slice transition using contextTokens & independentBoundary, then completes and lands', async (t) => {
  const repoRoot = await createTempRepo('relay-e2e-1-repo-');
  const contractDir = await mkdtemp(path.join(os.tmpdir(), 'relay-e2e-1-contract-'));
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'relay-e2e-1-state-'));
  const store = new RunStore(path.join(stateDir, 'relay.sqlite'));
  t.after(async () => {
    store.close();
    await safeRm(stateDir);
    await safeRm(contractDir);
    await safeRm(repoRoot);
  });

  await writeFile(path.join(contractDir, 'SOT.md'), [
    '## Objective',
    'Implement add and mul helpers',
    '## Acceptance Criteria',
    '- add(2, 3) === 5',
    '- mul(3, 4) === 12',
  ].join('\n'));
  await writeFile(path.join(contractDir, 'ExecPlan.md'), [
    '## Slice 1: slice-add — Add helper',
    '- objective: Create src/add.mjs',
    '- independentBoundary: false',
    '## Slice 2: slice-mul — Multiply helper',
    '- objective: Create src/mul.mjs',
    '- independentBoundary: true',
  ].join('\n'));
  await writeFile(path.join(contractDir, 'verification-contract.yaml'), [
    'taskId: math-v2',
    'slices:',
    '  slice-add:',
    '    commands:',
    '      - node -e "import(\'./src/add.mjs\').then(m => { if (m.add(2,3) !== 5) process.exit(1); })"',
    '  slice-mul:',
    '    independentBoundary: true',
    '    commands:',
    '      - node -e "import(\'./src/mul.mjs\').then(m => { if (m.mul(3,4) !== 12) process.exit(1); })"',
    'finalGate:',
    '  commands:',
    '    - node -e "Promise.all([import(\'./src/add.mjs\'), import(\'./src/mul.mjs\')]).then(([a,m]) => { if (a.add(1,2)!==3 || m.mul(2,5)!==10) process.exit(1); })"',
  ].join('\n'));

  const seenWorkerReqs: WorkerTurnRequest[] = [];
  const archivedThreads: string[] = [];
  const adapter: WorkerAdapter = {
    async runTurn(req) {
      seenWorkerReqs.push(req);
      if (seenWorkerReqs.length === 1) {
        await writeFile(path.join(req.cwd, 'src', 'add.mjs'), 'export const add = (a, b) => a + b;\n');
        return makeOutcome(req, 1);
      }
      await writeFile(path.join(req.cwd, 'src', 'mul.mjs'), 'export const mul = (a, b) => a * b;\n');
      return makeOutcome(req, 2);
    },
    async archiveThread(threadId) {
      archivedThreads.push(threadId);
    },
  };

  const seenJevInputs: JevJudgeInput[] = [];
  const jevJudge: JevJudge = {
    async judge(input) {
      seenJevInputs.push(input);
      if (input.context.trigger === 'final_acceptance_review') {
        return {
          action: 'approve_completion',
          summary: 'add and mul both satisfy SOT acceptance criteria.',
        };
      }
      assert.equal(input.context.trigger, 'slice_transition');
      assert.equal(input.context.contextTokens, 12_000);
      assert.equal(input.context.independentBoundary, true);
      return {
        action: 'new_session',
        workspace: 'keep',
        directive: 'Start fresh session for independent slice-mul',
      };
    },
  };

  const contract = await loadTaskContractFromDir(contractDir);
  const runner = new LoopRunner({ store, adapter, jevJudge });
  const result = await runner.startRun({
    runId: 'e2e-transition',
    repoRoot,
    contract,
    contractDir,
    worktreesRoot: path.join(stateDir, 'wt'),
    landToTargetBranch: true,
  });

  assert.equal(result.status, 'completed');
  assert.equal(result.landed, true);
  assert.equal(seenJevInputs.length, 2);
  assert.equal(seenJevInputs[1]?.context.trigger, 'final_acceptance_review');
  assert.equal(seenWorkerReqs.length, 2);
  assert.equal(seenWorkerReqs[1]?.resumeThreadId, null, 'Jev selected new_session');
  assert.ok(
    (seenWorkerReqs[0]?.prompt ?? '').startsWith('# [Relay] math-v2/slice-add — Implement add and mul helpers'),
    'Worker prompt first line should show task/slice/objective for readable sidebar titles',
  );
  assert.ok(
    (seenWorkerReqs[1]?.prompt ?? '').startsWith('# [Relay] math-v2/slice-mul — Implement add and mul helpers'),
    'Second slice prompt first line should show active slice',
  );
  assert.deepEqual(archivedThreads, ['thread-1', 'thread-2'], 'Replaced and completed worker threads must be archived');
  // 2 worker turns + 1 Jev slice transition + 1 Jev final acceptance review = 4 shared model calls
  assert.equal(result.snapshot.run.totalModelCalls, 4);
  assert.equal(existsSync(path.join(repoRoot, 'src', 'add.mjs')), true);
  assert.equal(existsSync(path.join(repoRoot, 'src', 'mul.mjs')), true);
});

test('E2E 2: Worker question is triaged by Jev first (self-resolved via continue_session, or escalated to ask_user)', async (t) => {
  const repoRoot = await createTempRepo('relay-e2e-2-repo-');
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'relay-e2e-2-state-'));
  const store = new RunStore(path.join(stateDir, 'relay.sqlite'));
  t.after(async () => {
    store.close();
    await safeRm(stateDir);
    await safeRm(repoRoot);
  });

  const contract = normalizeTaskContract({
    taskId: 'question-triage',
    objective: 'Write greeting.txt with hello',
    slices: [
      {
        sliceId: 's1',
        objective: 'Create greeting.txt',
        verificationCommands: ['node -e "if (require(\'fs\').readFileSync(\'greeting.txt\',\'utf8\').trim()!==\'hello\') process.exit(1)"'],
      },
    ],
  });

  let turn = 0;
  const seenPrompts: string[] = [];
  const adapter: WorkerAdapter = {
    async runTurn(req) {
      turn += 1;
      seenPrompts.push(req.prompt);
      if (turn === 1) {
        return makeOutcome(req, turn, { status: 'question', summary: 'Should greeting.txt contain hello?' });
      }
      if (turn === 2) {
        return makeOutcome(req, turn, { status: 'question', summary: 'Which output format should greeting use?' });
      }
      await writeFile(path.join(req.cwd, 'greeting.txt'), 'hello\n');
      return makeOutcome(req, turn, { status: 'ready', summary: 'Wrote greeting.txt' });
    },
  };

  const e2eQuestion = 'Should greeting.txt output plain text instead of JSON?';
  const e2eAnswer = 'Yes';
  let jevCall = 0;
  const jevJudge: JevJudge = {
    async judge(input) {
      jevCall += 1;
      if (input.context.trigger === 'final_acceptance_review') {
        return { action: 'approve_completion', summary: 'greeting.txt verified.' };
      }
      if (input.context.trigger === 'answer_received') {
        return {
          action: 'continue_session',
          directive: [
            'Clarification resolved:',
            `Question asked to user: ${e2eQuestion}`,
            `User answer: ${e2eAnswer}`,
            'Continue implementing greeting.txt with plain text.',
          ].join('\n'),
        };
      }
      assert.equal(input.context.trigger, 'worker_question');
      if (jevCall === 1) {
        // Resolved directly from contract without pausing!
        return { action: 'continue_session', directive: 'Yes, SOT specifies greeting.txt must contain hello.' };
      }
      // Genuine user judgment required — Jev asks a distinct question from the worker's wording
      return { action: 'ask_user', question: e2eQuestion };
    },
  };

  const runner = new LoopRunner({ store, adapter, jevJudge });
  const paused = await runner.startRun({
    runId: 'e2e-question',
    repoRoot,
    contract,
    worktreesRoot: path.join(stateDir, 'wt'),
  });

  assert.equal(paused.status, 'paused_clarification');
  assert.equal(paused.workerTurnsExecuted, 2);
  assert.equal(jevCall, 2);

  const completed = await runner.resumeRun({
    runId: 'e2e-question',
    clarificationAnswer: e2eAnswer,
  });
  assert.equal(completed.status, 'completed');
  assert.equal(completed.workerTurnsExecuted, 1);
  // answer_received Jev rejudgment: worker prompt MUST contain both question and user answer via Jev directive
  const resumedWorkerPrompt = seenPrompts[2] ?? '';
  assert.ok(
    resumedWorkerPrompt.includes(e2eQuestion),
    'Resumed worker prompt must include the exact question Jev asked the user',
  );
  assert.ok(resumedWorkerPrompt.includes(e2eAnswer), 'Resumed worker prompt must include the user answer');
});

test('E2E 4: pause_blocked resume routes through Jev with block reason (continue_session and stay paused_blocked)', async (t) => {
  const repoRoot = await createTempRepo('relay-e2e-4-repo-');
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'relay-e2e-4-state-'));
  const store = new RunStore(path.join(stateDir, 'relay.sqlite'));
  t.after(async () => {
    store.close();
    await safeRm(stateDir);
    await safeRm(repoRoot);
  });

  const contract = normalizeTaskContract({
    taskId: 'blocked-resume',
    objective: 'Write ready.txt after external blocker clears',
    slices: [
      {
        sliceId: 's1',
        objective: 'Create ready.txt',
        verificationCommands: ['node -e "if (require(\'fs\').readFileSync(\'ready.txt\',\'utf8\').trim()!==\'ok\') process.exit(1)"'],
      },
    ],
  });

  let workerCalls = 0;
  const workerPrompts: string[] = [];
  const adapter: WorkerAdapter = {
    async runTurn(req) {
      workerCalls += 1;
      workerPrompts.push(req.prompt);
      if (workerCalls === 1) {
        return makeOutcome(req, workerCalls, null, {
          status: 'failed',
          executionError: { code: 'upstream_503', message: 'Upstream API unavailable' },
        });
      }
      await writeFile(path.join(req.cwd, 'ready.txt'), 'ok\n');
      return makeOutcome(req, workerCalls, { status: 'ready', summary: 'Wrote ready.txt' });
    },
  };

  let jevCalls = 0;
  const seenJevContexts: Array<{ trigger: string | null | undefined; directive: string }> = [];
  let resumeDecision: JevDecision = { action: 'pause_blocked', reason: 'Upstream API still returning 503' };

  const jevJudge: JevJudge = {
    async judge(input) {
      jevCalls += 1;
      seenJevContexts.push({ trigger: input.context.trigger, directive: input.context.directive });
      if (input.context.trigger === 'final_acceptance_review') {
        return { action: 'approve_completion', summary: 'ready.txt verified.' };
      }
      if (jevCalls === 1) {
        return { action: 'pause_blocked', reason: 'Upstream API 503 outage' };
      }
      return resumeDecision;
    },
  };

  const runner = new LoopRunner({ store, adapter, jevJudge });
  const blocked = await runner.startRun({
    runId: 'e2e-blocked',
    repoRoot,
    contract,
    worktreesRoot: path.join(stateDir, 'wt'),
  });
  assert.equal(blocked.status, 'paused_blocked');
  assert.equal(blocked.haltReason, 'Upstream API 503 outage');
  assert.equal(workerCalls, 1);
  assert.equal(jevCalls, 1);

  // Scenario B2: Resume with clean worktree while Jev decides blocker still holds -> 0 worker calls, stays paused_blocked
  const stillBlocked = await runner.resumeRun({ runId: 'e2e-blocked' });
  assert.equal(stillBlocked.status, 'paused_blocked');
  assert.equal(stillBlocked.haltReason, 'Upstream API still returning 503');
  assert.equal(stillBlocked.workerTurnsExecuted, 0);
  assert.equal(workerCalls, 1, 'Worker must not run when Jev keeps run paused_blocked');
  assert.equal(jevCalls, 2);
  assert.equal(seenJevContexts[1]?.trigger, 'resumed_from_blocked');
  assert.ok(seenJevContexts[1]?.directive.includes('Upstream API 503 outage'));

  // Scenario B1: Resume again when Jev decides to proceed -> Jev gets latest block reason, worker receives new directive
  resumeDecision = {
    action: 'continue_session',
    directive: 'Upstream API recovered; write ready.txt now.',
  };
  const resumed = await runner.resumeRun({ runId: 'e2e-blocked' });
  assert.equal(resumed.status, 'completed');
  assert.equal(resumed.workerTurnsExecuted, 1);
  assert.equal(jevCalls, 4);
  assert.equal(seenJevContexts[2]?.trigger, 'resumed_from_blocked');
  assert.equal(seenJevContexts[3]?.trigger, 'final_acceptance_review');
  assert.ok(seenJevContexts[2]?.directive.includes('Upstream API still returning 503'));
  assert.ok(
    (workerPrompts[1] ?? '').includes('Upstream API recovered; write ready.txt now.'),
    'Worker must receive Jev new directive after blocked resume',
  );
  // Shared ModelGateway budget: 2 worker turns + 4 Jev calls = 6
  assert.equal(resumed.snapshot.run.totalModelCalls, 6);
});

test('E2E 3: Malformed worker signal, restore_checkpoint after read-only inspection, verification_mutated_worktree, and Jev retry/unavailable pause', async (t) => {
  const repoRoot = await createTempRepo('relay-e2e-3-repo-');
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'relay-e2e-3-state-'));
  const store = new RunStore(path.join(stateDir, 'relay.sqlite'));
  t.after(async () => {
    store.close();
    await safeRm(stateDir);
    await safeRm(repoRoot);
  });

  // Scenario A: verification mutating worktree is NOT auto-committed; Jev directs worker to finalize
  const mutateCmd = 'node -e "const fs=require(\'fs\'); if(fs.readFileSync(\'value.txt\',\'utf8\')!==\'good\') fs.writeFileSync(\'value.txt\',\'good\')"';
  const contractMut = normalizeTaskContract({
    taskId: 'mut-check',
    objective: 'Set value.txt to good',
    slices: [{ sliceId: 's1', objective: 'Set value.txt', verificationCommands: [mutateCmd] }],
  });

  let mutTurn = 0;
  let sawMutatedTrigger = false;
  const mutRunner = new LoopRunner({
    store,
    adapter: {
      async runTurn(req) {
        mutTurn += 1;
        if (mutTurn === 1) {
          await writeFile(path.join(req.cwd, 'value.txt'), 'bad');
          return makeOutcome(req, mutTurn);
        }
        // Worker keeps/finalizes the good value and signals ready
        assert.equal(await readFile(path.join(req.cwd, 'value.txt'), 'utf8'), 'good');
        return makeOutcome(req, mutTurn);
      },
    },
    jevJudge: {
      async judge(input) {
        if (input.context.trigger === 'final_acceptance_review') {
          return { action: 'approve_completion', summary: 'value.txt finalized.' };
        }
        if (input.context.trigger === 'verification_mutated_worktree') {
          sawMutatedTrigger = true;
          assert.deepEqual(input.context.mutatedPaths, ['value.txt']);
        }
        return { action: 'continue_session', directive: 'Verification mutated value.txt; finalize and signal ready.' };
      },
    },
  });

  const mutRes = await mutRunner.startRun({
    runId: 'e2e-mut',
    repoRoot,
    contract: contractMut,
    worktreesRoot: path.join(stateDir, 'wt'),
  });
  assert.equal(mutRes.status, 'completed');
  assert.equal(sawMutatedTrigger, true);
  assert.equal(mutTurn, 2);

  // Scenario B: Jev inspects intact untracked file before restore_checkpoint, plus transient failure -> paused_judge_unavailable -> resume
  const contractPivot = normalizeTaskContract({
    taskId: 'pivot-and-retry',
    objective: 'Write ok.txt',
    slices: [
      {
        sliceId: 's1',
        objective: 'Create ok.txt',
        verificationCommands: ['node -e "if (require(\'fs\').readFileSync(\'ok.txt\',\'utf8\').trim()!==\'ok\') process.exit(1)"'],
      },
    ],
  });

  let pivotTurn = 0;
  let jevCalls = 0;
  let sawScratchBeforeRestore = false;
  let judgeShouldFail = true;

  const pivotAdapter: WorkerAdapter = {
    async runTurn(req) {
      pivotTurn += 1;
      if (pivotTurn === 1) {
        await writeFile(path.join(req.cwd, 'scratch.tmp'), 'failed-untracked');
        // Malformed natural-language signal -> attempt commit still preserved!
        return makeOutcome(req, pivotTurn, null);
      }
      assert.equal(existsSync(path.join(req.cwd, 'scratch.tmp')), false, 'restore_checkpoint cleaned scratch.tmp');
      await writeFile(path.join(req.cwd, 'ok.txt'), 'ok\n');
      return makeOutcome(req, pivotTurn, { status: 'ready', summary: 'Fixed ok.txt' });
    },
  };

  const pivotJudge: JevJudge = {
    async judge(input): Promise<JevDecision> {
      jevCalls += 1;
      if (judgeShouldFail) {
        throw new Error('transient_judge_503');
      }
      if (input.context.trigger === 'final_acceptance_review') {
        return { action: 'approve_completion', summary: 'ok.txt verified.' };
      }
      sawScratchBeforeRestore = existsSync(path.join(input.worktreePath, 'scratch.tmp'));
      return {
        action: 'new_session',
        workspace: 'restore_checkpoint',
        directive: 'Clean up scratch.tmp and write ok.txt directly',
        note: { approach: 'scratch temp', condition: 'malformed output', revisitIf: 'needed' },
      };
    },
  };

  const pivotRunner = new LoopRunner({
    store,
    adapter: pivotAdapter,
    jevJudge: pivotJudge,
  });

  // Default RetryPolicy (maxRetries=0) does not blindly retry -> 1 failed Jev call -> pauses cleanly WITHOUT restoring!
  const pausedUnavailable = await pivotRunner.startRun({
    runId: 'e2e-judge-unavailable',
    repoRoot,
    contract: contractPivot,
    worktreesRoot: path.join(stateDir, 'wt'),
  });
  assert.equal(pausedUnavailable.status, 'paused_judge_unavailable');
  assert.equal(jevCalls, 1);
  // 1 worker turn + 1 Jev attempt (no blind retry) = 2 shared model calls!
  assert.equal(pausedUnavailable.snapshot.run.totalModelCalls, 2);
  assert.equal(
    existsSync(path.join(pausedUnavailable.snapshot.run.worktreePath, 'scratch.tmp')),
    true,
    'Judge unavailability MUST NOT fabricate restore_checkpoint',
  );

  // Now Jev recovers -> resume re-enters Jev directly, inspects scratch.tmp, restores, and completes!
  judgeShouldFail = false;
  const resumed = await pivotRunner.resumeRun({ runId: 'e2e-judge-unavailable' });
  assert.equal(resumed.status, 'completed');
  assert.equal(sawScratchBeforeRestore, true);
  const firstAttemptSha = resumed.snapshot.attempts[0]?.facts.attemptCommitSha;
  assert.ok(firstAttemptSha);
  assert.equal(
    git(resumed.snapshot.run.worktreePath, ['show', `${firstAttemptSha}:scratch.tmp`]),
    'failed-untracked',
  );
});

test('E2E 5: 1-slice duplicate finalGate is deduplicated, and final_acceptance_review can reject, pause on judge error, and approve on resume', async (t) => {
  const repoRoot = await createTempRepo('relay-e2e-5-repo-');
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'relay-e2e-5-state-'));
  const store = new RunStore(path.join(stateDir, 'relay.sqlite'));
  t.after(async () => {
    store.close();
    await safeRm(stateDir);
    await safeRm(repoRoot);
  });

  const checkCmd = 'node -e "process.exit(0)"';
  const contract = normalizeTaskContract({
    taskId: 'acceptance-and-dedupe',
    objective: 'Ensure report.md contains required section',
    slices: [
      {
        sliceId: 's1',
        objective: 'Write report.md',
        verificationCommands: [checkCmd],
      },
    ],
    finalGateCommands: [checkCmd],
  });

  const verifyPhases: string[] = [];
  let workerTurns = 0;
  let acceptanceCalls = 0;

  const runner = new LoopRunner({
    store,
    adapter: {
      async runTurn(req) {
        workerTurns += 1;
        if (workerTurns === 1) {
          await writeFile(path.join(req.cwd, 'report.md'), 'incomplete draft\n');
        } else {
          await writeFile(path.join(req.cwd, 'report.md'), 'complete draft with required SOT section\n');
        }
        return makeOutcome(req, workerTurns);
      },
    },
    factCollector: {
      async runChecks(input) {
        verifyPhases.push(input.phase);
        return {
          phase: input.phase,
          allPassed: true,
          allSettled: true,
          checks: input.specs.map((spec) => ({
            command: spec.command,
            exitCode: 0,
            timedOut: false,
            processSettled: true,
            durationMs: 1,
            stdoutExcerpt: '',
            stderrExcerpt: '',
            passed: true,
          })),
        };
      },
    },
    jevJudge: {
      async judge(input) {
        assert.equal(input.context.trigger, 'final_acceptance_review');
        acceptanceCalls += 1;
        if (acceptanceCalls === 1) {
          // Shell command passed, but Jev catches missing SOT acceptance criteria!
          return {
            action: 'continue_session',
            directive: 'Add the required SOT section to report.md.',
          };
        }
        if (acceptanceCalls === 2) {
          // Simulate transient outage during final acceptance review
          throw new Error('judge_temp_503');
        }
        return {
          action: 'approve_completion',
          summary: 'report.md now satisfies all SOT acceptance criteria.',
        };
      },
    },
  });

  const paused = await runner.startRun({
    runId: 'e2e-acceptance',
    repoRoot,
    contract,
    worktreesRoot: path.join(stateDir, 'wt'),
  });
  assert.equal(paused.status, 'paused_judge_unavailable');
  assert.equal(paused.snapshot.run.executionPhase, 'final_gate');
  assert.equal(workerTurns, 2);
  // 1-slice identical finalGate command was NOT executed twice back-to-back!
  assert.deepEqual(verifyPhases, ['slice', 'slice']);

  // Resume re-enters final_acceptance_review directly (0 extra worker turns, 0 extra shell runs) and completes!
  const completed = await runner.resumeRun({
    runId: 'e2e-acceptance',
    landToTargetBranch: true,
  });
  assert.equal(completed.status, 'completed');
  assert.equal(completed.landed, true);
  assert.equal(completed.workerTurnsExecuted, 0);
  assert.equal(acceptanceCalls, 3);
  assert.deepEqual(verifyPhases, ['slice', 'slice']);
  assert.equal(
    (await readFile(path.join(repoRoot, 'report.md'), 'utf8')).trim(),
    'complete draft with required SOT section',
  );
});
