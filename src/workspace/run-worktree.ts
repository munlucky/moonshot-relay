import { spawnSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';

export interface GitCommandResult {
  status: number;
  stdout: string;
  stderr: string;
}

export interface CreateRunWorktreeOptions {
  repoRoot: string;
  runId: string;
  worktreesRoot?: string;
  baseRef?: string;
}

export interface OpenRunWorktreeOptions {
  repoRoot: string;
  runId: string;
  worktreePath: string;
  runBranch: string;
  startBaselineSha: string;
  verifiedCheckpointSha: string | null;
}

export interface CommitSettledAttemptInput {
  settled: boolean;
  sliceId: string;
  attemptNumber: number;
  message?: string;
}

export interface CommitSettledAttemptResult {
  attemptCommitSha: string;
  parentCommitSha: string;
  attemptRef: string;
  changedPaths: string[];
  hasTreeChanges: boolean;
}

export interface RestoreCheckpointResult {
  restoredToSha: string;
}

export interface SquashLandingInput {
  commitMessage: string;
  landToTargetBranch?: boolean;
  targetBranch?: string | null;
}

export interface LandCommitResult {
  landed: boolean;
  reason?: string;
}

export interface SquashLandingResult extends LandCommitResult {
  finalCommitSha: string;
}

export interface RunWorktreeHandle {
  readonly repoRoot: string;
  readonly runId: string;
  readonly worktreePath: string;
  readonly runBranch: string;
  readonly startBaselineSha: string;
  getVerifiedCheckpointSha(): string | null;
  markVerifiedCheckpoint(commitSha: string): void;
  getHeadSha(): string;
  getTreeSha(ref?: string): string;
  getStatusChangedPaths(): string[];
  commitSettledAttempt(input: CommitSettledAttemptInput): CommitSettledAttemptResult;
  restoreToCheckpoint(targetSha?: string): RestoreCheckpointResult;
  squashCommitsForLanding(input: SquashLandingInput): SquashLandingResult;
  removeWorktree(): void;
}

const runGitRaw = (cwd: string, args: readonly string[], allowFailure = false): GitCommandResult => {
  const result = spawnSync('git', [...args], {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 10 * 1024 * 1024,
  });
  const status = result.status ?? 1;
  const stdout = result.stdout ?? '';
  const stderr = result.stderr ?? '';
  if (status !== 0 && !allowFailure) {
    throw new Error(`git ${args.join(' ')} failed (${status}): ${stderr.trim() || stdout.trim()}`);
  }
  return { status, stdout, stderr };
};

const runGit = (cwd: string, args: readonly string[], allowFailure = false): GitCommandResult => {
  const res = runGitRaw(cwd, args, allowFailure);
  return {
    status: res.status,
    stdout: res.stdout.trim(),
    stderr: res.stderr.trim(),
  };
};

const canonicalDir = (targetPath: string): string => {
  let resolved: string;
  try {
    resolved = realpathSync(targetPath);
  } catch {
    resolved = path.resolve(targetPath);
  }
  const normalized = resolved.replaceAll('\\', '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
};

/**
 * Lossless parser for `git status --porcelain=v1 -z -uall`.
 * Preserves spaces, Unicode characters, and backslashes that are part of a real
 * path (git already reports every path with `/` separators on all platforms).
 */
export const parsePorcelainZPaths = (rawOutput: string): string[] => {
  if (!rawOutput) return [];
  const tokens = rawOutput.split('\0');
  const paths: string[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const entry = tokens[i];
    if (!entry || entry.length < 4) continue;
    const x = entry[0] ?? ' ';
    const y = entry[1] ?? ' ';
    const filePath = entry.slice(3);
    if (filePath) paths.push(filePath);
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      i += 1;
    }
  }
  return [...new Set(paths)].sort();
};

const getRepoStatusPaths = (cwd: string): string[] => {
  const raw = runGitRaw(cwd, ['status', '--porcelain=v1', '-z', '-uall']).stdout;
  return parsePorcelainZPaths(raw);
};

interface WorktreeEntry {
  worktreePath: string;
  headSha: string | null;
  branchRef: string | null;
}

const listWorktreesPorcelain = (repoRoot: string): WorktreeEntry[] => {
  const raw = runGitRaw(repoRoot, ['worktree', 'list', '--porcelain'], true).stdout;
  if (!raw) return [];
  const entries: WorktreeEntry[] = [];
  let current: WorktreeEntry | null = null;
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      if (current) {
        entries.push(current);
        current = null;
      }
      continue;
    }
    if (line.startsWith('worktree ')) {
      if (current) entries.push(current);
      current = {
        worktreePath: line.slice('worktree '.length).trim(),
        headSha: null,
        branchRef: null,
      };
    } else if (current && line.startsWith('HEAD ')) {
      current.headSha = line.slice('HEAD '.length).trim();
    } else if (current && line.startsWith('branch ')) {
      current.branchRef = line.slice('branch '.length).trim();
    }
  }
  if (current) entries.push(current);
  return entries;
};

