/** Shared admission policy for the server and globally distributed Worker. */
export const DEFAULT_ADMISSION_TTL_MS = 1_800_000;
export const MAX_ADMITTED_RUNS_PER_USER = 8;
export const FREE_TIER_PLAN_BASE_CEILING = 10;
export const SMALL_PLAN_RUN_OVERRUN_USD = 2;
export const PAID_RUN_OVERRUN_USD = 10;

/**
 * USD an account may go past its budget while an admitted run finishes. The ceiling is on
 * the account's total spend, so a run that never ends and concurrent runs share it. An
 * account without a paid plan gets no allowance.
 *
 * @param planBase - The payer's plan base in USD.
 * @param strictFreeBudget - Whether the payer has no paid plan.
 * @returns The allowance in USD; always finite.
 */
export function runOverrunUsd(planBase: number, strictFreeBudget: boolean): number {
  if (strictFreeBudget) return 0;
  return planBase > FREE_TIER_PLAN_BASE_CEILING ? PAID_RUN_OVERRUN_USD : SMALL_PLAN_RUN_OVERRUN_USD;
}
