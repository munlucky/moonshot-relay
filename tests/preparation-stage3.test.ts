import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runRelayCli } from '../src/cli/relay.js';
import { normalizeTaskContract } from '../src/contracts/task-contract.js';
import type { WorkerAdapter } from '../src/contracts/worker-contract.js';
import {
  buildJevDecisionSchema,
  getAllowedJevActions,
  JEV_DECISION_JSON_SCHEMA,
  JEV_FINAL_ACCEPTANCE_JSON_SCHEMA,
  JEV_PREPARATION_JSON_SCHEMA,
  parseJevDecision,
  type InvestigationRunner,
  type JevDecision,
  type JevJudge,
} from '../src/core/jev-judge.js';
import { LoopRunner } from '../src/core/loop-runner.js';
import { renderRunContext } from '../src/core/run-context.js';
import { summarizeRunUsageByRole } from '../src/storage/run-observability.js';
import { RunStore } from '../src/storage/run-store.js';

const git = (cwd: string, args: string[]): string => execFileSync('git', args, {
  cwd,
  encoding: 'utf8',
  stdio: ['ignore', 'pipe', 'pipe'],
}).trim();

const createRepo = async (prefix: string): Promise<string> => {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.email', 'relay-test@example.com']);
  git(dir, ['config', 'user.name', 'Relay Test']);
  await writeFile(path.join(dir, 'app.txt'), 'initial\n', 'utf8');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'init']);
  return dir;
};

test('Preparation RunContext & single allowed-action authority: no fake contract, no final_gate mislabeling, fail-closed action validation', () => {
  const rendered = renderRunContext({
    executionPhase: 'preparation',
    target: 'jev',
    runId: 'run-prep-ctx',
    requestText: 'Add persistent user settings across restarts.',
    requestSource: '/tmp/request.md',
    draftContract: null,
    startBaselineSha: 'abc123',
    verifiedCheckpointSha: null,
    conditionalNotes: [],
    directive: 'Inspect the repo and decide next action.',
  });

  assert.match(rendered, /Run ID: run-prep-ctx/);
  assert.match(rendered, /Request Source: \/tmp\/request\.md/);
  assert.match(rendered, /Add persistent user settings across restarts\./);
  assert.match(rendered, /- Execution Phase: preparation/);
  assert.match(rendered, /- Phase: preparation \(no active contract or slices yet\)/);
  assert.doesNotMatch(rendered, /final_gate/);
  assert.match(rendered, /"action": "investigate"/);
  assert.match(rendered, /"action": "begin_execution"/);
  assert.doesNotMatch(rendered, /"action": "continue_session"/);
  assert.doesNotMatch(rendered, /"action": "approve_completion"/);

  const prepActions = getAllowedJevActions({ executionPhase: 'preparation' });
  assert.deepEqual(prepActions, ['investigate', 'ask_user', 'pause_blocked', 'begin_execution']);
  const prepSchema = buildJevDecisionSchema(prepActions) as {
    properties: { decision: { anyOf: Array<{ properties: { action: { enum: string[] } } }> } };
  };
  assert.deepEqual(
    prepSchema.properties.decision.anyOf.map((v) => v.properties.action.enum[0]),
    ['investigate', 'ask_user', 'pause_blocked', 'begin_execution'],
  );

  assert.throws(
    () => parseJevDecision(
      JSON.stringify({ decision: { action: 'continue_session', directive: 'x', note: null } }),
      { allowedActions: prepActions },
    ),
    /jev_decision_action_not_allowed:continue_session/,
  );

  const execActions = getAllowedJevActions({ executionPhase: 'slice_execution' });
  assert.throws(
    () => parseJevDecision(
      JSON.stringify({ decision: { action: 'begin_execution', contract: { objective: 'x', slices: [] } } }),
      { allowedActions: execActions },
    ),
    /jev_decision_action_not_allowed:begin_execution/,
  );

  // Strict OpenAI/Codex JSON Schema sensor: every object with additionalProperties: false
  // must list every property key in `required`.
  const assertCodexStrictSchema = (node: unknown, pathLabel: string): void => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      node.forEach((item, idx) => assertCodexStrictSchema(item, `${pathLabel}[${idx}]`));
      return;
    }
    const obj = node as Record<string, unknown>;
    if (obj.type === 'object' && obj.additionalProperties === false && obj.properties && typeof obj.properties === 'object') {
      const propKeys = Object.keys(obj.properties as Record<string, unknown>).sort();
      const reqKeys = Array.isArray(obj.required) ? [...(obj.required as string[])].sort() : [];
      assert.deepEqual(reqKeys, propKeys, `Strict schema mismatch at ${pathLabel}`);
    }
    for (const [k, v] of Object.entries(obj)) {
      assertCodexStrictSchema(v, `${pathLabel}.${k}`);
    }
  };
  assertCodexStrictSchema(JEV_PREPARATION_JSON_SCHEMA, 'prep');
  assertCodexStrictSchema(JEV_DECISION_JSON_SCHEMA, 'exec');
  assertCodexStrictSchema(JEV_FINAL_ACCEPTANCE_JSON_SCHEMA, 'final');

  // Verify normalizeTaskContract accepts explicit nulls emitted by strict JSON schemas
  const normalizedFromNulls = normalizeTaskContract({
    taskId: null as unknown as string,
    objective: 'Null-safe objective',
    acceptanceCriteria: null as unknown as string[],
    constraints: null as unknown as string[],
    nonGoals: null as unknown as string[],
    sotMarkdown: null as unknown as string,
    execPlanMarkdown: null as unknown as string,
    contractDir: null as unknown as string,
    projectSotPaths: null as unknown as string[],
    finalGateCommands: null as unknown as string[],
    finalGateSkipVerification: null as unknown as boolean,
    slices: [
      {
        sliceId: 's1',
        sequence: null as unknown as number,
        title: null as unknown as string,
        objective: 'Run command',
        targetPaths: null as unknown as string[],
        independentBoundary: null as unknown as boolean,
        skipVerification: null as unknown as boolean,
        verificationCommands: [{ command: 'echo ok', timeoutMs: null as unknown as number }],
      },
    ],
  });
  assert.equal(normalizedFromNulls.taskId, 'task-v2');
  assert.equal(normalizedFromNulls.finalGateSkipVerification, true);
  assert.equal(normalizedFromNulls.slices[0]?.verificationCommands[0]?.timeoutMs, 60_000);
});

