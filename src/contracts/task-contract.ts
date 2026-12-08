import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { load as parseYaml } from 'js-yaml';

export interface VerificationSpec {
  command: string;
  timeoutMs: number;
}

export interface SliceDefinition {
  sliceId: string;
  sequence: number;
  title: string;
  objective: string;
  targetPaths: string[];
  independentBoundary: boolean;
  skipVerification: boolean;
  verificationCommands: VerificationSpec[];
}

export interface TaskContract {
  taskId: string;
  objective: string;
  acceptanceCriteria: string[];
  constraints: string[];
  nonGoals: string[];
  slices: SliceDefinition[];
  finalGateCommands: VerificationSpec[];
  finalGateSkipVerification: boolean;
  sotMarkdown?: string;
  execPlanMarkdown?: string;
  contractDir?: string;
  projectSotPaths?: string[];
}

export interface TaskContractInput {
  taskId?: string;
  objective: string;
  acceptanceCriteria?: string[];
  constraints?: string[];
  nonGoals?: string[];
  slices: Array<{
    sliceId: string;
    sequence?: number;
    title?: string;
    objective: string;
    targetPaths?: string[];
    independentBoundary?: boolean;
    skipVerification?: boolean;
    verificationCommands?: Array<string | { command: string; timeoutMs?: number }>;
  }>;
  finalGateCommands?: Array<string | { command: string; timeoutMs?: number }>;
  finalGateSkipVerification?: boolean;
  sotMarkdown?: string;
  execPlanMarkdown?: string;
  contractDir?: string;
  projectSotPaths?: string[];
}

const DEFAULT_CHECK_TIMEOUT_MS = 60_000;

const isRecord = (value: unknown): value is Record<string, unknown> => (
  value !== null && typeof value === 'object' && !Array.isArray(value)
);

const normalizeVerificationSpecs = (
  entries: unknown,
  contextLabel: string,
): VerificationSpec[] => {
  if (entries === undefined || entries === null) return [];
  if (!Array.isArray(entries)) {
    throw new Error(`verification_command_invalid:${contextLabel}`);
  }
  const specs: VerificationSpec[] = [];
  for (let idx = 0; idx < entries.length; idx += 1) {
    const entry = entries[idx];
    if (typeof entry === 'string') {
      const command = entry.trim();
      if (!command) {
        throw new Error(`verification_command_invalid:${contextLabel}[${idx}]`);
      }
      specs.push({ command, timeoutMs: DEFAULT_CHECK_TIMEOUT_MS });
      continue;
    }
    if (isRecord(entry) && typeof entry.command === 'string') {
      const command = entry.command.trim();
      if (!command) {
        throw new Error(`verification_command_invalid:${contextLabel}[${idx}]`);
      }
      let timeoutMs = DEFAULT_CHECK_TIMEOUT_MS;
      if (entry.timeoutMs !== undefined && entry.timeoutMs !== null) {
        if (
          typeof entry.timeoutMs !== 'number'
          || !Number.isSafeInteger(entry.timeoutMs)
          || entry.timeoutMs <= 0
        ) {
          throw new Error(`verification_command_timeout_invalid:${contextLabel}[${idx}]`);
        }
        timeoutMs = entry.timeoutMs;
      }
      specs.push({ command, timeoutMs });
      continue;
    }
    throw new Error(`verification_command_invalid:${contextLabel}[${idx}]`);
  }
  return specs;
};

