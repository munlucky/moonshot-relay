import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { normalizeTaskContract } from '../src/contracts/task-contract.js';
import { RunStore } from '../src/storage/run-store.js';
import {
  createRunWorktree,
  landCommitToTargetBranch,
  parsePorcelainZPaths,
} from '../src/workspace/run-worktree.js';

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
  git(dir, ['config', 'user.name', 'Relay Test']);
  git(dir, ['config', 'user.email', 'relay@example.invalid']);
  await writeFile(path.join(dir, 'value.txt'), 'base');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'initial']);
  return dir;
};

test('Worktree: lossless -z paths, settled commit guard, checkpoint restore, squash tree identity, and multi-worktree landing safety', async (t) => {
  assert.deepEqual(
    parsePorcelainZPaths(' M value.txt\0?? dir/my file.txt\0R  new.txt\0old.txt\0'),
    ['dir/my file.txt', 'new.txt', 'value.txt'],
  );
  // A backslash can be part of a real POSIX path and must not be rewritten.
  assert.deepEqual(
    parsePorcelainZPaths('?? weird\\name.txt\0 M src/a.ts\0'),
    ['src/a.ts', 'weird\\name.txt'],
  );

  const mainRepo = await createRepo('relay-v2-wt-main-');
  const devDir = await mkdtemp(path.join(os.tmpdir(), 'relay-v2-wt-dev-'));
  const devRepo = path.join(devDir, 'dev');
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'relay-v2-wt-state-'));
  git(mainRepo, ['worktree', 'add', '-b', 'dev', devRepo]);

  t.after(async () => {
    await safeRm(stateDir);
    await safeRm(devDir);
    await safeRm(mainRepo);
  });

  const wt = await createRunWorktree({
    repoRoot: mainRepo,
    runId: 'wt-run-1',
    worktreesRoot: path.join(stateDir, 'wt'),
  });

  await writeFile(path.join(wt.worktreePath, 'value.txt'), 'changed');
  await mkdir(path.join(wt.worktreePath, 'dir'), { recursive: true });
  await writeFile(path.join(wt.worktreePath, 'dir', 'my file.txt'), 'spaces');
  assert.deepEqual(wt.getStatusChangedPaths(), ['dir/my file.txt', 'value.txt']);

  // Unsettled commit MUST throw
  assert.throws(
    () => wt.commitSettledAttempt({ settled: false, sliceId: 's1', attemptNumber: 1 }),
    /unsettled_git_mutation_forbidden/,
  );

  const a1 = wt.commitSettledAttempt({ settled: true, sliceId: 's1', attemptNumber: 1 });
  assert.equal(a1.hasTreeChanges, true);
  wt.markVerifiedCheckpoint(a1.attemptCommitSha);

  // Failed attempt 2 with untracked file -> preserved in git ref even after restoreToCheckpoint
  await writeFile(path.join(wt.worktreePath, 'scratch.tmp'), 'failed-artifact');
  const a2 = wt.commitSettledAttempt({ settled: true, sliceId: 's2', attemptNumber: 2 });
  const restored = wt.restoreToCheckpoint();
  assert.equal(restored.restoredToSha, a1.attemptCommitSha);
  assert.equal(existsSync(path.join(wt.worktreePath, 'scratch.tmp')), false);
  assert.equal(git(wt.worktreePath, ['show', `${a2.attemptCommitSha}:scratch.tmp`]), 'failed-artifact');

  // Squash verifies HEAD^{tree} identity and refuses landing when target branch is checked out in another worktree
  const squash = wt.squashCommitsForLanding({ commitMessage: 'feat: squash' });
  assert.equal(squash.landed, false);
  const crossLand = landCommitToTargetBranch({
    repoRoot: devRepo,
    startBaselineSha: wt.startBaselineSha,
    finalCommitSha: squash.finalCommitSha,
    targetBranch: 'main',
  });
  assert.equal(crossLand.landed, false);
  assert.equal(crossLand.reason, 'target_checked_out_in_other_worktree');

  // Landing into mainRepo itself succeeds
  const directLand = landCommitToTargetBranch({
    repoRoot: mainRepo,
    startBaselineSha: wt.startBaselineSha,
    finalCommitSha: squash.finalCommitSha,
    targetBranch: 'main',
  });
  assert.equal(directLand.landed, true);
  assert.equal(await readFile(path.join(mainRepo, 'value.txt'), 'utf8'), 'changed');
});

test('RunStore: persists in_flight_attempt_id, model calls, executionPhase, and Jev report in SQLite WAL', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'relay-v2-store-'));
  const store = new RunStore(path.join(dir, 'relay.sqlite'));
  t.after(async () => {
    store.close();
    await safeRm(dir);
  });

  const contract = normalizeTaskContract({
    taskId: 'store-test',
    objective: 'Check persistence',
    slices: [{ sliceId: 's1', objective: 'One', skipVerification: true }],
  });

  store.createRun({
    runId: 'run-store-1',
    repoRoot: dir,
    contractDir: null,
    contract,
    targetBranch: 'main',
    worktreePath: dir,
    runBranch: 'relay/run/run-store-1',
    startBaselineSha: 'abc',
    initialPrompt: 'go',
    model: 'my-model',
    effort: 'high',
  });

  store.setInFlightAttempt('run-store-1', 'attempt-in-flight');
  store.incrementModelCall('run-store-1', 's1');
  store.updateRunState({
    runId: 'run-store-1',
    lastJevReport: { mode: 'read_only_unsettled_inspection', recommendation: 'keep' },
  });

  const snap = store.getRunSnapshot('run-store-1');
  assert.ok(snap);
  assert.equal(snap.run.inFlightAttemptId, 'attempt-in-flight');
  assert.equal(snap.run.totalModelCalls, 1);
  assert.equal(snap.slices[0]?.modelCalls, 1);
  assert.equal(snap.run.model, 'my-model');
  assert.equal(snap.run.effort, 'high');
  assert.deepEqual(snap.run.lastJevReport, { mode: 'read_only_unsettled_inspection', recommendation: 'keep' });
});
