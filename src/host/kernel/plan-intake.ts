// Deterministic plan-to-contract intake for `kernel next --plan`.
// Preserves user requirements verbatim without extra LLM planning calls or
// upfront file-path guessing.

export interface PlanTaskContractInput extends Record<string, unknown> {
  objective: string;
  acceptance: string[];
  constraints?: string[];
  nonGoals?: string[];
  taskClass: string;
  behaviorChanging: boolean;
}

export interface PlanIntakeResult {
  objective: string;
  acceptance: string[];
  constraints: string[];
  nonGoals: string[];
  rawPlan: string;
  taskContract: PlanTaskContractInput;
}

export interface PlanFixContext {
  attemptNumber: number;
  unmetRequirements: Array<{
    id: string;
    statement: string;
    expected?: string | null;
    observed?: string | null;
  }>;
  failureSummary: string;
  verificationOutputs: Array<{
    obligationId: string;
    commandRef?: string | null;
    exitCode?: number | null;
    errorSummary?: string | null;
    outputExcerpt?: string | null;
  }>;
}

const HEADING_RE = /^(#{1,6})\s+(.+?)\s*$/u;
const LIST_ITEM_RE = /^(?:[-*+]|\d+[.)])\s+(.+?)\s*$/u;
const ACCEPTANCE_HEADING_RE = /^(?:acceptance(?:\s+criteria)?|requirements?|인수\s*조건|요구\s*사항|완료\s*조건|확인\s*기준)/iu;
const CONSTRAINT_HEADING_RE = /^(?:constraints?|environment|verification\s+environment|제약(?:\s*사항)?|검증\s*환경|주의\s*사항)/iu;
const NON_GOAL_HEADING_RE = /^(?:non[- ]?goals?|out\s+of\s+scope|제외(?:\s*범위)?|비목표)/iu;

const stripBom = (text: string): string => text.replace(/^\uFEFF/u, '');

const cleanLine = (line: string): string => line.trim().replace(/\s+/gu, ' ');

const splitSentences = (text: string): string[] => {
  const normalized = text
    .replace(/\r\n/gu, '\n')
    .split(/\n+/u)
    .map((paragraph) => cleanLine(paragraph))
    .filter(Boolean);
  const sentences: string[] = [];
  for (const paragraph of normalized) {
    const parts = paragraph
      .split(/(?<=[.!?])\s+/u)
      .map((part) => part.trim())
      .filter(Boolean);
    for (const part of parts) {
      sentences.push(part);
    }
  }
  return [...new Set(sentences)];
};

const uniqueNonEmpty = (items: readonly string[]): string[] => [
  ...new Set(items.map(cleanLine).filter(Boolean)),
];

export const parsePlanToTaskContract = (
  planText: string,
): PlanIntakeResult => {
  const rawPlan = stripBom(String(planText || '')).replace(/\r\n/gu, '\n').trim();
  if (!rawPlan) {
    throw Object.assign(new Error('Plan input is empty'), {
      code: 'plan_input_empty',
    });
  }

  const lines = rawPlan.split('\n');
  let titleObjective: string | null = null;
  let currentSection: 'body' | 'acceptance' | 'constraints' | 'nonGoals' = 'body';
  const sectionAcceptance: string[] = [];
  const bodyBullets: string[] = [];
  const bodyProse: string[] = [];
  const constraints: string[] = [];
  const nonGoals: string[] = [];

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    const heading = HEADING_RE.exec(trimmed);
    if (heading) {
      const level = heading[1]!.length;
      const headingText = cleanLine(heading[2]!);
      if (level === 1 && !titleObjective) {
        titleObjective = headingText;
        currentSection = 'body';
      } else if (ACCEPTANCE_HEADING_RE.test(headingText)) {
        currentSection = 'acceptance';
      } else if (CONSTRAINT_HEADING_RE.test(headingText)) {
        currentSection = 'constraints';
      } else if (NON_GOAL_HEADING_RE.test(headingText)) {
        currentSection = 'nonGoals';
      } else {
        currentSection = 'body';
      }
      continue;
    }

    const listMatch = LIST_ITEM_RE.exec(trimmed);
    if (listMatch) {
      const item = cleanLine(listMatch[1]!);
      if (!item) continue;
      if (currentSection === 'acceptance') sectionAcceptance.push(item);
      else if (currentSection === 'constraints') constraints.push(item);
      else if (currentSection === 'nonGoals') nonGoals.push(item);
      else bodyBullets.push(item);
      continue;
    }

    if (currentSection === 'acceptance') {
      sectionAcceptance.push(...splitSentences(trimmed));
    } else if (currentSection === 'constraints') {
      constraints.push(cleanLine(trimmed));
    } else if (currentSection === 'nonGoals') {
      nonGoals.push(cleanLine(trimmed));
    } else {
      bodyProse.push(trimmed);
    }
  }

  const objective = titleObjective || cleanLine(bodyProse[0] || rawPlan);
  const acceptance = uniqueNonEmpty(
    sectionAcceptance.length > 0
      ? sectionAcceptance
      : bodyBullets.length > 0
        ? bodyBullets
        : splitSentences(bodyProse.length > 0 ? bodyProse.join('\n') : rawPlan),
  );
  const normalizedConstraints = uniqueNonEmpty(constraints);
  const normalizedNonGoals = uniqueNonEmpty(nonGoals);

  const taskContract: PlanTaskContractInput = {
    objective,
    acceptance: acceptance.length > 0 ? acceptance : [objective],
    ...(normalizedConstraints.length > 0 ? { constraints: normalizedConstraints } : {}),
    ...(normalizedNonGoals.length > 0 ? { nonGoals: normalizedNonGoals } : {}),
    taskClass: 'feature',
    behaviorChanging: true,
  };

  return {
    objective,
    acceptance: acceptance.length > 0 ? acceptance : [objective],
    constraints: normalizedConstraints,
    nonGoals: normalizedNonGoals,
    rawPlan,
    taskContract,
  };
};

