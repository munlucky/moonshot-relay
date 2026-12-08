import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runRelayCli } from '../src/cli/relay.js';
import type { WorkerAdapter } from '../src/contracts/worker-contract.js';
import {
  getAllowedJevActions,
  parseJevDecision,
  type JevDecision,
  type JevJudge,
} from '../src/core/jev-judge.js';
import { renderRunContext } from '../src/core/run-context.js';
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

test('consult_advisor is exposed only when allowAdvisorEscalation=true and rejected otherwise', () => {
  const withoutAdvisor = getAllowedJevActions({ executionPhase: 'preparation', allowAdvisorEscalation: false });
  assert.equal(withoutAdvisor.includes('consult_advisor'), false);

  const withAdvisor = getAllowedJevActions({ executionPhase: 'preparation', allowAdvisorEscalation: true });
  assert.equal(withAdvisor.includes('consult_advisor'), true);

  assert.throws(
    () => parseJevDecision(
      JSON.stringify({ decision: { action: 'consult_advisor', question: 'Need help' } }),
      { allowedActions: withoutAdvisor },
    ),
    /jev_decision_action_not_allowed:consult_advisor/,
  );

  const parsed = parseJevDecision(
    JSON.stringify({ decision: { action: 'consult_advisor', question: 'Resolve conflicting ADR' } }),
    { allowedActions: withAdvisor },
  );
  assert.deepEqual(parsed, { action: 'consult_advisor', question: 'Resolve conflicting ADR' });
});