test('Stage 3 CLI --request-file E2E: 3 investigations keep attempts at 0, invalid contract loops back to Jev, first worker attempt is attempt-1', async () => {
  const repo = await createRepo('relay-prep-e2e-');
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'relay-prep-state-'));
  const requestPath = path.join(stateDir, 'request.md');
  await writeFile(requestPath, 'Update app.txt to contain persisted-v2\n', 'utf8');

  let jevStep = 0;
  let invCalls = 0;
  let workerCalls = 0;
  const seenTriggers: string[] = [];
  const seenInvestigationCounts: number[] = [];

  const investigationRunner: InvestigationRunner = {
    async investigate(input) {
      invCalls += 1;
      if (invCalls === 2) {
        return {
          ok: false,
          report: null,
          rawText: 'partial-unstructured-output',
          errorMessage: 'investigation_parse_error',
          turnSettled: true,
        };
      }
      return {
        ok: true,
        report: `Investigation #${invCalls} inspected ${input.worktreePath} and found app.txt.`,
        rawText: JSON.stringify({ report: `Investigation #${invCalls} inspected ${input.worktreePath} and found app.txt.` }),
        errorMessage: null,
        turnSettled: true,
      };
    },
  };

  const jevJudge: JevJudge = {
    async judge(input) {
      jevStep += 1;
      seenTriggers.push(input.context.trigger ?? '');
      seenInvestigationCounts.push(input.context.investigations?.length ?? 0);

      if (jevStep <= 3) {
        return { action: 'investigate', directive: `Inspect repo detail #${jevStep}` };
      }
      if (jevStep === 4) {
        // Verify all 3 investigation reports (including the failed raw output) reached Jev
        const rendered = renderRunContext(input.context);
        assert.match(rendered, /Investigation #1 inspected/);
        assert.match(rendered, /partial-unstructured-output/);
        assert.match(rendered, /Investigation Error: investigation_parse_error/);
        assert.match(rendered, /Investigation #3 inspected/);
        // Intentionally return an invalid contract (missing verificationCommands without skipVerification)
        return {
          action: 'begin_execution',
          contract: {
            objective: 'Update app.txt to persisted-v2',
            slices: [{ sliceId: 's1', objective: 'Write persisted-v2' }],
          },
        };
      }
      if (jevStep === 5) {
        assert.equal(input.context.trigger, 'contract_validation_failed');
        assert.match(input.context.directive, /verification_commands_empty:s1/);
        return {
          action: 'begin_execution',
          contract: {
            taskId: 'prep-e2e',
            objective: 'Update app.txt to persisted-v2',
            sotMarkdown: '# SOT\nUpdate app.txt to contain persisted-v2.\n',
            slices: [
              {
                sliceId: 's1',
                objective: 'Write persisted-v2 to app.txt',
                verificationCommands: ['node -e "const fs=require(\'node:fs\'); if (!fs.readFileSync(\'app.txt\',\'utf8\').includes(\'persisted-v2\')) process.exit(1)"'],
              },
            ],
          },
        };
      }
      return {
        action: 'approve_completion',
        summary: 'app.txt verified as persisted-v2.',
      };
    },
  };

  const adapter: WorkerAdapter = {
    async runTurn(input) {
      workerCalls += 1;
      await writeFile(path.join(input.cwd, 'app.txt'), 'persisted-v2\n', 'utf8');
      return {
        runId: input.runId,
        threadId: 'thr-prep-1',
        turnId: 'turn-1',
        status: 'completed',
        turnSettled: true,
        rawMessage: JSON.stringify({ status: 'ready', summary: 'Updated app.txt' }),
        signalStatus: 'valid',
        signal: { status: 'ready', summary: 'Updated app.txt' },
        usage: { inputTokens: 10, cachedInputTokens: null, outputTokens: 10, totalTokens: 20, contextTokens: 100 },
        executionError: null,
      };
    },
  };

  const res = await runRelayCli(
    [
      'run',
      '--repo', repo,
      '--request-file', requestPath,
      '--state-dir', stateDir,
      '--run-id', 'run-prep-e2e',
      '--land',
      '--json',
    ],
    {
      adapter,
      jevJudge,
      investigationRunner,
      emitOutput: () => {},
      emitError: () => {},
    },
  );

  assert.equal(res.exitCode, 0);
  assert.equal(invCalls, 3);
  assert.equal(workerCalls, 1);
  assert.deepEqual(seenTriggers, [
    'preparation_start',
    'preparation_start',
    'preparation_start',
    'preparation_start',
    'contract_validation_failed',
    'final_acceptance_review',
  ]);
  assert.deepEqual(seenInvestigationCounts, [0, 1, 2, 3, 3, 3]);

  const store = new RunStore(path.join(stateDir, 'relay.sqlite'));
  try {
    const snap = store.getRunSnapshot('run-prep-e2e');
    assert.ok(snap);
    assert.equal(snap.run.status, 'completed');
    assert.equal(snap.run.landed, true);
    // Crucial invariant: 3 investigations did NOT bump attempt_number; first worker attempt is attempt-1!
    assert.equal(snap.attempts.length, 1);
    assert.equal(snap.attempts[0]?.attemptId, 'run-prep-e2e-attempt-1');
    assert.equal(snap.attempts[0]?.attemptNumber, 1);
    assert.equal(store.listInvestigationCalls('run-prep-e2e').length, 3);
  } finally {
    store.close();
  }
  assert.equal(await readFile(path.join(repo, 'app.txt'), 'utf8'), 'persisted-v2\n');
});

