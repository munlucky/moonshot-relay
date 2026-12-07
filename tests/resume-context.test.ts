import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { normalizeTaskContract, type TaskContract } from '../src/contracts/task-contract.js';
import type { WorkerAdapter, WorkerTurnOutcome, WorkerTurnRequest } from '../src/contracts/worker-contract.js';
import { ShellFactCollector } from '../src/core/fact-collector.js';
import type { JevDecision, JevJudge, JevJudgeInput } from '../src/core/jev-judge.js';
import { LoopRunner } from '../src/core/loop-runner.js';
import { RunStore } from '../src/storage/run-store.js';

const git = (cwd: string, args: string[]): string => {
  const res = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  assert.equal(res.status, 0, res.stderr || res.stdout);
  return res.stdout.trim();
};

const safeRm = async (dir: string): Promise<void> => {
  try {
    await rm(dir, { recursive: true, force: true });
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
    if (code !== 'EBUSY') throw error;
  }
};

const createRepo = async (prefix: string): Promise<string> => {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.name', 'Relay Resume Context Test']);
  git(dir, ['config', 'user.email', 'resume-context@example.invalid']);
  await writeFile(path.join(dir, 'value.txt'), 'base');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'initial']);
  return dir;
};

const MUTATING_CMD = 'node -e "require(\'node:fs\').writeFileSync(\'generated.txt\', \'from-verification\')"';
const PASS_CMD = 'node -e "process.exit(0)"';

const readyOutcome = (req: WorkerTurnRequest, idx: number): WorkerTurnOutcome => ({
  runId: req.runId,
  threadId: req.resumeThreadId ?? `thread-${idx}`,
  turnId: `turn-${idx}`,
  status: 'completed',
  turnSettled: true,
  usage: { inputTokens: 100, cachedInputTokens: 0, outputTokens: 20, contextTokens: 4_000 },
  executionError: null,
  signalStatus: 'valid',
  signal: { status: 'ready', summary: `Ready ${idx}` },
  rawMessage: JSON.stringify({ status: 'ready', summary: `Ready ${idx}` }),
});

const failedOutcome = (req: WorkerTurnRequest, idx: number): WorkerTurnOutcome => ({
  runId: req.runId,
  threadId: req.resumeThreadId ?? `thread-${idx}`,
  turnId: `turn-${idx}`,
  status: 'failed',
  turnSettled: true,
  usage: { inputTokens: 100, cachedInputTokens: 0, outputTokens: 10, contextTokens: 3_000 },
  executionError: { code: 'worker_turn_failed', message: `boom-${idx}` },
  signalStatus: 'missing',
  signal: null,
  rawMessage: 'partial natural language output',
});

const emptyOutcome = (req: WorkerTurnRequest, idx: number): WorkerTurnOutcome => ({
  runId: req.runId,
  threadId: req.resumeThreadId ?? `thread-${idx}`,
  turnId: `turn-${idx}`,
  status: 'completed',
  turnSettled: true,
  usage: null,
  executionError: null,
  signalStatus: 'invalid',
  signal: null,
  rawMessage: null,
});

interface Env {
  store: RunStore;
  stateDir: string;
  repo: string;
  worktreesRoot: string;
}

const createEnv = async (prefix: string): Promise<Env> => {
  const repo = await createRepo(`${prefix}-repo-`);
  const stateDir = await mkdtemp(path.join(os.tmpdir(), `${prefix}-state-`));
  return {
    store: new RunStore(path.join(stateDir, 'relay.sqlite')),
    stateDir,
    repo,
    worktreesRoot: path.join(stateDir, 'wt'),
  };
};

const disposeEnv = async (env: Env): Promise<void> => {
  env.store.close();
  await safeRm(env.stateDir);
  await safeRm(env.repo);
};

const mutatingContract = (taskId: string): TaskContract => normalizeTaskContract({
  taskId,
  objective: 'Keep resume facts intact',
  slices: [{ sliceId: 's1', objective: 'Write value', verificationCommands: [MUTATING_CMD] }],
  finalGateSkipVerification: true,
});

