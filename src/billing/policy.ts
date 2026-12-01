/** Shared admission policy for the server and globally distributed Worker. */
export const DEFAULT_ADMISSION_TTL_MS = 1_800_000;
export const MAX_ADMITTED_RUNS_PER_USER = 8;
export const FREE_TIER_PLAN_BASE_CEILING = 10;
export const TRIAL_RUN_OVERRUN_USD = 2;

/** Return the admitted-run allowance; the regional free cohort has no grace. */
export function runOverrunUsd(planBase: number, strictFreeBudget: boolean): number {
  if (strictFreeBudget) return 0;
  return planBase > FREE_TIER_PLAN_BASE_CEILING ? Infinity : TRIAL_RUN_OVERRUN_USD;
}
