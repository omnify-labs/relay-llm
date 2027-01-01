/**
 * Budget enforcement middleware.
 * A run is budget-gated at its first call. Once admitted it may finish: every later call
 * is re-checked against budget plus a bounded allowance, so the task that crosses the
 * budget completes while a run that never ends cannot spend without limit. Requests with
 * no X-Dassi-Run-Id header keep the legacy per-call behavior.
 *
 * Design: Fail closed — if the budget check fails (DB error), reject the request
 * to prevent runaway spend. This is intentional.
 */

import type { MiddlewareHandler } from 'hono';
import { getUserBudget } from '../db/queries.js';
import { admittedOverrunUsd, admitRun } from './run-admission.js';

import { runOverrunUsd } from './policy.js';

/**
 * USD an account on a small paid plan may spend past its budget so the run that crosses
 * it can finish (200 credits). The ceiling is on the account's total spend, so a runaway loop or
 * concurrent runs share it and stop at budget + this amount.
 */
export { SMALL_PLAN_RUN_OVERRUN_USD } from './policy.js';

/**
 * Budget check middleware.
 *
 * Gates a run's FIRST call on the user's spend vs budget, then admits the run so it can
 * finish: the account may go up to its plan's allowance ({@link runOverrunUsd}) past the
 * budget before the run is stopped. A new run is only admitted while spend is under
 * budget. Requests without an `X-Dassi-Run-Id` header keep legacy per-call enforcement.
 *
 * @param c - Hono context; requires `userId` set by auth, reads the `X-Dassi-Run-Id` header.
 * @param next - Downstream handler, invoked only when the request is allowed.
 * @returns 402 when budget is exceeded, 403 when the user has no budget record, else void.
 */
export const budgetMiddleware: MiddlewareHandler = async (c, next) => {
  const userId = c.get('userId') as string;
  const runId = c.req.header('x-dassi-run-id');

  try {
    const overrunUsd = runId ? admittedOverrunUsd(userId, runId) : null;

    const budget = await getUserBudget(userId);

    if (!budget) {
      return c.json({ error: 'No budget record found. Please set up billing.' }, 403);
    }

    const allowance = runOverrunUsd(budget.planBase, budget.strictFreeBudget);
    const activeAllowance = overrunUsd === null ? 0 : Math.min(overrunUsd, allowance);
    if (budget.spend >= budget.budget + activeAllowance) {
      return c.json({ error: 'Budget exceeded' }, 402);
    }

    if (budget.memberBlocked) {
      return c.json({ error: 'Member limit reached' }, 402);
    }

    if (runId && overrunUsd === null) {
      admitRun(userId, runId, Date.now(), allowance);
    }

    await next();
  } catch (error) {
    // Reason: Fail closed — reject request if budget check fails to prevent runaway spend.
    // Only log error.message to avoid leaking DATABASE_URL from postgres.js errors.
    const msg = error instanceof Error ? error.message : 'Unknown error';
    console.error(`[Relay] Budget check failed for user ${userId}: ${msg}`);
    return c.json({ error: 'Budget check failed. Please try again.' }, 503);
  }
};