test('Dirty-tree resume with an answer preserves changes AND delivers the answer plus the pausing attempt facts', async (t) => {
  const env = await createEnv('relay-rc-answer');
  t.after(() => disposeEnv(env));

  const workerPrompts: string[] = [];
  const adapter: WorkerAdapter = {
    async runTurn(req: WorkerTurnRequest): Promise<WorkerTurnOutcome> {
      workerPrompts.push(req.prompt);
      await writeFile(path.join(req.cwd, 'value.txt'), `done-${workerPrompts.length}`);
      return readyOutcome(req, workerPrompts.length);
    },
  };

  let jevCalls = 0;
  const judge: JevJudge = {
    async judge(): Promise<JevDecision> {
      jevCalls += 1;
      return jevCalls === 1
        ? { action: 'ask_user', question: 'Which approach should the worker take?' }
        : { action: 'pause_blocked', reason: 'stop-after-answer' };
    },
  };

  const runner = new LoopRunner({
    store: env.store,
    adapter,
    jevJudge: judge,
    factCollector: new ShellFactCollector(),
  });

  const paused = await runner.startRun({
    runId: 'rc-answer',
    repoRoot: env.repo,
    contract: mutatingContract('resume-answer'),
    worktreesRoot: env.worktreesRoot,
  });
  assert.equal(paused.status, 'paused_clarification');
  const worktreePath = paused.snapshot.run.worktreePath;
  assert.notEqual(
    git(worktreePath, ['status', '--porcelain']),
    '',
    'verification mutation stays uncommitted',
  );

  const answered = await runner.resumeRun({
    runId: 'rc-answer',
    clarificationAnswer: 'USE-APPROACH-B',
  });
  assert.equal(workerPrompts.length, 2, 'the answer must reach a worker turn');
  const resumedPrompt = workerPrompts[1] ?? '';
  for (const needle of [
    'USE-APPROACH-B',
    'Which approach should the worker take?',
    'preserved in a recovery commit',
    'Verification Mutated Paths: generated.txt',
    MUTATING_CMD,
  ]) {
    assert.ok(resumedPrompt.includes(needle), `Expected resumed worker prompt to include: ${needle}`);
  }
  assert.equal(answered.status, 'paused_blocked');
  assert.equal(jevCalls, 2);
});

test('Resume without an answer preserves changes but keeps the question pending, and later answers still carry the pausing attempt facts', async (t) => {
  const env = await createEnv('relay-rc-noanswer');
  t.after(() => disposeEnv(env));

  const workerPrompts: string[] = [];
  const adapter: WorkerAdapter = {
    async runTurn(req: WorkerTurnRequest): Promise<WorkerTurnOutcome> {
      workerPrompts.push(req.prompt);
      await writeFile(path.join(req.cwd, 'value.txt'), `done-${workerPrompts.length}`);
      return readyOutcome(req, workerPrompts.length);
    },
  };

  let jevCalls = 0;
  const judge: JevJudge = {
    async judge(): Promise<JevDecision> {
      jevCalls += 1;
      return jevCalls === 1
        ? { action: 'ask_user', question: 'Confirm the storage format?' }
        : { action: 'pause_blocked', reason: 'stop-after-answer' };
    },
  };

  const runner = new LoopRunner({
    store: env.store,
    adapter,
    jevJudge: judge,
    factCollector: new ShellFactCollector(),
  });

  const paused = await runner.startRun({
    runId: 'rc-noanswer',
    repoRoot: env.repo,
    contract: mutatingContract('resume-noanswer'),
    worktreesRoot: env.worktreesRoot,
  });
  assert.equal(paused.status, 'paused_clarification');
  const worktreePath = paused.snapshot.run.worktreePath;

  // No answer: preserve the unrecorded changes, but do not consume the pending question.
  const stillPaused = await runner.resumeRun({ runId: 'rc-noanswer' });
  assert.equal(stillPaused.status, 'paused_clarification');
  assert.equal(workerPrompts.length, 1, 'no worker turn without an answer');
  assert.equal(jevCalls, 1, 'no Jev call without an answer');
  assert.equal(
    git(worktreePath, ['status', '--porcelain']),
    '',
    'unrecorded changes are preserved as a recovery commit',
  );
  assert.equal(stillPaused.snapshot.attempts.length, 2);

  // Answering later: the current tree basis must be the recovery commit (actual HEAD) while
  // the facts still describe the pausing worker attempt.
  const headAfterPreserve = git(worktreePath, ['rev-parse', 'HEAD']);
  const answered = await runner.resumeRun({
    runId: 'rc-noanswer',
    clarificationAnswer: 'USE-JSON-LINES',
  });
  assert.equal(workerPrompts.length, 2);
  const resumedPrompt = workerPrompts[1] ?? '';
  for (const needle of [
    'USE-JSON-LINES',
    'Confirm the storage format?',
    'Verification Mutated Paths: generated.txt',
    MUTATING_CMD,
    'Observed Context Tokens: 4000',
    `Last Attempt Commit SHA: ${headAfterPreserve}`,
    `The current worktree is at commit ${headAfterPreserve}`,
  ]) {
    assert.ok(resumedPrompt.includes(needle), `Expected resumed worker prompt to include: ${needle}`);
  }
  assert.equal(answered.status, 'paused_blocked');
});