export function landCommitToTargetBranch(input: {
  repoRoot: string;
  startBaselineSha: string;
  finalCommitSha: string;
  targetBranch: string;
}): LandCommitResult {
  const resolvedRepoRoot = path.resolve(input.repoRoot);
  const targetRef = `refs/heads/${input.targetBranch}`;
  const worktrees = listWorktreesPorcelain(resolvedRepoRoot);
  const repoCanonical = canonicalDir(resolvedRepoRoot);

  const checkedOutEntry = worktrees.find((entry) => entry.branchRef === targetRef);
  if (checkedOutEntry) {
    if (canonicalDir(checkedOutEntry.worktreePath) !== repoCanonical) {
      return {
        landed: false,
        reason: 'target_checked_out_in_other_worktree',
      };
    }

    const repoDirtyPaths = getRepoStatusPaths(resolvedRepoRoot);
    const repoHead = runGit(resolvedRepoRoot, ['rev-parse', 'HEAD']).stdout;
    if (repoDirtyPaths.length > 0 || repoHead !== input.startBaselineSha) {
      return {
        landed: false,
        reason: 'target_dirty_or_diverged',
      };
    }
    runGit(resolvedRepoRoot, ['merge', '--ff-only', input.finalCommitSha]);
    return { landed: true };
  }

  const existingTarget = runGit(resolvedRepoRoot, ['rev-parse', '--verify', targetRef], true);
  if (existingTarget.status === 0 && existingTarget.stdout !== input.startBaselineSha) {
    return {
      landed: false,
      reason: 'target_dirty_or_diverged',
    };
  }
  if (existingTarget.status === 0) {
    runGit(resolvedRepoRoot, ['update-ref', targetRef, input.finalCommitSha, input.startBaselineSha]);
  } else {
    runGit(resolvedRepoRoot, ['update-ref', targetRef, input.finalCommitSha]);
  }
  return { landed: true };
}

const ensureGitIdentity = (worktreePath: string): void => {
  const name = runGit(worktreePath, ['config', '--get', 'user.name'], true);
  if (name.status !== 0 || !name.stdout) {
    runGit(worktreePath, ['config', 'user.name', 'Moonshot Relay v2']);
  }
  const email = runGit(worktreePath, ['config', '--get', 'user.email'], true);
  if (email.status !== 0 || !email.stdout) {
    runGit(worktreePath, ['config', 'user.email', 'relay-v2@local.invalid']);
  }
};

const sanitizeRefSegment = (value: string): string => (
  value.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'run'
);

const buildHandle = (state: {
  repoRoot: string;
  runId: string;
  worktreePath: string;
  runBranch: string;
  startBaselineSha: string;
  verifiedCheckpointSha: string | null;
}): RunWorktreeHandle => {
  let verifiedCheckpointSha = state.verifiedCheckpointSha;

  const getHeadSha = (): string => runGit(state.worktreePath, ['rev-parse', 'HEAD']).stdout;
  const getTreeSha = (ref = 'HEAD'): string => runGit(state.worktreePath, ['rev-parse', `${ref}^{tree}`]).stdout;
  const getStatusChangedPaths = (): string[] => getRepoStatusPaths(state.worktreePath);

  return {
    repoRoot: state.repoRoot,
    runId: state.runId,
    worktreePath: state.worktreePath,
    runBranch: state.runBranch,
    startBaselineSha: state.startBaselineSha,

    getVerifiedCheckpointSha: () => verifiedCheckpointSha,

    markVerifiedCheckpoint(commitSha: string): void {
      if (!commitSha.trim()) {
        throw new Error('verified_checkpoint_sha_required');
      }
      verifiedCheckpointSha = commitSha.trim();
    },

    getHeadSha,
    getTreeSha,
    getStatusChangedPaths,

    commitSettledAttempt({
      settled,
      sliceId,
      attemptNumber,
      message,
    }): CommitSettledAttemptResult {
      if (settled !== true) {
        throw new Error('unsettled_git_mutation_forbidden');
      }

      const parentCommitSha = getHeadSha();
      const changedPaths = getStatusChangedPaths();
      const hasTreeChanges = changedPaths.length > 0;

      runGit(state.worktreePath, ['add', '-A']);
      const commitMsg = message
        ?? `relay(${state.runId}): slice ${sliceId} attempt ${attemptNumber}`;
      runGit(state.worktreePath, ['commit', '--allow-empty', '-m', commitMsg]);
      const attemptCommitSha = getHeadSha();

      const safeRun = sanitizeRefSegment(state.runId);
      const attemptRef = `refs/relay/attempts/${safeRun}/attempt-${attemptNumber}`;
      runGit(state.worktreePath, ['update-ref', attemptRef, attemptCommitSha]);

      return {
        attemptCommitSha,
        parentCommitSha,
        attemptRef,
        changedPaths,
        hasTreeChanges,
      };
    },

    restoreToCheckpoint(targetSha?: string): RestoreCheckpointResult {
      const resolvedTarget = targetSha ?? verifiedCheckpointSha ?? state.startBaselineSha;
      runGit(state.worktreePath, ['reset', '--hard', resolvedTarget]);
      runGit(state.worktreePath, ['clean', '-fd']);
      return { restoredToSha: resolvedTarget };
    },

    squashCommitsForLanding({
      commitMessage,
      landToTargetBranch = false,
      targetBranch = null,
    }): SquashLandingResult {
      if (getStatusChangedPaths().length > 0) {
        throw new Error('dirty_worktree_before_squash');
      }
      const verifiedTreeSha = getTreeSha('HEAD');
      runGit(state.worktreePath, ['reset', '--soft', state.startBaselineSha]);
      runGit(state.worktreePath, ['commit', '--allow-empty', '-m', commitMessage]);
      const finalCommitSha = getHeadSha();
      if (getTreeSha('HEAD') !== verifiedTreeSha) {
        throw new Error('squash_tree_mismatch');
      }

      if (!landToTargetBranch || !targetBranch) {
        return { finalCommitSha, landed: false };
      }

      const landResult = landCommitToTargetBranch({
        repoRoot: state.repoRoot,
        startBaselineSha: state.startBaselineSha,
        finalCommitSha,
        targetBranch,
      });
      return {
        finalCommitSha,
        landed: landResult.landed,
        ...(landResult.reason ? { reason: landResult.reason } : {}),
      };
    },

    removeWorktree(): void {
      if (existsSync(state.worktreePath)) {
        runGit(state.repoRoot, ['worktree', 'remove', '--force', state.worktreePath], true);
      }
      runGit(state.repoRoot, ['worktree', 'prune'], true);
    },
  };
};