test('Stage 3 preparation dirty worktree, ask_user, consecutive paused_judge_unavailable restore Q/A in model input, and budget halt recovery', async () => {
  const repo = await createRepo('relay-prep-resume-');
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'relay-prep-resume-state-'));
  const store = new RunStore(path.join(stateDir, 'relay.sqlite'));

  let jevCalls = 0;
  let capturedPrompts: string[] = [];

  const jevJudge: JevJudge = {
    async judge(input): Promise<JevDecision> {
      jevCalls += 1;
      capturedPrompts.push(renderRunContext(input.context));
      if (jevCalls === 1) {
        return { action: 'ask_user', question: 'Should settings persist across restarts?' };
      }
      if (jevCalls === 2) {
        // First Jev call after answer arrives fails -> paused_judge_unavailable
        throw new Error('judge_temporary_503');
      }
      if (jevCalls === 3) {
        // Resumed Jev after paused_judge_unavailable MUST still see Q/A AND dirty preparation paths
        assert.equal(input.context.executionPhase, 'preparation');
        assert.deepEqual(input.context.changedPaths, ['prep-note.txt']);
        return {
          action: 'begin_execution',
          contract: {
            taskId: 'prep-resume',
            objective: 'Persist settings across restarts',
            slices: [{ sliceId: 's1', objective: 'Implement persistence', skipVerification: true }],
          },
        };
      }
      return { action: 'approve_completion', summary: 'Completed with persisted settings.' };
    },
  };

  const adapter: WorkerAdapter = {
    async runTurn(input) {
      await writeFile(path.join(input.cwd, 'app.txt'), 'persisted-settings\n', 'utf8');
      return {
        runId: input.runId,
        threadId: 'thr-1',
        turnId: 'turn-1',
        status: 'completed',
        turnSettled: true,
        rawMessage: JSON.stringify({ status: 'ready', summary: 'Done' }),
        signalStatus: 'valid',
        signal: { status: 'ready', summary: 'Done' },
        usage: null,
        executionError: null,
      };
    },
  };

  try {
    const runner = new LoopRunner({
      store,
      adapter,
      jevJudge,
      budget: { maxTotalModelCalls: 10 },
    });

    // 1. Start preparation run -> Jev asks user
    const paused = await runner.startRun({
      runId: 'run-prep-qa',
      repoRoot: repo,
      requestText: 'Save user settings',
      requestSource: 'inline',
      worktreesRoot: path.join(stateDir, 'worktrees'),
    });
    assert.equal(paused.status, 'paused_clarification');
    assert.equal(paused.snapshot.run.executionPhase, 'preparation');
    assert.equal(paused.snapshot.attempts.length, 0);

    // 2. Dirty the preparation worktree externally before resuming with answer
    await writeFile(path.join(paused.snapshot.run.worktreePath, 'prep-note.txt'), 'draft-note\n', 'utf8');

    // 3. Resume with answer -> Jev call #2 throws -> paused_judge_unavailable
    const judgePaused = await runner.resumeRun({
      runId: 'run-prep-qa',
      clarificationAnswer: 'Yes, persist to disk across restarts.',
    });
    assert.equal(judgePaused.status, 'paused_judge_unavailable');
    assert.equal(judgePaused.snapshot.run.executionPhase, 'preparation');
    // SOT §3.2: NO preservation attempt commit created while in preparation!
    assert.equal(judgePaused.snapshot.attempts.length, 0);

    // 4. Resume again -> Jev call #3 receives Q/A in actual rendered prompt + dirty path fact -> begin_execution -> completes!
    const completed = await runner.resumeRun({
      runId: 'run-prep-qa',
      landToTargetBranch: true,
    });
    assert.equal(completed.status, 'completed');
    assert.equal(completed.landed, true);

    // Verify actual rendered prompt on Jev call #3 contained both the question and the answer
    const thirdPrompt = capturedPrompts[2] ?? '';
    assert.match(thirdPrompt, /Should settings persist across restarts\?/);
    assert.match(thirdPrompt, /Yes, persist to disk across restarts\./);
    assert.match(thirdPrompt, /prep-note\.txt/);

    // Verify prep-note.txt was preserved on slice activation and landed with app.txt
    assert.equal(await readFile(path.join(repo, 'prep-note.txt'), 'utf8'), 'draft-note\n');
    assert.equal(await readFile(path.join(repo, 'app.txt'), 'utf8'), 'persisted-settings\n');

    // 5. Budget halt during preparation (0 worker turns) -> resume opens fresh window
    const budgetRunner = new LoopRunner({
      store,
      adapter,
      jevJudge: {
        async judge(input) {
          if (input.context.executionPhase === 'preparation') {
            return { action: 'ask_user', question: 'Need budget test answer?' };
          }
          return { action: 'approve_completion', summary: 'ok' };
        },
      },
      budget: { maxTotalModelCalls: 0 },
    });
    const halted = await budgetRunner.startRun({
      runId: 'run-prep-budget',
      repoRoot: repo,
      requestText: 'Budget test request',
      worktreesRoot: path.join(stateDir, 'worktrees'),
    });
    assert.equal(halted.status, 'halted_budget');
    assert.equal(halted.workerTurnsExecuted, 0);
    assert.equal(halted.snapshot.run.executionPhase, 'preparation');
    assert.equal(halted.snapshot.run.requestText, 'Budget test request');
  } finally {
    store.close();
  }
});