export function normalizeTaskContract(input: TaskContractInput): TaskContract {
  const objective = typeof input.objective === 'string' ? input.objective.trim() : '';
  if (!objective) {
    throw new Error('task_contract_objective_required');
  }
  if (!Array.isArray(input.slices) || input.slices.length === 0) {
    throw new Error('task_contract_slices_required');
  }

  const seenIds = new Set<string>();
  const slices: SliceDefinition[] = input.slices.map((raw, index) => {
    const sliceId = typeof raw.sliceId === 'string' ? raw.sliceId.trim() : '';
    if (!sliceId) {
      throw new Error(`task_contract_slice_id_missing:${index}`);
    }
    if (seenIds.has(sliceId)) {
      throw new Error(`task_contract_duplicate_slice_id:${sliceId}`);
    }
    seenIds.add(sliceId);

    const sliceObjective = typeof raw.objective === 'string' ? raw.objective.trim() : '';
    if (!sliceObjective) {
      throw new Error(`task_contract_slice_objective_required:${sliceId}`);
    }

    const verificationCommands = normalizeVerificationSpecs(
      raw.verificationCommands,
      `slices.${sliceId}`,
    );
    const skipVerification = raw.skipVerification === true;
    if (verificationCommands.length === 0 && !skipVerification) {
      throw new Error(`verification_commands_empty:${sliceId}`);
    }

    return {
      sliceId,
      sequence: raw.sequence ?? index + 1,
      title: (typeof raw.title === 'string' ? raw.title.trim() : '') || sliceId,
      objective: sliceObjective,
      targetPaths: (raw.targetPaths ?? []).map((item) => item.trim()).filter(Boolean),
      independentBoundary: raw.independentBoundary === true,
      skipVerification,
      verificationCommands,
    };
  });

  const finalGateCommands = normalizeVerificationSpecs(input.finalGateCommands, 'finalGate');
  const hasFinalGateCommands = input.finalGateCommands !== undefined && input.finalGateCommands !== null;
  const finalGateSkipVerification = input.finalGateSkipVerification === true
    || (!hasFinalGateCommands && input.finalGateSkipVerification !== false);
  // A final gate counts as declared when commands are supplied or skipping is explicitly declined.
  const finalGateDeclared = hasFinalGateCommands
    || input.finalGateSkipVerification === false;
  if (
    finalGateDeclared
    && finalGateCommands.length === 0
    && input.finalGateSkipVerification !== true
  ) {
    throw new Error('verification_commands_empty:finalGate');
  }

  const sotMarkdown = input.sotMarkdown?.trim() || undefined;
  const execPlanMarkdown = input.execPlanMarkdown?.trim() || undefined;
  const contractDir = input.contractDir?.trim() || undefined;
  const projectSotPaths = (input.projectSotPaths ?? []).map((item) => item.trim()).filter(Boolean);

  return {
    taskId: (typeof input.taskId === 'string' ? input.taskId.trim() : '') || 'task-v2',
    objective,
    acceptanceCriteria: (input.acceptanceCriteria ?? []).map((item) => item.trim()).filter(Boolean),
    constraints: (input.constraints ?? []).map((item) => item.trim()).filter(Boolean),
    nonGoals: (input.nonGoals ?? []).map((item) => item.trim()).filter(Boolean),
    slices,
    finalGateCommands,
    finalGateSkipVerification,
    ...(sotMarkdown ? { sotMarkdown } : {}),
    ...(execPlanMarkdown ? { execPlanMarkdown } : {}),
    ...(contractDir ? { contractDir } : {}),
    ...(projectSotPaths.length > 0 ? { projectSotPaths } : {}),
  };
}

export function parseVerificationContractText(rawText: string): Record<string, unknown> {
  const trimmed = rawText.trim();
  if (!trimmed) {
    throw new Error('verification_contract_empty');
  }
  const parsed: unknown = parseYaml(trimmed);
  if (!isRecord(parsed)) {
    throw new Error('verification_contract_must_be_object');
  }
  return parsed;
}

const normalizePathList = (raw: unknown, fieldLabel: string): string[] => {
  if (raw === undefined || raw === null) return [];
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) throw new Error(`verification_contract_invalid_${fieldLabel}`);
    return [trimmed];
  }
  if (!Array.isArray(raw)) {
    throw new Error(`verification_contract_invalid_${fieldLabel}`);
  }
  const paths: string[] = [];
  for (let idx = 0; idx < raw.length; idx += 1) {
    const entry = raw[idx];
    if (typeof entry !== 'string' || !entry.trim()) {
      throw new Error(`verification_contract_invalid_${fieldLabel}[${idx}]`);
    }
    paths.push(entry.trim());
  }
  return paths;
};

const normalizeOptionalFileName = (raw: unknown, defaultName: string, fieldLabel: string): string => {
  if (raw === undefined || raw === null) return defaultName;
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error(`verification_contract_invalid_${fieldLabel}`);
  }
  return raw.trim();
};

const extractOneLineSummary = (markdown: string, fallback: string): string => {
  const lines = markdown.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  for (const line of lines) {
    if (line.startsWith('#') || line.startsWith('>') || /^[-*_]{3,}$/.test(line)) continue;
    const cleaned = line.replace(/^(?:[-*]|\d+\.)\s+(?:\[[ xX]\]\s*)?/, '').trim();
    if (cleaned) return cleaned;
  }
  for (const line of lines) {
    const heading = line.match(/^#{1,6}\s+(.+)$/);
    if (heading?.[1]?.trim()) return heading[1].trim();
  }
  return fallback;
};

const readOptionalFile = async (filePath: string): Promise<string | null> => {
  try {
    return await readFile(filePath, 'utf8');
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
      return null;
    }
    throw error;
  }
};

