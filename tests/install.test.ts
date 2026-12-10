import assert from 'node:assert/strict';
import { access, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runRelayCli } from '../src/cli/relay.js';
import {
  ACCOUNT_ROOT_MARKER_END,
  ACCOUNT_ROOT_MARKER_START,
  computeRuleFileContent,
  parseInstallRuntimes,
  runAccountRootInstall,
} from '../src/install/account-root-sync.js';

const exists = async (targetPath: string): Promise<boolean> => {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
};

const createFakeSourceRepo = async (root: string): Promise<void> => {
  await mkdir(path.join(root, 'dist', 'src', 'cli'), { recursive: true });
  await mkdir(path.join(root, 'docs'), { recursive: true });
  await mkdir(path.join(root, 'skills', 'moonshot-relay'), { recursive: true });
  await mkdir(path.join(root, 'skills', 'adversarial-review'), { recursive: true });
  await mkdir(path.join(root, 'skills', 'compound-learn'), { recursive: true });
  await mkdir(path.join(root, 'skills', 'explain-diff-html', 'scripts'), { recursive: true });
  await mkdir(path.join(root, 'profiles', 'account-root'), { recursive: true });

  await writeFile(
    path.join(root, 'package.json'),
    JSON.stringify({ name: 'moonshot-relay', version: '2.0.0' }, null, 2),
    'utf8',
  );
  await writeFile(path.join(root, 'package-lock.json'), '{}', 'utf8');
  await writeFile(path.join(root, 'README.md'), '# Relay\n', 'utf8');
  await writeFile(path.join(root, 'AGENTS.md'), '# Agents\n', 'utf8');
  await writeFile(path.join(root, 'dist', 'src', 'cli', 'relay.js'), '// cli\n', 'utf8');
  await writeFile(path.join(root, 'docs', 'SOT.md'), '# SOT\n', 'utf8');
  await writeFile(
    path.join(root, 'skills', 'moonshot-relay', 'SKILL.md'),
    '---\nname: moonshot-relay\ndescription: Relay skill\n---\n# Relay\n',
    'utf8',
  );
  await writeFile(
    path.join(root, 'skills', 'adversarial-review', 'SKILL.md'),
    '---\nname: adversarial-review\ndescription: Review skill\n---\n# Review\n',
    'utf8',
  );
  await writeFile(
    path.join(root, 'skills', 'compound-learn', 'SKILL.md'),
    '---\nname: compound-learn\ndescription: Learn skill\n---\n# Learn\n',
    'utf8',
  );
  await writeFile(
    path.join(root, 'skills', 'explain-diff-html', 'SKILL.md'),
    '---\nname: explain-diff-html\ndescription: Diff HTML skill\n---\n# Diff HTML\n',
    'utf8',
  );
  await writeFile(
    path.join(root, 'skills', 'explain-diff-html', 'scripts', 'render.py'),
    'print("ok")\n',
    'utf8',
  );
  await writeFile(
    path.join(root, 'profiles', 'account-root', 'work-execution-guardrails.md'),
    '# Unified Guardrails\n\n## 1. Safety\n- Keep things safe.\n',
    'utf8',
  );
  await writeFile(
    path.join(root, 'profiles', 'account-root', 'commit-message-policy.md'),
    '# Default Git Commit Message Policy\n\n- Always write detailed commits.\n',
    'utf8',
  );
};