test('Jev directives carry the worker execution error into the next worker turn for continue_session and new_session', async (t) => {
  const env = await createEnv('relay-rc-error');
  t.after(() => disposeEnv(env));

  const workerPrompts: string[] = [];
  const adapter: WorkerAdapter = {
    async runTurn(req: WorkerTurnRequest): Promise<WorkerTurnOutcome> {
      workerPrompts.push(req.prompt);
      const idx = workerPrompts.length;
      if (idx <= 2) return failedOutcome(req, idx);
      await writeFile(path.join(req.cwd, 'value.txt'), 'done');
      return readyOutcome(req, idx);
    },
  };

  let jevCalls = 0;
  const judge: JevJudge = {
    async judge(): Promise<JevDecision> {
      jevCalls += 1;
      if (jevCalls === 1) {
        return { action: 'continue_session', directive: 'Retry the failing import in this session' };
      }
      if (jevCalls === 2) {
        return { action: 'new_session', workspace: 'keep', directive: 'Open a fresh session and retry' };
      }
      return { action: 'approve_completion', summary: 'Implementation satisfies the SOT' };
    },
  };

  const runner = new LoopRunner({
    store: env.store,
    adapter,
    jevJudge: judge,
    factCollector: new ShellFactCollector(),
  });

  const result = await runner.startRun({
    runId: 'rc-error',
    repoRoot: env.repo,
    contract: normalizeTaskContract({
      taskId: 'resume-error',
      objective: 'Carry execution errors forward',
      slices: [{ sliceId: 's1', objective: 'Write value', verificationCommands: [PASS_CMD] }],
      finalGateSkipVerification: true,
    }),
    worktreesRoot: env.worktreesRoot,
  });

  assert.equal(result.status, 'completed');
  assert.equal(workerPrompts.length, 3);
  const continuePrompt = workerPrompts[1] ?? '';
  assert.ok(
    continuePrompt.includes('Execution Error: [worker_turn_failed] boom-1'),
    'continue_session worker context must carry the execution error',
  );
  assert.ok(continuePrompt.includes('Retry the failing import in this session'));
  const newSessionPrompt = workerPrompts[2] ?? '';
  assert.ok(
    newSessionPrompt.includes('Execution Error: [worker_turn_failed] boom-2'),
    'new_session worker context must carry the execution error',
  );
  assert.ok(newSessionPrompt.includes('Open a fresh session and retry'));
});

test('Final acceptance resume after preservation separates the current tree from the previous attempt facts', async (t) => {
  const env = await createEnv('relay-rc-final');
  t.after(() => disposeEnv(env));

  const adapter: WorkerAdapter = {
    async runTurn(req: WorkerTurnRequest): Promise<WorkerTurnOutcome> {
      await writeFile(path.join(req.cwd, 'value.txt'), 'done');
      return readyOutcome(req, 1);
    },
  };

  const jevInputs: JevJudgeInput[] = [];
  const judge: JevJudge = {
    async judge(input): Promise<JevDecision> {
      jevInputs.push(input);
      return { action: 'pause_blocked', reason: 'needs-manual-check' };
    },
  };

  const runner = new LoopRunner({
    store: env.store,
    adapter,
    jevJudge: judge,
    factCollector: new ShellFactCollector(),
  });

  const blocked = await runner.startRun({
    runId: 'rc-final',
    repoRoot: env.repo,
    contract: normalizeTaskContract({
      taskId: 'resume-final',
      objective: 'Separate tree basis from prior facts',
      slices: [{ sliceId: 's1', objective: 'Write value', skipVerification: true }],
      finalGateSkipVerification: true,
    }),
    worktreesRoot: env.worktreesRoot,
  });
  assert.equal(blocked.status, 'paused_blocked');
  assert.equal(blocked.snapshot.run.executionPhase, 'final_gate');
  assert.equal(jevInputs[0]?.context.trigger, 'final_acceptance_review');

  await writeFile(path.join(blocked.snapshot.run.worktreePath, 'operator-note.txt'), 'added while paused');
  const resumed = await runner.resumeRun({ runId: 'rc-final' });
  assert.equal(resumed.status, 'paused_blocked');
  assert.equal(jevInputs.length, 2);
  assert.equal(jevInputs[1]?.context.trigger, 'final_acceptance_review');
  const directive = jevInputs[1]?.context.directive ?? '';
  assert.ok(
    directive.includes('preserved in a recovery commit'),
    'the preserved tree basis must be stated',
  );
  assert.ok(
    directive.includes('Previous halt fact: "needs-manual-check"'),
    'the previous halt fact must survive the resume',
  );
});

