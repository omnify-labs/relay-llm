/** Shared admission policy for the server and globally distributed Worker. */
export const DEFAULT_ADMISSION_TTL_MS = 1_800_000;
export const MAX_ADMITTED_RUNS_PER_USER = 8;
export const FREE_TIER_PLAN_BASE_CEILING = 10;
export const TRIAL_RUN_OVERRUN_USD = 2;
export const PAID_RUN_OVERRUN_USD = 10;

/**
 * USD an account may go past its budget while an admitted run finishes. The ceiling is on
 * the account's total spend, so a run that never ends and concurrent runs share it. The
 * regional free cohort has no grace.
 *
 * @param planBase - The payer's plan base in USD.
 * @param strictFreeBudget - Whether the payer is in the no-grace free cohort.
 * @returns The allowance in USD; always finite.
 */
export function runOverrunUsd(planBase: number, strictFreeBudget: boolean): number {
  if (strictFreeBudget) return 0;
  return planBase > FREE_TIER_PLAN_BASE_CEILING ? PAID_RUN_OVERRUN_USD : TRIAL_RUN_OVERRUN_USD;
}