export const buildPlanDeveloperInstructions = (): string => [
  'You are the product developer working directly inside this repository.',
  'Read the codebase, implement the requested plan, and verify real user behavior with the project commands or tests.',
  'Do not invoke any Moonshot Relay or Kernel CLI/MCP commands, do not search Kernel source files, and do not write contract or report JSON files.',
  'When finished (or if blocked by an external constraint or missing user decision), respond with the required 3-field JSON object: status ("ready" or "blocked"), summary, and blocker (null when ready).',
].join('\n');

export const buildPlanInitialPrompt = ({
  planText,
  acceptance,
  constraints,
  nonGoals,
}: {
  planText: string;
  acceptance: readonly string[];
  constraints?: readonly string[];
  nonGoals?: readonly string[];
}): string => {
  const sections = [
    '# Task Plan',
    planText.trim(),
  ];
  if (acceptance.length > 0) {
    sections.push(
      '',
      '## Required User Behaviors',
      ...acceptance.map((item, index) => `${index + 1}. ${item}`),
    );
  }
  if (constraints && constraints.length > 0) {
    sections.push(
      '',
      '## Constraints',
      ...constraints.map((item) => `- ${item}`),
    );
  }
  if (nonGoals && nonGoals.length > 0) {
    sections.push(
      '',
      '## Non-Goals',
      ...nonGoals.map((item) => `- ${item}`),
    );
  }
  sections.push(
    '',
    'Implement the plan and add or run tests that prove the required user behaviors directly (including end-to-end behavior where applicable).',
  );
  return sections.join('\n');
};

export const buildPlanFixPrompt = (fix: PlanFixContext): string => {
  const lines = [
    `Verification failed on attempt ${fix.attemptNumber}. Fix the product implementation or tests in this repository so every required behavior passes.`,
    '',
    `Failure summary: ${fix.failureSummary}`,
  ];
  if (fix.unmetRequirements.length > 0) {
    lines.push('', '## Unmet Requirements');
    for (const item of fix.unmetRequirements) {
      lines.push(`- [${item.id}] ${item.statement}`);
      if (item.expected) lines.push(`  Expected: ${item.expected}`);
      if (item.observed) lines.push(`  Observed: ${item.observed}`);
    }
  }
  if (fix.verificationOutputs.length > 0) {
    lines.push('', '## Observed Verification Failures');
    for (const output of fix.verificationOutputs) {
      const header = [
        output.obligationId,
        output.commandRef ? `command=${output.commandRef}` : null,
        output.exitCode !== undefined && output.exitCode !== null ? `exitCode=${output.exitCode}` : null,
      ].filter(Boolean).join(' · ');
      lines.push(`- ${header}`);
      if (output.errorSummary) lines.push(`  Error: ${output.errorSummary}`);
      if (output.outputExcerpt) lines.push(`  Output: ${output.outputExcerpt}`);
    }
  }
  lines.push(
    '',
    'Inspect the failure, fix the root cause, verify locally, and respond with the 3-field status JSON.',
  );
  return lines.join('\n');
};