test('Adversarial regressions: final_gate investigate preserves approve_completion, and unsettled investigate + --confirm-settled preserves dirty prep paths & final_gate facts', async () => {
  const repo = await createRepo('relay-adv-reg-');
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'relay-adv-reg-state-'));
  const store = new RunStore(path.join(stateDir, 'relay.sqlite'));

  let invStep = 0;
  const investigationRunner: InvestigationRunner = {
    async investigate() {
      invStep += 1;
      if (invStep === 1) {
        // Unsettled investigation during preparation
        return { ok: false, report: null, rawText: null, errorMessage: 'inv_unsettled', turnSettled: false };
      }
      if (invStep === 2) {
        // Normal investigation during final_acceptance_review
        return { ok: true, report: 'Verified app.txt matches SOT.', rawText: '{"report":"Verified app.txt matches SOT."}', errorMessage: null, turnSettled: true };
      }
      // Unsettled investigation during final_acceptance_review
      return { ok: false, report: null, rawText: null, errorMessage: 'fg_inv_unsettled', turnSettled: false };
    },
  };

  let jevStep = 0;
  let prepConfirmedPrompt = '';
  let fgConfirmedPrompt = '';
  const jevJudge: JevJudge = {
    async judge(input): Promise<JevDecision> {
      jevStep += 1;
      if (jevStep === 1) {
        return { action: 'investigate', directive: 'Inspect repo before contract' };
      }
      if (jevStep === 2) {
        // Resumed preparation with --confirm-settled MUST see dirty path (not "clean worktree")
        prepConfirmedPrompt = renderRunContext(input.context);
        assert.deepEqual(input.context.changedPaths, ['dirty-prep.txt']);
        return {
          action: 'begin_execution',
          contract: {
            taskId: 'adv-reg',
            objective: 'Update app.txt',
            slices: [
              {
                sliceId: 's1',
                objective: 'Write done',
                verificationCommands: ['node -e "process.exit(0)"'],
              },
            ],
          },
        };
      }
      if (jevStep === 3) {
        // First final_acceptance_review -> investigate (settled)
        assert.equal(input.context.trigger, 'final_acceptance_review');
        return { action: 'investigate', directive: 'Double-check app.txt in final gate' };
      }
      if (jevStep === 4) {
        // Second final_acceptance_review after settled investigate -> trigger MUST still be final_acceptance_review
        assert.equal(input.context.trigger, 'final_acceptance_review');
        // Now trigger an unsettled investigation in final_gate
        return { action: 'investigate', directive: 'Check again (will go unsettled)' };
      }
      // Resumed final_gate with --confirm-settled MUST preserve final_acceptance_review + verificationChecks!
      assert.equal(input.context.trigger, 'final_acceptance_review');
      assert.equal(input.context.activeSlice, null);
      assert.equal((input.context.verificationChecks?.length ?? 0) > 0, true);
      fgConfirmedPrompt = renderRunContext(input.context);
      return { action: 'approve_completion', summary: 'Approved after final_gate investigations.' };
    },
  };

  const adapter: WorkerAdapter = {
    async runTurn(input) {
      await writeFile(path.join(input.cwd, 'app.txt'), 'done\n', 'utf8');
      return {
        runId: input.runId,
        threadId: 'thr-adv-reg',
        turnId: 'turn-1',
        status: 'completed',
        turnSettled: true,
        rawMessage: JSON.stringify({ status: 'ready', summary: 'Wrote done' }),
        signalStatus: 'valid',
        signal: { status: 'ready', summary: 'Wrote done' },
        usage: null,
        executionError: null,
      };
    },
  };

  try {
    const runner = new LoopRunner({ store, adapter, jevJudge, investigationRunner });
    const haltedPrep = await runner.startRun({
      runId: 'run-adv-reg',
      repoRoot: repo,
      requestText: 'Update app.txt to done',
      worktreesRoot: path.join(stateDir, 'worktrees'),
    });
    assert.equal(haltedPrep.status, 'halted_unsettled');
    assert.equal(haltedPrep.snapshot.run.executionPhase, 'preparation');

    // Dirty preparation worktree before --confirm-settled resume
    await writeFile(path.join(haltedPrep.snapshot.run.worktreePath, 'dirty-prep.txt'), 'notes\n', 'utf8');

    // Resume preparation with --confirm-settled -> activates -> worker -> final_gate inv #2 (ok) -> inv #3 (unsettled)
    const haltedFg = await runner.resumeRun({ runId: 'run-adv-reg', confirmSettled: true });
    assert.equal(haltedFg.status, 'halted_unsettled');
    assert.equal(haltedFg.snapshot.run.executionPhase, 'final_gate');
    assert.match(prepConfirmedPrompt, /dirty-prep\.txt/);
    assert.doesNotMatch(prepConfirmedPrompt, /clean worktree/);

    // Resume final_gate with --confirm-settled -> approve_completion succeeds!
    const completed = await runner.resumeRun({ runId: 'run-adv-reg', confirmSettled: true, landToTargetBranch: true });
    assert.equal(completed.status, 'completed');
    assert.equal(completed.landed, true);
    assert.match(fgConfirmedPrompt, /"action": "approve_completion"/);
    assert.match(fgConfirmedPrompt, /Verification Results/);

    // Preparation-to-execution observability invariants:
    // 1. Preserved preparation changes attempt is tagged preserved_changes & linked to its invocation.
    const invocations = store.listInvocations('run-adv-reg');
    const decisionCalls = store.listDecisionCalls('run-adv-reg');
    const preservedAttempts = completed.snapshot.attempts.filter((a) => a.attemptKind === 'preserved_changes');
    assert.equal(preservedAttempts.length, 1);
    assert.ok(preservedAttempts[0]!.invocationId, 'preserved preparation attempt must link to invocationId');
    assert.equal(
      invocations.some((inv) => inv.invocationId === preservedAttempts[0]!.invocationId),
      true,
    );
    // 2. Preserved attempt does not inflate worker.calls or worker.usageMissingCalls.
    const usageSummary = summarizeRunUsageByRole(completed.snapshot, decisionCalls);
    assert.equal(usageSummary.preservedChangesAttempts, 1);
    assert.equal(usageSummary.worker.calls, 1);
    assert.equal(usageSummary.worker.usageMissingCalls, 1);
    // 3. begin_execution Jev decision persists durationMs.
    const beginExecCall = decisionCalls.find(
      (c) => (c.decisionJson as { action?: string } | null)?.action === 'begin_execution',
    );
    assert.ok(beginExecCall, 'begin_execution decision call must exist');
    assert.equal(typeof beginExecCall.durationMs, 'number');
    assert.ok(beginExecCall.durationMs! >= 0);
  } finally {
    store.close();
  }
});

