import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { loadTaskContractFromDir, normalizeTaskContract } from '../src/contracts/task-contract.js';
import { parseWorkerSignal } from '../src/contracts/worker-contract.js';
import { parseJevDecision } from '../src/core/jev-judge.js';
import { ModelGateway } from '../src/core/model-gateway.js';
import { renderRunContext } from '../src/core/run-context.js';
import { RunStore } from '../src/storage/run-store.js';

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

test('TaskContract: js-yaml preserves colons in commands and fails closed on missing/mismatched/empty checks', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'relay-v2-contract-'));
  t.after(() => safeRm(dir));

  await writeFile(path.join(dir, 'SOT.md'), [
    '## Objective',
    'Ship feature cleanly',
    '## Acceptance Criteria',
    '- AC_SENTINEL',
    '## Constraints',
    '- CONSTRAINT_SENTINEL',
    '## Non-Goals',
    '- NONGOAL_SENTINEL',
  ].join('\n'));
  await writeFile(path.join(dir, 'ExecPlan.md'), '## Slice 1: s1 — Feature\n- objective: build\n');

  await assert.rejects(() => loadTaskContractFromDir(dir), /verification_contract_missing/);

  await writeFile(path.join(dir, 'verification-contract.yaml'), [
    'slices:',
    '  s1:',
    '    commands:',
    '      - npm run test:unit',
    'finalGate:',
    '  commands:',
    '    - npm run test:integration',
  ].join('\n'));
  const contract = await loadTaskContractFromDir(dir);
  assert.equal(contract.slices[0]?.verificationCommands[0]?.command, 'npm run test:unit');
  assert.equal(contract.finalGateCommands[0]?.command, 'npm run test:integration');

  await writeFile(path.join(dir, 'verification-contract.yaml'), [
    'slices:',
    '  wrong-id:',
    '    commands:',
    '      - npm test',
  ].join('\n'));
  await assert.rejects(() => loadTaskContractFromDir(dir), /verification_contract_unknown_slice:wrong-id/);

  await writeFile(path.join(dir, 'verification-contract.yaml'), [
    'slices:',
    '  s1:',
    '    commands: []',
  ].join('\n'));
  await assert.rejects(() => loadTaskContractFromDir(dir), /verification_commands_empty:s1/);

  await writeFile(path.join(dir, 'verification-contract.yaml'), [
    'slices:',
    '  s1:',
    '    skipVerification: true',
    '    commands: []',
  ].join('\n'));
  const skipped = await loadTaskContractFromDir(dir);
  assert.equal(skipped.slices[0]?.skipVerification, true);
});

test('WorkerSignal & JevDecision: action-minimal parsing rejects impossible combinations', () => {
  const validSignal = parseWorkerSignal('```json\n{"status":"ready","summary":"Done"}\n```');
  assert.equal(validSignal.signalStatus, 'valid');
  assert.deepEqual(validSignal.signal, { status: 'ready', summary: 'Done' });

  const invalidSignal = parseWorkerSignal('Plain natural language without JSON');
  assert.equal(invalidSignal.signalStatus, 'invalid');
  assert.equal(invalidSignal.signal, null);

  // Valid JevDecision variants (wrapped and direct)
  const cont = parseJevDecision(JSON.stringify({
    decision: { action: 'continue_session', directive: 'Fix import', note: null },
  }));
  assert.deepEqual(cont, { action: 'continue_session', directive: 'Fix import' });

  const pivot = parseJevDecision(JSON.stringify({
    decision: {
      action: 'new_session',
      workspace: 'restore_checkpoint',
      directive: 'Retry cleanly',
      note: { approach: 'cache', condition: 'stale', revisitIf: 'cache required' },
    },
  }));
  assert.equal(pivot.action, 'new_session');
  if (pivot.action === 'new_session') {
    assert.equal(pivot.workspace, 'restore_checkpoint');
    assert.equal(pivot.note?.revisitIf, 'cache required');
  }

  const ask = parseJevDecision(JSON.stringify({ action: 'ask_user', question: 'Confirm API?' }));
  assert.deepEqual(ask, { action: 'ask_user', question: 'Confirm API?' });

  const paused = parseJevDecision(JSON.stringify({ action: 'pause_blocked', reason: 'Quota exhausted' }));
  assert.deepEqual(paused, { action: 'pause_blocked', reason: 'Quota exhausted' });

  // Impossible combinations MUST be rejected
  assert.throws(
    () => parseJevDecision(JSON.stringify({
      decision: { action: 'ask_user', question: 'Q?', workspace: 'restore_checkpoint' },
    })),
    /jev_decision_unexpected_field:workspace/,
  );
  assert.throws(
    () => parseJevDecision(JSON.stringify({
      decision: { action: 'continue_session', directive: 'Go', workspace: 'restore_checkpoint' },
    })),
    /jev_decision_unexpected_field:workspace/,
  );
});

