import { createDefaultBudgetPolicy, type BudgetPolicy } from '../contracts/policy.js';
import type { RunStore } from '../storage/run-store.js';

export type BudgetExceededReason = 'max_total_model_calls_exceeded';

export interface ModelBudgetSnapshot {
  windowCallsUsed: number;
  windowMaxCalls: number;
  windowCallsRemaining: number;
  cumulativeTotalCalls: number;
  sliceModelCalls: number;
}

export type ModelGatewayOutcome<T> =
  | {
      allowed: true;
      value: T;
      totalModelCalls: number;
      sliceModelCalls: number;
      budget: ModelBudgetSnapshot;
    }
  | {
      allowed: false;
      reason: BudgetExceededReason;
      totalModelCalls: number;
      sliceModelCalls: number;
    };

export interface ModelGatewayOptions {
  store: RunStore;
  budget?: Partial<BudgetPolicy>;
}

/**
 * Single shared execution boundary for ALL model invocations
 * (coding worker turns, Jev judgment calls, and Jev retries).
 *
 * Enforces budget limits per continuous loop invocation (`run` / `resume`)
 * while preserving cumulative call counts in RunStore for observability.
 */
export class ModelGateway {
  private readonly store: RunStore;
  readonly budget: BudgetPolicy;
  private loopTotalCalls = 0;

  constructor(options: ModelGatewayOptions) {
    this.store = options.store;
    this.budget = createDefaultBudgetPolicy(options.budget);
  }

  resetLoopWindow(): void {
    this.loopTotalCalls = 0;
  }

  getWindowCallsUsed(): number {
    return this.loopTotalCalls;
  }

  async invoke<T>(
    input: { runId: string; sliceId: string | null },
    fn: (budget: ModelBudgetSnapshot) => Promise<T>,
  ): Promise<ModelGatewayOutcome<T>> {
    const counts = this.store.getModelCallCounts(input.runId, input.sliceId);

    if (this.loopTotalCalls >= this.budget.maxTotalModelCalls) {
      return {
        allowed: false,
        reason: 'max_total_model_calls_exceeded',
        totalModelCalls: counts.totalModelCalls,
        sliceModelCalls: counts.sliceModelCalls,
      };
    }

    this.loopTotalCalls += 1;

    const updated = this.store.incrementModelCall(input.runId, input.sliceId);
    const snapshot: ModelBudgetSnapshot = {
      windowCallsUsed: this.loopTotalCalls,
      windowMaxCalls: this.budget.maxTotalModelCalls,
      windowCallsRemaining: Math.max(0, this.budget.maxTotalModelCalls - this.loopTotalCalls),
      cumulativeTotalCalls: updated.totalModelCalls,
      sliceModelCalls: updated.sliceModelCalls,
    };
    const value = await fn(snapshot);
    return {
      allowed: true,
      value,
      totalModelCalls: updated.totalModelCalls,
      sliceModelCalls: updated.sliceModelCalls,
      budget: snapshot,
    };
  }
}