test('Pass 2 P1 regression: mid-final_gate crash (:final_gate:verify) + --confirm-settled never bypasses finalGateCommands', async () => {
  const repo = await createRepo('relay-fg-crash-');
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'relay-fg-crash-state-'));
  const store = new RunStore(path.join(stateDir, 'relay.sqlite'));

  let jevCalls = 0;
  let sawApproveAllowedBeforeFinalGate = false;
  let finalGateRan = false;

  const contract = normalizeTaskContract({
    taskId: 'fg-crash',
    objective: 'Ensure finalGateCommands cannot be bypassed after crash',
    slices: [{ sliceId: 's1', objective: 'Update app.txt', verificationCommands: ['node -e "process.exit(0)"'] }],
    finalGateCommands: ['node -e "const fs=require(\'node:fs\'); if (!fs.readFileSync(\'app.txt\',\'utf8\').includes(\'final-ok\')) process.exit(1)"'],
  });

  const adapter: WorkerAdapter = {
    async runTurn(input) {
      await writeFile(path.join(input.cwd, 'app.txt'), 'final-ok\n', 'utf8');
      return {
        runId: input.runId,
        threadId: 'thr-fg-crash',
        turnId: 'turn-1',
        status: 'completed',
        turnSettled: true,
        rawMessage: JSON.stringify({ status: 'ready', summary: 'Updated app.txt' }),
        signalStatus: 'valid',
        signal: { status: 'ready', summary: 'Updated app.txt' },
        usage: null,
        executionError: null,
      };
    },
  };

  try {
    // 1. Run slice 1 and simulate a hard crash right after :final_gate:verify is set (before finalGate finishes)
    const crashingRunner = new LoopRunner({
      store,
      adapter,
      jevJudge: { async judge() { return { action: 'approve_completion', summary: 'unused' }; } },
      factCollector: {
        async runChecks(input) {
          if (input.phase === 'final_gate') {
            throw new Error('simulated_sigkill_during_final_gate');
          }
          return {
            phase: 'slice',
            allPassed: true,
            allSettled: true,
            checks: [{
              command: input.specs[0]!.command,
              exitCode: 0,
              timedOut: false,
              processSettled: true,
              durationMs: 1,
              stdoutExcerpt: '',
              stderrExcerpt: '',
              passed: true,
            }],
          };
        },
      },
    });

    await assert.rejects(
      () => crashingRunner.startRun({
        runId: 'run-fg-crash',
        repoRoot: repo,
        contract,
        worktreesRoot: path.join(stateDir, 'worktrees'),
      }),
      /simulated_sigkill_during_final_gate/,
    );

    const crashed = store.getRun('run-fg-crash');
    assert.ok(crashed);
    assert.equal(crashed.executionPhase, 'final_gate');
    assert.match(crashed.inFlightAttemptId ?? '', /:final_gate:verify$/);

    // 2. Resume with --confirm-settled: MUST NOT dispatch final_acceptance_review before finalGateCommands pass!
    const recoveryRunner = new LoopRunner({
      store,
      adapter,
      factCollector: {
        async runChecks(input) {
          if (input.phase === 'final_gate') finalGateRan = true;
          return {
            phase: input.phase,
            allPassed: true,
            allSettled: true,
            checks: [{
              command: input.specs[0]!.command,
              exitCode: 0,
              timedOut: false,
              processSettled: true,
              durationMs: 1,
              stdoutExcerpt: '',
              stderrExcerpt: '',
              passed: true,
            }],
          };
        },
      },
      jevJudge: {
        async judge(input): Promise<JevDecision> {
          jevCalls += 1;
          if (jevCalls === 1) {
            if (input.context.trigger === 'final_acceptance_review') {
              sawApproveAllowedBeforeFinalGate = true;
            }
            assert.equal(input.context.trigger, 'resumed_after_confirmed_settlement');
            return { action: 'continue_session', directive: 'Re-verify final gate cleanly.' };
          }
          assert.equal(input.context.trigger, 'final_acceptance_review');
          return { action: 'approve_completion', summary: 'Verified after real finalGate.' };
        },
      },
    });

    const completed = await recoveryRunner.resumeRun({ runId: 'run-fg-crash', confirmSettled: true });
    assert.equal(sawApproveAllowedBeforeFinalGate, false, 'final_acceptance_review must not run before finalGateCommands');
    assert.equal(finalGateRan, true, 'finalGateCommands must actually run before completion');
    assert.equal(completed.status, 'completed');
  } finally {
    store.close();
  }
});