test('A worker turn with no observations is still the pause point: resume must not replay an older attempt error', async (t) => {
  const env = await createEnv('relay-rc-empty');
  t.after(() => disposeEnv(env));

  const workerCalls: string[] = [];
  const adapter: WorkerAdapter = {
    async runTurn(req: WorkerTurnRequest): Promise<WorkerTurnOutcome> {
      workerCalls.push(req.prompt);
      const idx = workerCalls.length;
      // 1st turn fails with an execution error, 2nd turn returns nothing observable.
      return idx === 1 ? failedOutcome(req, idx) : emptyOutcome(req, idx);
    },
  };

  const jevInputs: JevJudgeInput[] = [];
  const judge: JevJudge = {
    async judge(input): Promise<JevDecision> {
      jevInputs.push(input);
      return jevInputs.length === 1
        ? { action: 'continue_session', directive: 'Retry after the failure' }
        : { action: 'pause_blocked', reason: 'worker returned nothing observable' };
    },
  };

  const runner = new LoopRunner({
    store: env.store,
    adapter,
    jevJudge: judge,
    factCollector: new ShellFactCollector(),
  });

  const blocked = await runner.startRun({
    runId: 'rc-empty',
    repoRoot: env.repo,
    contract: normalizeTaskContract({
      taskId: 'resume-empty',
      objective: 'Never misattribute an older attempt',
      slices: [{ sliceId: 's1', objective: 'Write value', verificationCommands: [PASS_CMD] }],
      finalGateSkipVerification: true,
    }),
    worktreesRoot: env.worktreesRoot,
  });
  assert.equal(blocked.status, 'paused_blocked');
  assert.equal(workerCalls.length, 2);
  assert.equal(jevInputs[0]?.context.executionError?.message, 'boom-1');
  assert.equal(jevInputs[1]?.context.executionError, null);

  const resumed = await runner.resumeRun({ runId: 'rc-empty' });
  assert.equal(resumed.status, 'paused_blocked');
  assert.equal(jevInputs.length, 3);
  const resumedContext = jevInputs[2]?.context;
  assert.equal(resumedContext?.trigger, 'resumed_from_blocked');
  assert.equal(
    resumedContext?.executionError,
    null,
    'the empty second attempt is the pause point, so no older error may reappear',
  );
  assert.equal(resumedContext?.workerSignal, null);
  assert.equal(
    resumedContext?.lastAttemptCommitSha,
    git(blocked.snapshot.run.worktreePath, ['rev-parse', 'HEAD']),
    'the tree basis must be the actual HEAD',
  );
});

test('Repeated blocked resumes keep the original observations: the Jev decision is recorded on the attempt whose facts were judged', async (t) => {
  const env = await createEnv('relay-rc-repeat');
  t.after(() => disposeEnv(env));

  const adapter: WorkerAdapter = {
    async runTurn(req: WorkerTurnRequest): Promise<WorkerTurnOutcome> {
      await writeFile(path.join(req.cwd, 'value.txt'), 'done');
      return readyOutcome(req, 1);
    },
  };

  const jevInputs: JevJudgeInput[] = [];
  const judge: JevJudge = {
    async judge(input): Promise<JevDecision> {
      jevInputs.push(input);
      return { action: 'pause_blocked', reason: `blocked-${jevInputs.length}` };
    },
  };

  const runner = new LoopRunner({
    store: env.store,
    adapter,
    jevJudge: judge,
    factCollector: new ShellFactCollector(),
  });

  const blocked = await runner.startRun({
    runId: 'rc-repeat',
    repoRoot: env.repo,
    contract: mutatingContract('resume-repeat'),
    worktreesRoot: env.worktreesRoot,
  });
  assert.equal(blocked.status, 'paused_blocked');
  assert.equal(jevInputs[0]?.context.trigger, 'verification_mutated_worktree');

  // Resume #1 preserves the verification mutation as a recovery commit.
  const second = await runner.resumeRun({ runId: 'rc-repeat' });
  assert.equal(second.status, 'paused_blocked');

  // Resume #2 (clean tree) must still carry the observations that caused the first block.
  const third = await runner.resumeRun({ runId: 'rc-repeat' });
  assert.equal(third.status, 'paused_blocked');
  assert.equal(jevInputs.length, 3);

  for (const [idx, context] of jevInputs.map((item) => item.context).entries()) {
    assert.equal(
      context.verificationChecks?.length ?? 0,
      1,
      `Jev input ${idx + 1} must keep the verification result that caused the block`,
    );
    assert.equal(
      context.contextTokens,
      4_000,
      `Jev input ${idx + 1} must keep the observed context usage`,
    );
  }
});