test('Stage 4 role-based models, consult_advisor escalation, mid-escalation failure resume directly at advisor, and usage telemetry', async () => {
  const repo = await createRepo('relay-advisor-');
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'relay-advisor-state-'));
  const requestPath = path.join(stateDir, 'req.md');
  await writeFile(requestPath, 'Refactor storage layout with conflicting ADR.\n', 'utf8');

  const seenJudgeCalls: Array<{
    model: string | null | undefined;
    effort: string | null | undefined;
    allowAdvisor: boolean | undefined;
    advisorQuestion: string | null | undefined;
  }> = [];
  const seenWorkerModels: Array<{ model: string | undefined; effort: string | undefined }> = [];

  let judgeStep = 0;
  const jevJudge: JevJudge = {
    async judge(input): Promise<JevDecision> {
      judgeStep += 1;
      seenJudgeCalls.push({
        model: input.model,
        effort: input.effort,
        allowAdvisor: input.context.allowAdvisorEscalation,
        advisorQuestion: input.context.advisorEscalationQuestion,
      });

      if (judgeStep === 1) {
        // Base Jev escalates to advisor
        input.onUsage?.({ inputTokens: 100, cachedInputTokens: 0, outputTokens: 20, contextTokens: 120 });
        return {
          action: 'consult_advisor',
          question: 'ADR-1 says SQLite, ADR-2 says JSON file. Which approach fits existing code?',
        };
      }
      if (judgeStep === 2) {
        // First advisor call fails -> paused_judge_unavailable; pendingAdvisorQuestion must persist!
        assert.equal(input.model, 'model-advisor-pro');
        assert.equal(input.effort, 'high');
        assert.equal(input.context.allowAdvisorEscalation, false);
        assert.match(renderRunContext(input.context), /ADR-1 says SQLite, ADR-2 says JSON file/);
        throw new Error('advisor_503_transient');
      }
      if (judgeStep === 3) {
        // Resume MUST go directly to advisor (NOT restart from base Jev!)
        assert.equal(input.model, 'model-advisor-pro');
        assert.equal(input.effort, 'high');
        assert.equal(input.context.allowAdvisorEscalation, false);
        assert.equal(
          input.context.advisorEscalationQuestion,
          'ADR-1 says SQLite, ADR-2 says JSON file. Which approach fits existing code?',
        );
        input.onUsage?.({ inputTokens: 300, cachedInputTokens: 50, outputTokens: 80, contextTokens: 380 });
        return {
          action: 'begin_execution',
          contract: {
            taskId: 'advisor-e2e',
            objective: 'Use SQLite storage layout',
            slices: [{ sliceId: 's1', objective: 'Write sqlite marker', skipVerification: true }],
          },
        };
      }
      // Final acceptance review runs on base Jev again (not stuck on advisor!)
      assert.equal(input.model, 'model-jev-base');
      assert.equal(input.effort, 'low');
      assert.equal(input.context.allowAdvisorEscalation, true);
      input.onUsage?.({ inputTokens: 80, cachedInputTokens: 0, outputTokens: 15, contextTokens: 95 });
      return { action: 'approve_completion', summary: 'SQLite layout verified.' };
    },
  };

  const adapter: WorkerAdapter = {
    async runTurn(input) {
      seenWorkerModels.push({ model: input.model, effort: input.effort });
      await writeFile(path.join(input.cwd, 'app.txt'), 'sqlite-layout\n', 'utf8');
      return {
        runId: input.runId,
        threadId: 'thr-adv-1',
        turnId: 'turn-1',
        status: 'completed',
        turnSettled: true,
        rawMessage: JSON.stringify({ status: 'ready', summary: 'Implemented sqlite layout' }),
        signalStatus: 'valid',
        signal: { status: 'ready', summary: 'Implemented sqlite layout' },
        usage: { inputTokens: 50, cachedInputTokens: null, outputTokens: 30, contextTokens: 80 },
        executionError: null,
      };
    },
  };

  // 1. Run via CLI with role-specific models -> base Jev escalates -> advisor fails -> paused_judge_unavailable
  const firstRun = await runRelayCli(
    [
      'run',
      '--repo', repo,
      '--request-file', requestPath,
      '--state-dir', stateDir,
      '--run-id', 'run-adv-1',
      '--worker-model', 'model-worker-fast',
      '--worker-effort', 'medium',
      '--jev-model', 'model-jev-base',
      '--jev-effort', 'low',
      '--advisor-model', 'model-advisor-pro',
      '--advisor-effort', 'high',
      '--json',
    ],
    { adapter, jevJudge, emitOutput: () => {}, emitError: () => {} },
  );
  assert.equal(firstRun.exitCode, 1);

  // 2. Resume without repeating model flags -> role models inherited, resumes directly at advisor, completes & lands!
  const resumed = await runRelayCli(
    [
      'resume',
      '--run-id', 'run-adv-1',
      '--state-dir', stateDir,
      '--land',
      '--json',
    ],
    { adapter, jevJudge, emitOutput: () => {}, emitError: () => {} },
  );
  assert.equal(resumed.exitCode, 0);
  assert.equal(await readFile(path.join(repo, 'app.txt'), 'utf8'), 'sqlite-layout\n');

  // Verify exact model routing per role
  assert.deepEqual(seenWorkerModels, [{ model: 'model-worker-fast', effort: 'medium' }]);
  assert.equal(seenJudgeCalls.length, 4);
  assert.equal(seenJudgeCalls[0]?.model, 'model-jev-base');
  assert.equal(seenJudgeCalls[1]?.model, 'model-advisor-pro');
  assert.equal(seenJudgeCalls[2]?.model, 'model-advisor-pro');
  assert.equal(seenJudgeCalls[3]?.model, 'model-jev-base');

  // Verify decision_calls chain and usage persistence in SQLite
  const store = new RunStore(path.join(stateDir, 'relay.sqlite'));
  try {
    const snap = store.getRunSnapshot('run-adv-1');
    assert.ok(snap);
    assert.equal(snap.run.pendingAdvisorQuestion, null);
    assert.equal(snap.run.pendingAdvisorParentCallId, null);
    assert.deepEqual(snap.run.roleModels, {
      workerModel: 'model-worker-fast',
      workerEffort: 'medium',
      jevModel: 'model-jev-base',
      jevEffort: 'low',
      advisorModel: 'model-advisor-pro',
      advisorEffort: 'high',
    });

    const calls = store.listDecisionCalls('run-adv-1');
    assert.equal(calls.length, 4);
    assert.equal(calls[0]?.role, 'jev');
    assert.equal(calls[0]?.usage?.contextTokens, 120);
    assert.equal(calls[1]?.role, 'advisor');
    assert.equal(calls[1]?.parentCallId, calls[0]?.callId);
    assert.match(calls[1]?.errorMessage ?? '', /advisor_503_transient/);
    assert.equal(calls[2]?.role, 'advisor');
    assert.equal(calls[2]?.parentCallId, calls[0]?.callId);
    assert.equal(calls[2]?.usage?.contextTokens, 380);
    assert.equal(calls[3]?.role, 'jev');
    assert.equal(calls[3]?.usage?.contextTokens, 95);
  } finally {
    store.close();
  }
});