test('PR #41 Codex review regressions: draftContract renders slices/verification and mid-investigation crash blocks worker until --confirm-settled', async () => {
  // 1. Draft contract rendering includes slices, targetPaths, verificationCommands, skipVerification, and finalGateCommands
  const draft = normalizeTaskContract({
    taskId: 'draft-check',
    objective: 'Verify draft structured fields',
    slices: [
      {
        sliceId: 's1-core',
        title: 'Core Change',
        objective: 'Implement core logic',
        targetPaths: ['src/core/x.ts'],
        verificationCommands: [{ command: 'npm run verify-s1', timeoutMs: 12_000 }],
      },
      {
        sliceId: 's2-docs',
        objective: 'Update docs',
        skipVerification: true,
      },
    ],
    finalGateCommands: ['npm run verify-final-all'],
  });
  const draftPrompt = renderRunContext({
    executionPhase: 'preparation',
    target: 'jev',
    runId: 'run-draft-render',
    requestText: 'Review this draft',
    requestSource: 'inline',
    draftContract: draft,
    startBaselineSha: 'abc123',
    verifiedCheckpointSha: null,
    conditionalNotes: [],
    directive: 'Review draft',
  });
  assert.match(draftPrompt, /s1-core — Core Change/);
  assert.match(draftPrompt, /Implement core logic/);
  assert.match(draftPrompt, /src\/core\/x\.ts/);
  assert.match(draftPrompt, /npm run verify-s1/);
  assert.match(draftPrompt, /timeoutMs=12000/);
  assert.match(draftPrompt, /s2-docs/);
  assert.match(draftPrompt, /skipVerification=true/);
  assert.match(draftPrompt, /npm run verify-final-all/);

  // 2. Mid-investigation interruption during slice_execution persists in-flight guard & needsJevOnResume
  const repo = await createRepo('relay-inv-crash-');
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'relay-inv-crash-state-'));
  const store = new RunStore(path.join(stateDir, 'relay.sqlite'));

  let workerCalls = 0;
  let jevTriggers: string[] = [];

  const contract = normalizeTaskContract({
    taskId: 'inv-crash',
    objective: 'Guard mid-investigation crash',
    slices: [{ sliceId: 's1', objective: 'Update app.txt', skipVerification: true }],
  });

  const adapter: WorkerAdapter = {
    async runTurn(input) {
      workerCalls += 1;
      if (workerCalls === 1) {
        return {
          runId: input.runId,
          threadId: 'thr-inv-crash',
          turnId: 'turn-1',
          status: 'completed',
          turnSettled: true,
          rawMessage: JSON.stringify({ status: 'question', summary: 'Need repo check' }),
          signalStatus: 'valid',
          signal: { status: 'question', summary: 'Need repo check' },
          usage: null,
          executionError: null,
        };
      }
      await writeFile(path.join(input.cwd, 'app.txt'), 'done-after-inv\n', 'utf8');
      return {
        runId: input.runId,
        threadId: 'thr-inv-crash',
        turnId: 'turn-2',
        status: 'completed',
        turnSettled: true,
        rawMessage: JSON.stringify({ status: 'ready', summary: 'Done' }),
        signalStatus: 'valid',
        signal: { status: 'ready', summary: 'Done' },
        usage: null,
        executionError: null,
      };
    },
  };

  try {
    // Simulate a hard crash inside investigationRunner (before finishInvestigationCall runs)
    // by inspecting DB state while investigate() is in-flight, then aborting without settling.
    let inFlightObserved: string | null = null;
    let needsJevObserved = false;

    const runner1 = new LoopRunner({
      store,
      adapter,
      jevJudge: {
        async judge(input): Promise<JevDecision> {
          jevTriggers.push(input.context.trigger ?? '');
          return { action: 'investigate', directive: 'Inspect existing config' };
        },
      },
      investigationRunner: {
        async investigate(input) {
          const midRun = store.getRun(input.runId);
          inFlightObserved = midRun?.inFlightAttemptId ?? null;
          needsJevObserved = midRun?.needsJevOnResume ?? false;
          // Return unsettled to simulate abrupt interruption where settlement was not confirmed
          return { ok: false, report: null, rawText: null, errorMessage: 'sigkill_mid_investigation', turnSettled: false };
        },
      },
    });

    const halted = await runner1.startRun({
      runId: 'run-inv-crash',
      repoRoot: repo,
      contract,
      worktreesRoot: path.join(stateDir, 'worktrees'),
    });
    assert.match(inFlightObserved ?? '', /:investigation$/);
    assert.equal(needsJevObserved, true);
    assert.equal(halted.status, 'halted_unsettled');
    assert.match(halted.snapshot.run.inFlightAttemptId ?? '', /:investigation$/);
    assert.equal(halted.snapshot.run.needsJevOnResume, true);
    assert.equal(workerCalls, 1);

    // Also simulate raw SIGKILL state (status still 'running', in_flight_attempt_id still set)
    store.updateRunState({ runId: 'run-inv-crash', status: 'running', haltReason: null });

    // Resume WITHOUT --confirm-settled: MUST NOT run worker; must inspect read-only & halt unsettled!
    const runner2 = new LoopRunner({
      store,
      adapter,
      jevJudge: {
        async judge(input): Promise<JevDecision> {
          jevTriggers.push(input.context.trigger ?? '');
          if (input.context.trigger === 'unsettled_resume_inspection') {
            return { action: 'pause_blocked', reason: 'Waiting for settlement confirmation' };
          }
          if (input.context.trigger === 'final_acceptance_review') {
            return { action: 'approve_completion', summary: 'Completed cleanly.' };
          }
          return { action: 'continue_session', directive: 'Proceed to update app.txt.' };
        },
      },
    });

    const inspected = await runner2.resumeRun({ runId: 'run-inv-crash' });
    assert.equal(inspected.status, 'halted_unsettled');
    assert.equal(workerCalls, 1, 'Worker must NOT execute before --confirm-settled');

    // Resume WITH --confirm-settled: routes to Jev FIRST, then worker, then completes!
    const completed = await runner2.resumeRun({ runId: 'run-inv-crash', confirmSettled: true });
    assert.equal(completed.status, 'completed');
    assert.equal(workerCalls, 2);
    assert.deepEqual(jevTriggers, [
      'worker_question',
      'unsettled_resume_inspection',
      'resumed_after_confirmed_settlement',
      'final_acceptance_review',
    ]);
  } finally {
    store.close();
  }
});