test('ModelGateway & RunContext: shared budget gate counts all model calls and RunContext preserves contract & facts', async (t) => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'relay-v2-gateway-'));
  const store = new RunStore(path.join(stateDir, 'relay.sqlite'));
  t.after(async () => {
    store.close();
    await safeRm(stateDir);
  });

  const contract = normalizeTaskContract({
    taskId: 'gw-test',
    objective: 'Shared budget test',
    acceptanceCriteria: ['AC_ONE'],
    constraints: ['CONSTRAINT_ONE'],
    nonGoals: ['NONGOAL_ONE'],
    slices: [{ sliceId: 's1', objective: 'Do s1', skipVerification: true }],
  });

  const ctxText = renderRunContext({
    target: 'jev',
    contract,
    activeSlice: contract.slices[0]!,
    completedSliceIds: [],
    startBaselineSha: 'aaa',
    verifiedCheckpointSha: 'bbb',
    contextTokens: 42000,
    independentBoundary: true,
    conditionalNotes: [{ approach: 'A', condition: 'C', revisitIf: 'R' }],
    directive: 'Decide next step',
  });
  for (const sentinel of ['AC_ONE', 'CONSTRAINT_ONE', 'NONGOAL_ONE', '42000', 'Independent Boundary: true', 'Revisit only if: R']) {
    assert.ok(ctxText.includes(sentinel), `Expected RunContext to include ${sentinel}`);
  }

  store.createRun({
    runId: 'gw-run',
    repoRoot: stateDir,
    contractDir: null,
    contract,
    targetBranch: 'main',
    worktreePath: stateDir,
    runBranch: 'relay/run/gw-run',
    startBaselineSha: 'aaa',
    initialPrompt: ctxText,
  });

  const gateway = new ModelGateway({
    store,
    budget: { maxSliceModelCalls: 2, maxTotalModelCalls: 3 },
  });

  const call1 = await gateway.invoke({ runId: 'gw-run', sliceId: 's1' }, async () => 'worker');
  assert.equal(call1.allowed, true);
  const call2 = await gateway.invoke({ runId: 'gw-run', sliceId: 's1' }, async () => 'jev');
  assert.equal(call2.allowed, true);
  const call3 = await gateway.invoke({ runId: 'gw-run', sliceId: 's1' }, async () => 'blocked');
  assert.equal(call3.allowed, false);
  if (!call3.allowed) {
    assert.equal(call3.reason, 'max_slice_model_calls_exceeded');
    assert.equal(call3.totalModelCalls, 2);
    assert.equal(call3.sliceModelCalls, 2);
  }

  // Starting a new continuous loop window (e.g. human-approved resume) allows new calls
  // while preserving cumulative counts in RunStore.
  gateway.resetLoopWindow();
  const call4 = await gateway.invoke({ runId: 'gw-run', sliceId: 's1' }, async () => 'resumed-worker');
  assert.equal(call4.allowed, true);
  if (call4.allowed) {
    assert.equal(call4.totalModelCalls, 3);
    assert.equal(call4.sliceModelCalls, 3);
  }
});