export async function loadTaskContractFromDir(contractDir: string): Promise<TaskContract> {
  const resolvedContractDir = path.resolve(contractDir);
  const verificationText = (
    await readOptionalFile(path.join(resolvedContractDir, 'verification-contract.yaml'))
    ?? await readOptionalFile(path.join(resolvedContractDir, 'verification-contract.json'))
  );

  if (verificationText === null) {
    throw new Error('verification_contract_missing');
  }

  const parsedVerification = parseVerificationContractText(verificationText);
  if (!isRecord(parsedVerification.slices)) {
    throw new Error('verification_contract_slices_required');
  }
  const slicesConfig = parsedVerification.slices;
  const sliceIds = Object.keys(slicesConfig);
  if (sliceIds.length === 0) {
    throw new Error('task_contract_slices_required');
  }

  const sotFile = normalizeOptionalFileName(parsedVerification.sotFile, 'SOT.md', 'sotFile');
  const execPlanFile = normalizeOptionalFileName(parsedVerification.execPlanFile, 'ExecPlan.md', 'execPlanFile');
  const projectSotPaths = normalizePathList(
    parsedVerification.projectSot ?? parsedVerification.projectSotPaths,
    'projectSot',
  );

  const sotMarkdown = (await readFile(path.join(resolvedContractDir, sotFile), 'utf8')).trim();
  if (!sotMarkdown) {
    throw new Error('task_contract_sot_empty');
  }

  const execPlanMarkdown = (await readFile(path.join(resolvedContractDir, execPlanFile), 'utf8')).trim();
  if (!execPlanMarkdown) {
    throw new Error('task_contract_exec_plan_empty');
  }

  const taskId = typeof parsedVerification.taskId === 'string' && parsedVerification.taskId.trim()
    ? parsedVerification.taskId.trim()
    : path.basename(resolvedContractDir);

  const slices = sliceIds.map((sliceId, index) => {
    const sliceEntry = slicesConfig[sliceId];
    let rawCommands: unknown;
    let skipVerification = false;
    let independentBoundary = false;
    let title = sliceId;
    let objective = sliceId;
    let targetPaths: string[] = [];

    if (Array.isArray(sliceEntry)) {
      rawCommands = sliceEntry;
    } else if (isRecord(sliceEntry)) {
      skipVerification = sliceEntry.skipVerification === true;
      independentBoundary = sliceEntry.independentBoundary === true;
      if (typeof sliceEntry.title === 'string' && sliceEntry.title.trim()) {
        title = sliceEntry.title.trim();
      }
      if (typeof sliceEntry.objective === 'string' && sliceEntry.objective.trim()) {
        objective = sliceEntry.objective.trim();
      } else {
        objective = title;
      }
      if (sliceEntry.targetPaths !== undefined) {
        targetPaths = normalizePathList(sliceEntry.targetPaths, `slices.${sliceId}.targetPaths`);
      }
      rawCommands = sliceEntry.commands ?? sliceEntry.requiredChecks ?? [];
    } else {
      throw new Error(`verification_contract_slice_invalid:${sliceId}`);
    }

    const commands = normalizeVerificationSpecs(rawCommands, `slices.${sliceId}`);
    return {
      sliceId,
      sequence: index + 1,
      title,
      objective,
      targetPaths,
      independentBoundary,
      skipVerification,
      verificationCommands: commands,
    };
  });

  let finalGateCommands: VerificationSpec[] | undefined;
  let finalGateSkipVerification = false;
  if ('finalGate' in parsedVerification && parsedVerification.finalGate !== undefined) {
    const fg = parsedVerification.finalGate;
    if (Array.isArray(fg)) {
      finalGateCommands = normalizeVerificationSpecs(fg, 'finalGate');
    } else if (isRecord(fg)) {
      finalGateSkipVerification = fg.skipVerification === true;
      finalGateCommands = normalizeVerificationSpecs(fg.commands ?? fg.requiredChecks ?? [], 'finalGate');
    } else {
      throw new Error('verification_contract_final_gate_invalid');
    }
  } else if ('finalGateCommands' in parsedVerification && parsedVerification.finalGateCommands !== undefined) {
    finalGateCommands = normalizeVerificationSpecs(parsedVerification.finalGateCommands, 'finalGate');
  } else {
    finalGateSkipVerification = true;
  }

  return normalizeTaskContract({
    taskId,
    objective: extractOneLineSummary(sotMarkdown, taskId),
    slices,
    ...(finalGateCommands !== undefined ? { finalGateCommands } : {}),
    finalGateSkipVerification,
    sotMarkdown,
    execPlanMarkdown,
    contractDir: resolvedContractDir,
    projectSotPaths,
  });
}