test('Core P1 regression: thrown error from investigate() preserves in-flight marker, halts unsettled, and blocks worker until --confirm-settled', async () => {
  const repo = await createRepo('relay-inv-throw-');
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'relay-inv-throw-state-'));
  const store = new RunStore(path.join(stateDir, 'relay.sqlite'));

  const contract = normalizeTaskContract({
    taskId: 'inv-throw-unsettled',
    objective: 'Ensure thrown investigation error does not fabricate turnSettled=true',
    slices: [{ sliceId: 's1', objective: 'Update app.txt', verificationCommands: ['node -e "process.exit(0)"'] }],
    finalGateSkipVerification: true,
  });

  let workerCalls = 0;
  const adapter: WorkerAdapter = {
    async runTurn(input) {
      workerCalls += 1;
      if (workerCalls === 1) {
        return {
          runId: input.runId,
          threadId: 'thr-inv-throw',
          turnId: 'turn-1',
          status: 'completed',
          turnSettled: true,
          rawMessage: JSON.stringify({ status: 'question', summary: 'Need investigation', question: 'Need investigation before editing' }),
          signalStatus: 'valid',
          signal: { status: 'question', summary: 'Need investigation', question: 'Need investigation before editing' },
          usage: null,
          executionError: null,
        };
      }
      await writeFile(path.join(input.cwd, 'app.txt'), 'updated-after-confirm\n', 'utf8');
      return {
        runId: input.runId,
        threadId: 'thr-inv-throw',
        turnId: `turn-${workerCalls}`,
        status: 'completed',
        turnSettled: true,
        rawMessage: JSON.stringify({ status: 'ready', summary: 'Updated app.txt' }),
        signalStatus: 'valid',
        signal: { status: 'ready', summary: 'Updated app.txt' },
        usage: null,
        executionError: null,
      };
    },
  };

  try {
    const runner1 = new LoopRunner({
      store,
      adapter,
      jevJudge: {
        async judge(): Promise<JevDecision> {
          return { action: 'investigate', directive: 'Inspect repo state' };
        },
      },
      investigationRunner: {
        async investigate() {
          throw new Error('investigation_runner_spawn_boom');
        },
      },
    });

    const halted = await runner1.startRun({
      runId: 'run-inv-throw',
      repoRoot: repo,
      contract,
      worktreesRoot: path.join(stateDir, 'worktrees'),
    });

    assert.equal(halted.status, 'halted_unsettled');
    assert.equal(halted.snapshot.run.haltReason, 'investigation_runner_spawn_boom');
    assert.match(halted.snapshot.run.inFlightAttemptId ?? '', /:investigation$/);
    assert.equal(workerCalls, 1, 'Worker must NOT run again after unsettled investigation throw');

    const invCalls = store.listInvestigationCalls('run-inv-throw');
    assert.equal(invCalls.length, 1);
    assert.equal(invCalls[0]!.errorMessage, 'investigation_runner_spawn_boom');

    // Resume WITHOUT --confirm-settled must remain halted_unsettled and block worker execution
    const runner2 = new LoopRunner({
      store,
      adapter,
      jevJudge: {
        async judge(input): Promise<JevDecision> {
          if (input.context.trigger === 'unsettled_resume_inspection') {
            return { action: 'pause_blocked', reason: 'Awaiting settlement confirmation' };
          }
          if (input.context.trigger === 'final_acceptance_review') {
            return { action: 'approve_completion', summary: 'Completed after confirmation' };
          }
          return { action: 'continue_session', directive: 'Proceed to update app.txt' };
        },
      },
    });

    const inspected = await runner2.resumeRun({ runId: 'run-inv-throw' });
    assert.equal(inspected.status, 'halted_unsettled');
    assert.equal(workerCalls, 1, 'Worker must remain blocked until --confirm-settled');

    // Resume WITH --confirm-settled clears unsettled gate and completes
    const completed = await runner2.resumeRun({ runId: 'run-inv-throw', confirmSettled: true });
    assert.equal(completed.status, 'completed');
    assert.equal(workerCalls, 2);
  } finally {
    store.close();
  }
});
