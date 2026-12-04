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
      if (entry.timeoutMs !== undefined) {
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
  const objective = input.objective.trim();
  if (!objective) {
    throw new Error('task_contract_objective_required');
  }
  if (!Array.isArray(input.slices) || input.slices.length === 0) {
    throw new Error('task_contract_slices_required');
  }

  const seenIds = new Set<string>();
  const slices: SliceDefinition[] = input.slices.map((raw, index) => {
    const sliceId = raw.sliceId.trim();
    if (!sliceId) {
      throw new Error(`task_contract_slice_id_missing:${index}`);
    }
    if (seenIds.has(sliceId)) {
      throw new Error(`task_contract_duplicate_slice_id:${sliceId}`);
    }
    seenIds.add(sliceId);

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
      title: (raw.title ?? sliceId).trim(),
      objective: raw.objective.trim(),
      targetPaths: (raw.targetPaths ?? []).map((item) => item.trim()).filter(Boolean),
      independentBoundary: raw.independentBoundary === true,
      skipVerification,
      verificationCommands,
    };
  });

  const finalGateCommands = normalizeVerificationSpecs(input.finalGateCommands, 'finalGate');
  const finalGateSkipVerification = input.finalGateSkipVerification === true
    || (input.finalGateCommands === undefined && input.finalGateSkipVerification !== false);
  if (
    input.finalGateCommands !== undefined
    && finalGateCommands.length === 0
    && input.finalGateSkipVerification !== true
  ) {
    throw new Error('verification_commands_empty:finalGate');
  }

  return {
    taskId: (input.taskId ?? 'task-v2').trim(),
    objective,
    acceptanceCriteria: (input.acceptanceCriteria ?? []).map((item) => item.trim()).filter(Boolean),
    constraints: (input.constraints ?? []).map((item) => item.trim()).filter(Boolean),
    nonGoals: (input.nonGoals ?? []).map((item) => item.trim()).filter(Boolean),
    slices,
    finalGateCommands,
    finalGateSkipVerification,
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

const parseMarkdownSections = (markdown: string): Map<string, string[]> => {
  const sections = new Map<string, string[]>();
  let current = 'root';
  sections.set(current, []);
  for (const line of markdown.split(/\r?\n/)) {
    const heading = line.match(/^#{1,3}\s+(.+?)\s*$/);
    if (heading && heading[1]) {
      current = heading[1].trim().toLowerCase();
      if (!sections.has(current)) sections.set(current, []);
      continue;
    }
    sections.get(current)!.push(line);
  }
  return sections;
};

const extractBullets = (lines: readonly string[]): string[] => (
  lines
    .map((line) => line.trim())
    .filter((line) => /^(?:[-*]|\d+\.)\s+/.test(line))
    .map((line) => line.replace(/^(?:[-*]|\d+\.)\s+(?:\[[ xX]\]\s*)?/, '').trim())
    .filter(Boolean)
);

const extractParagraph = (lines: readonly string[]): string => (
  lines
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('>'))
    .join(' ')
    .trim()
);

const parseExecPlanSlices = (markdown: string): Array<{
  sliceId: string;
  title: string;
  objective: string;
  targetPaths: string[];
  independentBoundary: boolean;
}> => {
  const slices: Array<{
    sliceId: string;
    title: string;
    objective: string;
    targetPaths: string[];
    independentBoundary: boolean;
  }> = [];

  const blocks = markdown.split(/(?=^##+\s+)/m);
  for (const block of blocks) {
    const lines = block.split(/\r?\n/);
    const header = lines[0]?.match(/^##+\s+(?:Slice\s+\d+:\s*)?([A-Za-z0-9_-]+)\s*(?:[:—-]\s*(.+))?$/i);
    if (!header || !header[1]) continue;

    const rawId = header[1].trim();
    if (/^(?:overview|notes|summary|execplan|plan)$/i.test(rawId)) continue;

    const title = (header[2] ?? rawId).trim();
    const bodyLines = lines.slice(1);
    let objective = title;
    let independentBoundary = false;
    const targetPaths: string[] = [];

    for (const line of bodyLines) {
      const trimmed = line.trim();
      const objMatch = trimmed.match(/^(?:[-*]\s*)?objective\s*:\s*(.+)$/i);
      if (objMatch && objMatch[1]) {
        objective = objMatch[1].trim();
        continue;
      }
      const boundaryMatch = trimmed.match(/^(?:[-*]\s*)?independentBoundary\s*:\s*(true|false)$/i);
      if (boundaryMatch && boundaryMatch[1]) {
        independentBoundary = boundaryMatch[1].toLowerCase() === 'true';
        continue;
      }
      const pathsMatch = trimmed.match(/^(?:[-*]\s*)?(?:targetPaths|paths)\s*:\s*(.+)$/i);
      if (pathsMatch && pathsMatch[1]) {
        const rawPaths = pathsMatch[1].replace(/^\[|\]$/g, '').split(',');
        for (const item of rawPaths) {
          const cleaned = item.trim().replace(/^['"`]|['"`]$/g, '');
          if (cleaned) targetPaths.push(cleaned);
        }
      }
    }

    slices.push({
      sliceId: rawId,
      title,
      objective,
      targetPaths,
      independentBoundary,
    });
  }

  return slices;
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
  const sotText = await readFile(path.join(contractDir, 'SOT.md'), 'utf8');
  const execPlanText = await readFile(path.join(contractDir, 'ExecPlan.md'), 'utf8');
  const verificationText = (
    await readOptionalFile(path.join(contractDir, 'verification-contract.yaml'))
    ?? await readOptionalFile(path.join(contractDir, 'verification-contract.json'))
  );

  if (verificationText === null) {
    throw new Error('verification_contract_missing');
  }

  const sotSections = parseMarkdownSections(sotText);
  const objective = extractParagraph(
    sotSections.get('objective')
    ?? sotSections.get('goal')
    ?? sotSections.get('root')
    ?? [],
  );
  const acceptanceCriteria = extractBullets(
    sotSections.get('acceptance')
    ?? sotSections.get('acceptance criteria')
    ?? [],
  );
  const constraints = extractBullets(sotSections.get('constraints') ?? []);
  const nonGoals = extractBullets(
    sotSections.get('non-goals')
    ?? sotSections.get('nongoals')
    ?? [],
  );

  const parsedVerification = parseVerificationContractText(verificationText);
  if (!isRecord(parsedVerification.slices)) {
    throw new Error('verification_contract_slices_required');
  }
  const slicesConfig = parsedVerification.slices;

  const parsedSlices = parseExecPlanSlices(execPlanText);
  const execSliceIds = new Set(parsedSlices.map((s) => s.sliceId));

  for (const configSliceId of Object.keys(slicesConfig)) {
    if (!execSliceIds.has(configSliceId)) {
      throw new Error(`verification_contract_unknown_slice:${configSliceId}`);
    }
  }

  const slices = parsedSlices.map((slice, index) => {
    if (!(slice.sliceId in slicesConfig)) {
      throw new Error(`verification_contract_missing_slice:${slice.sliceId}`);
    }
    const sliceEntry = slicesConfig[slice.sliceId];
    let rawCommands: unknown;
    let skipVerification = false;
    if (Array.isArray(sliceEntry)) {
      rawCommands = sliceEntry;
    } else if (isRecord(sliceEntry)) {
      skipVerification = sliceEntry.skipVerification === true;
      rawCommands = sliceEntry.commands ?? sliceEntry.requiredChecks ?? [];
    } else {
      throw new Error(`verification_contract_slice_invalid:${slice.sliceId}`);
    }

    const commands = normalizeVerificationSpecs(rawCommands, `slices.${slice.sliceId}`);
    return {
      sliceId: slice.sliceId,
      sequence: index + 1,
      title: slice.title,
      objective: slice.objective,
      targetPaths: slice.targetPaths,
      independentBoundary: slice.independentBoundary,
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

  const taskId = typeof parsedVerification.taskId === 'string' && parsedVerification.taskId.trim()
    ? parsedVerification.taskId.trim()
    : path.basename(path.resolve(contractDir));

  return normalizeTaskContract({
    taskId,
    objective,
    acceptanceCriteria,
    constraints,
    nonGoals,
    slices,
    ...(finalGateCommands !== undefined ? { finalGateCommands } : {}),
    finalGateSkipVerification,
  });
}