test('install --scope harness syncs runtime and skill while preserving runtime data and skipping global rules', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'relay-install-harness-'));
  try {
    const sourceRoot = path.join(tmp, 'repo');
    const stateDir = path.join(tmp, 'state');
    const homeDir = path.join(tmp, 'home');
    await createFakeSourceRepo(sourceRoot);

    // Pre-existing runtime data that must never be deleted
    await mkdir(path.join(stateDir, 'worktrees', 'run-1'), { recursive: true });
    await writeFile(path.join(stateDir, 'relay.sqlite'), 'SQLITE_SENTINEL', 'utf8');
    await writeFile(path.join(stateDir, 'worktrees', 'run-1', 'keep.txt'), 'keep', 'utf8');

    const res = await runAccountRootInstall({
      scope: 'harness',
      runtimes: ['agy', 'codex', 'claude', 'qwen'],
      rulesMode: 'merge',
      dryRun: false,
      linkBin: false,
      stateDir,
      homeDir,
      sourceRoot,
    });

    assert.equal(res.scope, 'harness');
    assert.equal(await readFile(path.join(stateDir, 'relay.sqlite'), 'utf8'), 'SQLITE_SENTINEL');
    assert.equal(
      await readFile(path.join(stateDir, 'worktrees', 'run-1', 'keep.txt'), 'utf8'),
      'keep',
    );
    assert.equal(await exists(path.join(stateDir, '.moonshot-relay-v2-install.json')), true);

    // All bundled skills (including nested scripts) synced to all 4 runtimes
    for (const skillName of ['moonshot-relay', 'adversarial-review', 'compound-learn', 'explain-diff-html']) {
      assert.equal(
        await exists(path.join(homeDir, '.gemini', 'config', 'skills', skillName, 'SKILL.md')),
        true,
      );
      assert.equal(
        await exists(path.join(homeDir, '.codex', 'skills', skillName, 'SKILL.md')),
        true,
      );
      assert.equal(
        await exists(path.join(homeDir, '.claude', 'skills', skillName, 'SKILL.md')),
        true,
      );
      assert.equal(
        await exists(path.join(homeDir, '.qwen', 'skills', skillName, 'SKILL.md')),
        true,
      );
    }
    assert.equal(
      await exists(path.join(homeDir, '.qwen', 'skills', 'explain-diff-html', 'scripts', 'render.py')),
      true,
    );

    // Global rules must NOT be touched in harness-only mode
    assert.equal(await exists(path.join(homeDir, '.gemini', 'GEMINI.md')), false);
    assert.equal(await exists(path.join(homeDir, '.codex', 'AGENTS.md')), false);
    assert.equal(await exists(path.join(homeDir, '.claude', 'CLAUDE.md')), false);
    assert.equal(await exists(path.join(homeDir, '.qwen', 'QWEN.md')), false);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('install --scope all supports merge (idempotent, preserves user text, no backup) and overwrite', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'relay-install-all-'));
  try {
    const sourceRoot = path.join(tmp, 'repo');
    const stateDir = path.join(tmp, 'state');
    const homeDir = path.join(tmp, 'home');
    await createFakeSourceRepo(sourceRoot);

    // Pre-existing custom Codex AGENTS.md and Qwen QWEN.md
    const codexAgentsPath = path.join(homeDir, '.codex', 'AGENTS.md');
    await mkdir(path.dirname(codexAgentsPath), { recursive: true });
    await writeFile(codexAgentsPath, '# My Custom PC Rules\n- Keep this line.\n', 'utf8');

    const qwenMdPath = path.join(homeDir, '.qwen', 'QWEN.md');
    await mkdir(path.dirname(qwenMdPath), { recursive: true });
    await writeFile(qwenMdPath, '# My Custom Qwen Rules\n- Keep Qwen line.\n', 'utf8');

    // 1) Merge mode preserves custom text and appends marker block without creating backups
    const firstMerge = await runAccountRootInstall({
      scope: 'all',
      runtimes: ['agy', 'codex', 'claude', 'qwen'],
      rulesMode: 'merge',
      dryRun: false,
      linkBin: false,
      stateDir,
      homeDir,
      sourceRoot,
    });

    const codexEntry = firstMerge.entries.find((e) => e.targetPath === codexAgentsPath);
    assert.equal(codexEntry?.action, 'merged');
    const qwenEntry = firstMerge.entries.find((e) => e.targetPath === qwenMdPath);
    assert.equal(qwenEntry?.action, 'merged');
    assert.equal(await exists(path.join(stateDir, 'backups')), false);

    const mergedText = await readFile(codexAgentsPath, 'utf8');
    assert.match(mergedText, /# My Custom PC Rules/);
    assert.match(mergedText, /- Keep this line\./);
    assert.ok(mergedText.includes(ACCOUNT_ROOT_MARKER_START));
    assert.ok(mergedText.includes(ACCOUNT_ROOT_MARKER_END));
    assert.match(mergedText, /Keep things safe\./);
    assert.match(mergedText, /Always write detailed commits\./);

    const mergedQwenText = await readFile(qwenMdPath, 'utf8');
    assert.match(mergedQwenText, /# My Custom Qwen Rules/);
    assert.match(mergedQwenText, /- Keep Qwen line\./);
    assert.ok(mergedQwenText.includes(ACCOUNT_ROOT_MARKER_START));
    assert.ok(mergedQwenText.includes(ACCOUNT_ROOT_MARKER_END));
    assert.match(mergedQwenText, /Qwen Code Global Profile/);
    assert.match(mergedQwenText, /Keep things safe\./);
    assert.match(mergedQwenText, /Always write detailed commits\./);

    // 2) Re-running merge is idempotent (unchanged, no duplicate markers)
    const secondMerge = await runAccountRootInstall({
      scope: 'all',
      runtimes: ['agy', 'codex', 'claude', 'qwen'],
      rulesMode: 'merge',
      dryRun: false,
      linkBin: false,
      stateDir,
      homeDir,
      sourceRoot,
    });
    const codexEntry2 = secondMerge.entries.find((e) => e.targetPath === codexAgentsPath);
    assert.equal(codexEntry2?.action, 'unchanged');
    const qwenEntry2 = secondMerge.entries.find((e) => e.targetPath === qwenMdPath);
    assert.equal(qwenEntry2?.action, 'unchanged');

    // 3) Overwrite mode replaces with canonical SSOT cleanly
    const overwriteRes = await runAccountRootInstall({
      scope: 'all',
      runtimes: ['codex', 'qwen'],
      rulesMode: 'overwrite',
      dryRun: false,
      linkBin: false,
      stateDir,
      homeDir,
      sourceRoot,
    });
    const codexEntry3 = overwriteRes.entries.find((e) => e.targetPath === codexAgentsPath);
    assert.equal(codexEntry3?.action, 'overwritten');
    const overwrittenText = await readFile(codexAgentsPath, 'utf8');
    assert.equal(overwrittenText.includes('# My Custom PC Rules'), false);
    assert.equal(overwrittenText.includes(ACCOUNT_ROOT_MARKER_START), false);
    assert.match(overwrittenText, /Codex Global Profile/);

    const qwenEntry3 = overwriteRes.entries.find((e) => e.targetPath === qwenMdPath);
    assert.equal(qwenEntry3?.action, 'overwritten');
    const overwrittenQwenText = await readFile(qwenMdPath, 'utf8');
    assert.equal(overwrittenQwenText.includes('# My Custom Qwen Rules'), false);
    assert.equal(overwrittenQwenText.includes(ACCOUNT_ROOT_MARKER_START), false);
    assert.match(overwrittenQwenText, /Qwen Code Global Profile/);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('install --dry-run and --runtime filter make no unintended writes', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'relay-install-dry-'));
  try {
    const sourceRoot = path.join(tmp, 'repo');
    const stateDir = path.join(tmp, 'state');
    const homeDir = path.join(tmp, 'home');
    await createFakeSourceRepo(sourceRoot);

    const dry = await runAccountRootInstall({
      scope: 'all',
      runtimes: ['codex'],
      rulesMode: 'merge',
      dryRun: true,
      linkBin: false,
      stateDir,
      homeDir,
      sourceRoot,
    });

    assert.equal(dry.dryRun, true);
    assert.equal(await exists(stateDir), false);
    assert.equal(await exists(path.join(homeDir, '.codex', 'AGENTS.md')), false);
    assert.equal(
      dry.entries.some((e) => e.runtime === 'agy' || e.runtime === 'claude' || e.runtime === 'qwen'),
      false,
    );
    assert.deepEqual(parseInstallRuntimes('all'), ['agy', 'codex', 'claude', 'qwen']);
    assert.deepEqual(parseInstallRuntimes('qwen'), ['qwen']);
    assert.deepEqual(parseInstallRuntimes('qwen-code'), ['qwen']);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('CLI install validates invalid flags and supports --dry-run --json without creating relay.sqlite', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'relay-install-cli-'));
  try {
    const stateDir = path.join(tmp, 'state');
    const homeDir = path.join(tmp, 'home');
    const errors: string[] = [];
    const outputs: string[] = [];

    const badScope = await runRelayCli(['install', '--scope', 'unknown'], {
      emitError: (m) => errors.push(m),
      emitOutput: (m) => outputs.push(m),
    });
    assert.equal(badScope.exitCode, 1);
    assert.match(errors.join('\n'), /Invalid --scope/);

    const badMode = await runRelayCli(['install', '--rules-mode', 'backup'], {
      emitError: (m) => errors.push(m),
      emitOutput: (m) => outputs.push(m),
    });
    assert.equal(badMode.exitCode, 1);
    assert.match(errors.join('\n'), /Invalid --rules-mode/);

    const okDry = await runRelayCli(
      ['install', '--scope', 'all', '--dry-run', '--state-dir', stateDir, '--home-dir', homeDir, '--json'],
      {
        emitError: (m) => errors.push(m),
        emitOutput: (m) => outputs.push(m),
      },
    );
    assert.equal(okDry.exitCode, 0);
    assert.equal(await exists(path.join(stateDir, 'relay.sqlite')), false);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('computeRuleFileContent handles CRLF equality without false diffs', () => {
  const res = computeRuleFileContent('line1\r\nline2\r\n', 'line1\nline2\n', 'merge');
  assert.equal(res.action, 'unchanged');
});
