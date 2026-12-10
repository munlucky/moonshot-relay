import { execFileSync } from 'node:child_process';
import {
  access,
  chmod,
  cp,
  mkdir,
  readFile,
  readdir,
  rm,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export type InstallScope = 'harness' | 'all';
export type InstallRuntime = 'agy' | 'codex' | 'claude' | 'qwen';
export type RulesMode = 'merge' | 'overwrite';
export type FileSyncAction = 'created' | 'updated' | 'merged' | 'overwritten' | 'unchanged' | 'skipped';

export interface FileSyncEntry {
  kind: 'harness' | 'skill' | 'rule' | 'bin';
  runtime?: InstallRuntime;
  targetPath: string;
  action: FileSyncAction;
}

export interface BinLinkStatus {
  linked: boolean;
  resolvedPath: string | null;
  action: FileSyncAction;
  hint?: string;
}

export interface InstallOptions {
  scope: InstallScope;
  runtimes: readonly InstallRuntime[];
  rulesMode: RulesMode;
  dryRun: boolean;
  linkBin: boolean;
  stateDir: string;
  homeDir?: string;
  sourceRoot?: string;
  env?: NodeJS.ProcessEnv;
}

export interface InstallResult {
  scope: InstallScope;
  runtimes: InstallRuntime[];
  rulesMode: RulesMode;
  dryRun: boolean;
  sourceRoot: string;
  stateDir: string;
  homeDir: string;
  version: string;
  commit: string | null;
  entries: FileSyncEntry[];
  bin: BinLinkStatus;
}

export const ACCOUNT_ROOT_MARKER_START = '<!-- moonshot-relay:account-root:start -->';
export const ACCOUNT_ROOT_MARKER_END = '<!-- moonshot-relay:account-root:end -->';

const ALL_RUNTIMES: readonly InstallRuntime[] = ['agy', 'codex', 'claude', 'qwen'];
const HARNESS_DIRS = ['dist', 'docs', 'skills', 'profiles'] as const;
const HARNESS_FILES = ['package.json', 'package-lock.json', 'README.md', 'AGENTS.md'] as const;

const normalizeLf = (text: string): string => text.replace(/\r\n/g, '\n');

const stripFirstHeading = (markdown: string): string => {
  const normalized = normalizeLf(markdown).trim();
  const lines = normalized.split('\n');
  if (lines[0]?.startsWith('# ')) {
    return lines.slice(1).join('\n').trim();
  }
  return normalized;
};

const pathExists = async (targetPath: string): Promise<boolean> => {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
};

export const resolveRepoRoot = async (startUrl: string = import.meta.url): Promise<string> => {
  let current = path.dirname(fileURLToPath(startUrl));
  for (let i = 0; i < 6; i += 1) {
    if (await pathExists(path.join(current, 'package.json'))) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  throw new Error('Could not locate moonshot-relay package.json from install module');
};

export const parseInstallRuntimes = (raw: string | null): InstallRuntime[] | null => {
  if (!raw || raw.trim().toLowerCase() === 'all') {
    return [...ALL_RUNTIMES];
  }
  const seen = new Set<InstallRuntime>();
  for (const part of raw.split(',')) {
    const token = part.trim().toLowerCase();
    if (!token) continue;
    if (token === 'all') return [...ALL_RUNTIMES];
    if (token === 'agy' || token === 'antigravity' || token === 'gemini') {
      seen.add('agy');
    } else if (token === 'codex') {
      seen.add('codex');
    } else if (token === 'claude') {
      seen.add('claude');
    } else if (token === 'qwen' || token === 'qwen-code') {
      seen.add('qwen');
    } else {
      return null;
    }
  }
  return seen.size > 0 ? [...seen] : null;
};

const readGitCommit = (repoRoot: string): { full: string | null; short: string | null } => {
  try {
    const full = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (!full) return { full: null, short: null };
    return { full, short: full.slice(0, 8) };
  } catch {
    return { full: null, short: null };
  }
};

const readPackageMeta = async (sourceRoot: string): Promise<{ name: string; version: string }> => {
  const pkgPath = path.join(sourceRoot, 'package.json');
  const parsed = JSON.parse(await readFile(pkgPath, 'utf8')) as { name?: string; version?: string };
  return {
    name: parsed.name ?? 'moonshot-relay',
    version: parsed.version ?? '2.0.0',
  };
};

export const renderGeminiPointer = (): string =>
  [
    '# Global Local Rules',
    '',
    'Manage global rules under `~/.gemini/config/rules/`:',
    '- Git commit message policy: `~/.gemini/config/rules/commit-message-policy.md`',
    '- Unified work, execution, and safety guardrails: `~/.gemini/config/rules/work-execution-guardrails.md`',
    '',
  ].join('\n');

export const renderCodexAgentsMd = (guardrailsMd: string, commitPolicyMd: string): string => {
  const guardrailsBody = stripFirstHeading(guardrailsMd);
  const commitBody = stripFirstHeading(commitPolicyMd);
  return [
    '# Codex Global Profile (Unified Guardrails + Commit Policy)',
    '',
    '`.codex/` is an installed runtime profile; project-local `AGENTS.md` owns project-specific behavior. Resolve shared runtime assets through `MOONSHOT_RELAY_HOME` (default `~/.moonshot-relay`).',
    '',
    guardrailsBody,
    '',
    '## 5. Default Git Commit Message Policy (All Commits)',
    commitBody,
    '',
  ].join('\n');
};

export const renderClaudeMd = (commitPolicyMd: string): string => {
  const commitBody = stripFirstHeading(commitPolicyMd);
  return [
    '# Claude Code Global Profile (Tier 1 TOC + Commit Policy)',
    '',
    '`.claude/` is an installed runtime profile; project-local `CLAUDE.md` / `AGENTS.md` owns project-specific behavior. Keep always-loaded context minimal. Resolve shared runtime assets through `MOONSHOT_RELAY_HOME` (default `~/.moonshot-relay`).',
    '',
    '- Unified work, execution, and safety guardrails: `~/.claude/rules/work-execution-guardrails.md` (auto-loaded)',
    '',
    '## Default Git Commit Message Policy (All Commits)',
    commitBody,
    '',
  ].join('\n');
};

export const renderQwenMd = (guardrailsMd: string, commitPolicyMd: string): string => {
  const guardrailsBody = stripFirstHeading(guardrailsMd);
  const commitBody = stripFirstHeading(commitPolicyMd);
  return [
    '# Qwen Code Global Profile (Unified Guardrails + Commit Policy)',
    '',
    '`.qwen/` is an installed runtime profile; project-local `QWEN.md` / `AGENTS.md` owns project-specific behavior. Resolve shared runtime assets through `MOONSHOT_RELAY_HOME` (default `~/.moonshot-relay`).',
    '',
    guardrailsBody,
    '',
    '## 5. Default Git Commit Message Policy (All Commits)',
    commitBody,
    '',
  ].join('\n');
};

export const computeRuleFileContent = (
  existingRaw: string | null,
  canonicalRaw: string,
  rulesMode: RulesMode,
): { action: FileSyncAction; nextContent: string } => {
  const canonical = normalizeLf(canonicalRaw).trimEnd() + '\n';
  if (existingRaw === null) {
    return { action: 'created', nextContent: canonical };
  }

  const existing = normalizeLf(existingRaw);
  const existingNormalized = existing.trimEnd() + '\n';
  if (existingNormalized === canonical) {
    return { action: 'unchanged', nextContent: existingRaw };
  }

  if (rulesMode === 'overwrite') {
    return { action: 'overwritten', nextContent: canonical };
  }

  // merge mode: preserve existing user content outside managed markers
  const markedBlock = `${ACCOUNT_ROOT_MARKER_START}\n${canonical.trimEnd()}\n${ACCOUNT_ROOT_MARKER_END}`;
  const startIdx = existing.indexOf(ACCOUNT_ROOT_MARKER_START);
  const endIdx = existing.indexOf(ACCOUNT_ROOT_MARKER_END);
  if (startIdx >= 0 && endIdx > startIdx) {
    const before = existing.slice(0, startIdx);
    const after = existing.slice(endIdx + ACCOUNT_ROOT_MARKER_END.length);
    const next = `${before}${markedBlock}${after}`;
    const nextNormalized = next.trimEnd() + '\n';
    if (nextNormalized === existingNormalized) {
      return { action: 'unchanged', nextContent: existingRaw };
    }
    return { action: 'merged', nextContent: nextNormalized };
  }

  const trimmedExisting = existing.trimEnd();
  const next = trimmedExisting.length > 0
    ? `${trimmedExisting}\n\n${markedBlock}\n`
    : `${markedBlock}\n`;
  return { action: 'merged', nextContent: next };
};

const syncTextFile = async (
  targetPath: string,
  content: string,
  dryRun: boolean,
): Promise<FileSyncAction> => {
  const normalized = normalizeLf(content).trimEnd() + '\n';
  if (await pathExists(targetPath)) {
    const existing = normalizeLf(await readFile(targetPath, 'utf8')).trimEnd() + '\n';
    if (existing === normalized) return 'unchanged';
    if (!dryRun) {
      await writeFile(targetPath, normalized, 'utf8');
    }
    return 'updated';
  }
  if (!dryRun) {
    await mkdir(path.dirname(targetPath), { recursive: true });
    await writeFile(targetPath, normalized, 'utf8');
  }
  return 'created';
};

const syncDirectoryContents = async (
  srcDir: string,
  destDir: string,
  dryRun: boolean,
): Promise<FileSyncAction> => {
  const exists = await pathExists(destDir);
  if (!dryRun) {
    await rm(destDir, { recursive: true, force: true });
    await mkdir(path.dirname(destDir), { recursive: true });
    await cp(srcDir, destDir, { recursive: true, force: true });
  }
  return exists ? 'updated' : 'created';
};

const syncSkillDirectory = async (
  srcSkillDir: string,
  destSkillDir: string,
  dryRun: boolean,
): Promise<FileSyncAction> => {
  const srcFiles = await readdir(srcSkillDir, { withFileTypes: true });
  let anyChanged = false;
  let existed = await pathExists(destSkillDir);

  if (!dryRun) {
    await mkdir(destSkillDir, { recursive: true });
  }

  for (const entry of srcFiles) {
    const srcPath = path.join(srcSkillDir, entry.name);
    const destPath = path.join(destSkillDir, entry.name);
    if (entry.isDirectory()) {
      const subAction = await syncSkillDirectory(srcPath, destPath, dryRun);
      if (subAction !== 'unchanged') anyChanged = true;
    } else if (entry.isFile()) {
      const srcContent = await readFile(srcPath, 'utf8');
      const action = await syncTextFile(destPath, srcContent, dryRun);
      if (action !== 'unchanged') anyChanged = true;
    }
  }

  if (!existed) return 'created';
  return anyChanged ? 'updated' : 'unchanged';
};

const findRelayOnPath = (env: NodeJS.ProcessEnv): string | null => {
  const cmd = process.platform === 'win32' ? 'where' : 'which';
  try {
    const output = execFileSync(cmd, ['relay'], {
      encoding: 'utf8',
      env,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    const first = output.split(/\r?\n/).find((line) => line.trim().length > 0);
    return first?.trim() ?? null;
  } catch {
    return null;
  }
};

const resolveNpmGlobalBinDir = (env: NodeJS.ProcessEnv): string | null => {
  const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  try {
    const prefix = execFileSync(npmCmd, ['prefix', '-g'], {
      encoding: 'utf8',
      env,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (!prefix) return null;
    return process.platform === 'win32' ? prefix : path.join(prefix, 'bin');
  } catch {
    return null;
  }
};

const linkGlobalRelayBin = async (
  stateDir: string,
  dryRun: boolean,
  env: NodeJS.ProcessEnv,
): Promise<{ status: BinLinkStatus; entries: FileSyncEntry[] }> => {
  const binDir = resolveNpmGlobalBinDir(env);
  if (!binDir) {
    return {
      status: {
        linked: false,
        resolvedPath: null,
        action: 'skipped',
        hint: 'Could not determine global npm bin directory. Run `npm link` from the repository root instead.',
      },
      entries: [],
    };
  }

  const entrypoint = path.join(stateDir, 'dist', 'src', 'cli', 'relay.js');
  const entries: FileSyncEntry[] = [];

  if (process.platform === 'win32') {
    const ps1Path = path.join(binDir, 'relay.ps1');
    const cmdPath = path.join(binDir, 'relay.cmd');
    const ps1Content = [
      '#!/usr/bin/env pwsh',
      `& node "${entrypoint}" @args`,
      'exit $LASTEXITCODE',
      '',
    ].join('\n');
    const cmdContent = [
      '@echo off',
      `node "${entrypoint}" %*`,
      '',
    ].join('\n');

    const ps1Action = await syncTextFile(ps1Path, ps1Content, dryRun);
    const cmdAction = await syncTextFile(cmdPath, cmdContent, dryRun);
    entries.push(
      { kind: 'bin', targetPath: ps1Path, action: ps1Action },
      { kind: 'bin', targetPath: cmdPath, action: cmdAction },
    );
    const overall: FileSyncAction =
      ps1Action === 'unchanged' && cmdAction === 'unchanged' ? 'unchanged' : 'updated';
    return {
      status: { linked: true, resolvedPath: ps1Path, action: overall },
      entries,
    };
  }

  const shPath = path.join(binDir, 'relay');
  const shContent = [
    '#!/usr/bin/env sh',
    `exec node "${entrypoint}" "$@"`,
    '',
  ].join('\n');
  const shAction = await syncTextFile(shPath, shContent, dryRun);
  if (!dryRun && shAction !== 'unchanged') {
    await chmod(shPath, 0o755);
  }
  entries.push({ kind: 'bin', targetPath: shPath, action: shAction });
  return {
    status: { linked: true, resolvedPath: shPath, action: shAction },
    entries,
  };
};

export async function runAccountRootInstall(options: InstallOptions): Promise<InstallResult> {
  const env = options.env ?? process.env;
  const sourceRoot = path.resolve(options.sourceRoot ?? (await resolveRepoRoot()));
  const stateDir = path.resolve(options.stateDir);
  const homeDir = path.resolve(options.homeDir ?? os.homedir());
  const pkg = await readPackageMeta(sourceRoot);
  const git = readGitCommit(sourceRoot);
  const entries: FileSyncEntry[] = [];

  // 1. Sync harness runtime into stateDir (~/.moonshot-relay) without touching runtime data
  if (sourceRoot !== stateDir) {
    if (!options.dryRun) {
      await mkdir(stateDir, { recursive: true });
    }

    for (const dirName of HARNESS_DIRS) {
      const srcDir = path.join(sourceRoot, dirName);
      if (!(await pathExists(srcDir))) continue;
      const destDir = path.join(stateDir, dirName);
      const action = await syncDirectoryContents(srcDir, destDir, options.dryRun);
      entries.push({ kind: 'harness', targetPath: destDir, action });
    }

    for (const fileName of HARNESS_FILES) {
      const srcFile = path.join(sourceRoot, fileName);
      if (!(await pathExists(srcFile))) continue;
      const destFile = path.join(stateDir, fileName);
      const content = await readFile(srcFile, 'utf8');
      const action = await syncTextFile(destFile, content, options.dryRun);
      entries.push({ kind: 'harness', targetPath: destFile, action });
    }

    const srcNodeModules = path.join(sourceRoot, 'node_modules');
    if (await pathExists(srcNodeModules)) {
      const destNodeModules = path.join(stateDir, 'node_modules');
      const action = await syncDirectoryContents(srcNodeModules, destNodeModules, options.dryRun);
      entries.push({ kind: 'harness', targetPath: destNodeModules, action });
    }

    const installMetaPath = path.join(stateDir, '.moonshot-relay-v2-install.json');
    const installMeta = {
      track: 'v2',
      name: pkg.name,
      version: pkg.version,
      sourceRepo: sourceRoot,
      sourceCommit: git.full,
      commit: git.short,
      entrypoint: path.join(stateDir, 'dist', 'src', 'cli', 'relay.js'),
      scope: options.scope,
      rulesMode: options.rulesMode,
      syncedAt: new Date().toISOString(),
    };
    const metaAction = await syncTextFile(
      installMetaPath,
      JSON.stringify(installMeta, null, 2),
      options.dryRun,
    );
    entries.push({ kind: 'harness', targetPath: installMetaPath, action: metaAction });
  } else {
    entries.push({ kind: 'harness', targetPath: stateDir, action: 'unchanged' });
  }

  // 2. Sync all skill directories under skills/ to each selected runtime
  const skillsRoot = path.join(sourceRoot, 'skills');
  if (await pathExists(skillsRoot)) {
    const skillDirs = (await readdir(skillsRoot, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort((a, b) => a.localeCompare(b));

    const skillRoots: Record<InstallRuntime, string> = {
      agy: path.join(homeDir, '.gemini', 'config', 'skills'),
      codex: path.join(homeDir, '.codex', 'skills'),
      claude: path.join(homeDir, '.claude', 'skills'),
      qwen: path.join(homeDir, '.qwen', 'skills'),
    };
    for (const skillName of skillDirs) {
      const srcSkillDir = path.join(skillsRoot, skillName);
      for (const runtime of options.runtimes) {
        const destSkillDir = path.join(skillRoots[runtime], skillName);
        const action = await syncSkillDirectory(srcSkillDir, destSkillDir, options.dryRun);
        entries.push({ kind: 'skill', runtime, targetPath: destSkillDir, action });
      }
    }
  }

  // 3. When scope === 'all', render & sync account-root global rules
  if (options.scope === 'all') {
    const profilesDir = path.join(sourceRoot, 'profiles', 'account-root');
    const guardrailsMd = await readFile(
      path.join(profilesDir, 'work-execution-guardrails.md'),
      'utf8',
    );
    const commitPolicyMd = await readFile(
      path.join(profilesDir, 'commit-message-policy.md'),
      'utf8',
    );

    const rulePlans: Array<{ runtime: InstallRuntime; targetPath: string; canonical: string }> = [];
    if (options.runtimes.includes('agy')) {
      rulePlans.push(
        {
          runtime: 'agy',
          targetPath: path.join(homeDir, '.gemini', 'GEMINI.md'),
          canonical: renderGeminiPointer(),
        },
        {
          runtime: 'agy',
          targetPath: path.join(homeDir, '.gemini', 'config', 'rules', 'work-execution-guardrails.md'),
          canonical: guardrailsMd,
        },
        {
          runtime: 'agy',
          targetPath: path.join(homeDir, '.gemini', 'config', 'rules', 'commit-message-policy.md'),
          canonical: commitPolicyMd,
        },
      );
    }
    if (options.runtimes.includes('codex')) {
      rulePlans.push({
        runtime: 'codex',
        targetPath: path.join(homeDir, '.codex', 'AGENTS.md'),
        canonical: renderCodexAgentsMd(guardrailsMd, commitPolicyMd),
      });
    }
    if (options.runtimes.includes('claude')) {
      rulePlans.push(
        {
          runtime: 'claude',
          targetPath: path.join(homeDir, '.claude', 'CLAUDE.md'),
          canonical: renderClaudeMd(commitPolicyMd),
        },
        {
          runtime: 'claude',
          targetPath: path.join(homeDir, '.claude', 'rules', 'work-execution-guardrails.md'),
          canonical: guardrailsMd,
        },
      );
    }
    if (options.runtimes.includes('qwen')) {
      rulePlans.push({
        runtime: 'qwen',
        targetPath: path.join(homeDir, '.qwen', 'QWEN.md'),
        canonical: renderQwenMd(guardrailsMd, commitPolicyMd),
      });
    }

    for (const plan of rulePlans) {
      const existingRaw = (await pathExists(plan.targetPath))
        ? await readFile(plan.targetPath, 'utf8')
        : null;
      const { action, nextContent } = computeRuleFileContent(
        existingRaw,
        plan.canonical,
        options.rulesMode,
      );
      if (!options.dryRun && action !== 'unchanged' && action !== 'skipped') {
        await mkdir(path.dirname(plan.targetPath), { recursive: true });
        await writeFile(plan.targetPath, nextContent, 'utf8');
      }
      entries.push({
        kind: 'rule',
        runtime: plan.runtime,
        targetPath: plan.targetPath,
        action,
      });
    }
  }

  // 4. Global relay bin check or optional linking
  let binStatus: BinLinkStatus;
  if (options.linkBin) {
    const linked = await linkGlobalRelayBin(stateDir, options.dryRun, env);
    binStatus = linked.status;
    entries.push(...linked.entries);
  } else {
    const existingBin = findRelayOnPath(env);
    binStatus = existingBin
      ? { linked: true, resolvedPath: existingBin, action: 'unchanged' }
      : {
          linked: false,
          resolvedPath: null,
          action: 'skipped',
          hint: 'Global `relay` command not found on PATH. Re-run with `--link-bin` or run `npm link` from the repository root.',
        };
  }

  return {
    scope: options.scope,
    runtimes: [...options.runtimes],
    rulesMode: options.rulesMode,
    dryRun: options.dryRun,
    sourceRoot,
    stateDir,
    homeDir,
    version: pkg.version,
    commit: git.short,
    entries,
    bin: binStatus,
  };
}