export async function createRunWorktree({
  repoRoot,
  runId,
  worktreesRoot,
  baseRef = 'HEAD',
}: CreateRunWorktreeOptions): Promise<RunWorktreeHandle> {
  const resolvedRepoRoot = path.resolve(repoRoot);
  const resolvedWorktreesRoot = worktreesRoot
    ? path.resolve(worktreesRoot)
    : path.join(resolvedRepoRoot, '.moon-relay', 'worktrees');

  const repoCanonical = canonicalDir(resolvedRepoRoot);
  const worktreesCanonical = canonicalDir(resolvedWorktreesRoot);
  const currentBranch = resolveCurrentBranchName(resolvedRepoRoot);
  const isInsideWorktreesRoot = repoCanonical === worktreesCanonical
    || repoCanonical.startsWith(`${worktreesCanonical}/`);
  if (isInsideWorktreesRoot || (currentBranch !== null && currentBranch.startsWith('relay/run/'))) {
    throw new Error(
      `nested_relay_worktree_forbidden: "${resolvedRepoRoot}" is already a relay worktree. Pass the original --repo path and use --base-ref <commit-sha> to build on an unlanded run.`,
    );
  }

  const startBaselineSha = runGit(resolvedRepoRoot, ['rev-parse', baseRef]).stdout;
  const safeRun = sanitizeRefSegment(runId);
  await mkdir(resolvedWorktreesRoot, { recursive: true });

  const worktreePath = path.join(resolvedWorktreesRoot, safeRun);
  const runBranch = `relay/run/${safeRun}`;

  runGit(resolvedRepoRoot, ['worktree', 'add', '-b', runBranch, worktreePath, startBaselineSha]);
  ensureGitIdentity(worktreePath);

  return buildHandle({
    repoRoot: resolvedRepoRoot,
    runId,
    worktreePath,
    runBranch,
    startBaselineSha,
    verifiedCheckpointSha: null,
  });
}

export function openRunWorktree(options: OpenRunWorktreeOptions): RunWorktreeHandle {
  const worktreePath = path.resolve(options.worktreePath);
  if (!existsSync(worktreePath)) {
    throw new Error(`worktree_missing:${worktreePath}`);
  }
  ensureGitIdentity(worktreePath);
  return buildHandle({
    repoRoot: path.resolve(options.repoRoot),
    runId: options.runId,
    worktreePath,
    runBranch: options.runBranch,
    startBaselineSha: options.startBaselineSha,
    verifiedCheckpointSha: options.verifiedCheckpointSha,
  });
}

export function resolveCurrentBranchName(repoRoot: string): string | null {
  const res = runGit(path.resolve(repoRoot), ['symbolic-ref', '--short', 'HEAD'], true);
  return res.status === 0 && res.stdout ? res.stdout : null;
}

export function removeRunWorktree(input: {
  repoRoot: string;
  worktreePath: string;
}): { removed: boolean } {
  const resolvedRepoRoot = path.resolve(input.repoRoot);
  const resolvedWorktreePath = path.resolve(input.worktreePath);
  const existed = existsSync(resolvedWorktreePath);
  if (existed) {
    runGit(resolvedRepoRoot, ['worktree', 'remove', '--force', resolvedWorktreePath], true);
  }
  runGit(resolvedRepoRoot, ['worktree', 'prune'], true);
  return { removed: existed && !existsSync(resolvedWorktreePath) };
}
