/**
 * Database queries for usage logging and budget enforcement.
 */

import { getDb } from './client.js';
import type postgres from 'postgres';
import {
  lockRedemption,
  preserveRedemptionBudget,
  type RedemptionBudgetGuard,
  type RedemptionBudgetResult,
} from './redemption.js';

export interface UserBudget {
  spend: number;
  budget: number;
  /** The plan's base ceiling (tier grant, excl. purchased credit). Free/trial is $2–$5. */
  planBase: number;
  /** A workspace member who has reached the monthly limit their owner set. */
  memberBlocked: boolean;
  /** New Indian free grants stop at the balance, including inside an admitted run. */
  strictFreeBudget: boolean;
}

/**
 * Whether this account has an active paid plan, using the shared billing policy.
 * @param userId - Authenticated user ID; never taken from the request body.
 * @returns True only for an active paid subscription or unexpired one-time plan.
 */
export async function hasPaidSubscription(userId: string): Promise<boolean> {
  const sql = getDb();
  const rows = await sql`SELECT public.has_paid_subscription(${userId}::uuid) AS allowed`;
  return rows[0]?.allowed === true;
}

export interface UsageLogInsert {
  userId: string;
  provider: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cachedInputTokens: number;
  cacheCreationTokens: number;
  /** Request cost in integer micro-USD (1e-6 $) — converted to USD in SQL. */
  costMicroUsd: number;
  requestId: string;
  latencyMs: number;
  statusCode: number;
}

/**
 * Get the spend and budget of the account that pays for this user — their workspace's
 * shared pool when they hold a seat, else their own row (Dassi's billing_account_id()).
 * Returns null if that account has no budget record.
 *
 * @param userId - User ID from JWT sub claim
 * @returns Budget record or null
 */
export async function getUserBudget(userId: string): Promise<UserBudget | null> {
  const sql = getDb();
  const rows = await sql`
    SELECT b.budget, b.spend, b.plan_base, public.workspace_member_blocked(${userId}) AS member_blocked,
      CASE WHEN b.user_id = ${userId} AND u.free_credit_policy = 'india_50_strict'
        THEN public.has_paid_subscription(${userId}::uuid) IS NOT TRUE
        ELSE false END AS strict_free_budget
    FROM user_budgets b
    LEFT JOIN public.user_billing u ON u.user_id = ${userId}::uuid
    WHERE b.user_id = public.billing_account_id(${userId})
    LIMIT 1
  `;
  if (rows.length === 0) return null;
  return {
    budget: parseFloat(rows[0].budget) || 0,
    spend: parseFloat(rows[0].spend) || 0,
    planBase: parseFloat(rows[0].plan_base) || 0,
    memberBlocked: rows[0].member_blocked === true,
    strictFreeBudget: rows[0].strict_free_budget === true,
  };
}

/**
 * Outcome of recordUsage: the request was charged now; it had already been recorded
 * (and charged) earlier; or it was recorded but the user has no user_budgets row to
 * charge — the row is kept so the request is never billed later either.
 */
export type RecordUsageOutcome = 'charged' | 'replay' | 'uncharged';

/**
 * Record a request's usage AND charge it, atomically, exactly once.
 *
 * One statement: the usage_logs INSERT (unique on request_id — the idempotency key)
 * and the user_budgets spend UPDATE run in the same transaction, and the UPDATE is
 * gated on the INSERT having actually inserted a row. So:
 *   - first attempt: row + charge commit together;
 *   - retry after a lost ack: the INSERT conflicts, inserts nothing, the UPDATE is
 *     skipped → 'replay', and nothing is charged twice;
 *   - a failure anywhere rolls back both → nothing is half-applied.
 * Two separate writes (the previous design) could never distinguish a lost ack from
 * a failure and either double-charged or silently under-charged.
 *
 * @param record - Usage data to log; costMicroUsd is the integer micro-USD charge.
 * The payer is resolved inside the same statement, so the row records exactly the
 * account that was charged even if the user's seat changes afterwards. A seated
 * member's monthly counter (their owner's per-member limit) is advanced in the same
 * statement, only when the row was inserted, so a replay never counts twice.
 *
 * @returns 'charged' when this call inserted the row and charged spend; 'replay' when
 *   the request_id was already recorded (and therefore already charged); 'uncharged'
 *   when the row was inserted but no user_budgets row exists to charge.
 */
export async function recordUsage(
  record: UsageLogInsert,
  sql: postgres.Sql | postgres.TransactionSql = getDb(),
): Promise<RecordUsageOutcome> {
  // Reason: trunc(…, 6) keeps the "never round up" guarantee explicit; the /1000000
  // division is exact in NUMERIC (see the 2026-08-25 spend precision migration).
  const rows = await sql`
    WITH payer AS (
      SELECT public.billing_account_id(${record.userId}) AS id
    ),
    ins AS (
      INSERT INTO usage_logs (
        user_id, billing_account_id, provider, model,
        input_tokens, output_tokens, total_tokens,
        cached_input_tokens, cache_creation_tokens,
        cost_usd, request_id, latency_ms, status_code
      ) VALUES (
        ${record.userId}, (SELECT id FROM payer), ${record.provider}, ${record.model},
        ${record.inputTokens}, ${record.outputTokens}, ${record.totalTokens},
        ${record.cachedInputTokens}, ${record.cacheCreationTokens},
        ${record.costMicroUsd}::numeric / 1000000, ${record.requestId}, ${record.latencyMs}, ${record.statusCode}
      )
      ON CONFLICT (request_id) DO NOTHING
      RETURNING id
    ),
    charged AS (
      UPDATE user_budgets
      SET spend = spend + trunc(${record.costMicroUsd}::numeric / 1000000, 6), updated_at = NOW()
      WHERE user_id = (SELECT id FROM payer) AND EXISTS (SELECT 1 FROM ins)
      RETURNING user_id
    ),
    member AS (
      SELECT public.workspace_member_charge(${record.userId}, trunc(${record.costMicroUsd}::numeric / 1000000, 6)) AS n
      FROM ins
    )
    SELECT (SELECT count(*) FROM ins) AS inserted, (SELECT count(*) FROM charged) AS charged,
      (SELECT coalesce(sum(n), 0) FROM member) AS member_counted
  `;
  const row = rows[0];
  // The outer SELECT always yields exactly one row; anything else is a driver fault
  // and must surface as a failure (retried, then logged), never as a silent 'replay'.
  if (!row) throw new Error('recordUsage returned no rows');
  if (Number(row.inserted) === 0) return 'replay';
  return Number(row.charged) > 0 ? 'charged' : 'uncharged';
}

/**
 * Set a user's PLAN budget, keeping their purchased credit on top of it.
 *
 * `budget` is the plan base (tier allocation, free floor, or 0 on revocation), stored
 * in its own column `plan_base`. The materialised ceiling `budget` is always
 * `plan_base + remaining purchased credit`, so an absolute plan write from any caller
 * (renewal, tier change, cancellation, trial expiry) can never wipe credit the user
 * paid for. With `resetSpend`, the spend that exceeded the previous base is first drawn
 * down FIFO from the purchases (the money it was actually spent from), then spend
 * restarts at 0. Runs in a transaction that locks the row before touching the ledger,
 * so a purchase landing concurrently is neither lost nor double-counted, and the base
 * is read from `plan_base` rather than derived from the mutable `budget`.
 *
 * @param userId - User ID
 * @param budget - Plan base in USD (purchased credit is added on top)
 * @param resetSpend - Start a new cycle: draw down purchases by the over-base spend, zero spend
 * @param resetKey - Optional receipt key; replay skips the plan/spend write atomically
 * @param redemption - Optional membership guard, checked after acquiring ledger locks
 * @returns Applied/replay boolean, or applied/protected receipt for a guarded transition
 */
export async function setUserBudget(
  userId: string,
  budget: number,
  resetSpend: boolean,
  resetKey: string,
  redemption: RedemptionBudgetGuard,
): Promise<RedemptionBudgetResult>;
export async function setUserBudget(
  userId: string,
  budget: number,
  resetSpend: boolean,
  resetKey?: string,
): Promise<boolean>;
export async function setUserBudget(
  userId: string,
  budget: number,
  resetSpend: boolean,
  resetKey?: string,
  redemption?: RedemptionBudgetGuard,
): Promise<boolean | RedemptionBudgetResult> {
  const sql = getDb();
  // A transaction, not a single statement: we lock the row FIRST (FOR UPDATE, its own
  // statement) so no concurrent budget/increment can commit between our read of the
  // purchase ledger and our absolute rewrite of `budget`. The base lives in its own
  // column `plan_base` and is read directly — NEVER derived from the mutable `budget`
  // — so the reset draw-down cannot be corrupted by a purchase that landed in the gap.
  return sql.begin(async (tx) => {
    if (redemption) await lockRedemption(tx, userId, redemption);
    // Guarantee the row before locking: SELECT ... FOR UPDATE locks nothing when the
    // row does not exist yet, so a first-ever write (a purchase creating the row, or a
    // re-provision after DELETE) could still race. This insert makes the row exist so
    // the FOR UPDATE below actually serializes a concurrent increment.
    await tx`INSERT INTO user_budgets (user_id) VALUES (${userId}) ON CONFLICT (user_id) DO NOTHING`;
    await tx`SELECT plan_base FROM user_budgets WHERE user_id = ${userId} FOR UPDATE`;
    if (redemption && (await preserveRedemptionBudget(tx, userId, redemption))) {
      return { applied: false, protected: true };
    }
    const resultFor = (applied: boolean) => (redemption ? { applied, protected: false } : applied);
    if (resetKey !== undefined) {
      if (!resetSpend) throw new Error('A reset key requires a cycle reset');
      // Claim and reset share this transaction. A retry after a lost HTTP reply
      // sees the committed receipt and cannot erase any newly accumulated usage.
      const claimed = await tx`
        INSERT INTO budget_reset_receipts (user_id, idempotency_key)
        VALUES (${userId}, ${resetKey})
        ON CONFLICT (user_id, idempotency_key) DO NOTHING
        RETURNING idempotency_key
      `;
      if (claimed.length === 0) return resultFor(false);
    }
    if (resetSpend) {
      // Draw the spend that exceeded the CURRENT plan base down from purchases FIFO
      // (flooring in the user's favour), then start a fresh cycle. plan_base comes from
      // the locked row; budget is re-materialised as base + remaining purchased credit.
      const result = await tx`
        WITH cur AS (
          SELECT plan_base, spend FROM user_budgets WHERE user_id = ${userId}
        ),
        consumed AS (
          SELECT GREATEST(0, floor(
            (COALESCE((SELECT spend FROM cur), 0) - COALESCE((SELECT plan_base FROM cur), 0)) * 100
          ))::bigint AS cents
        ),
        purchased AS (
          SELECT idempotency_key, remaining_cents,
            COALESCE(SUM(remaining_cents) OVER (ORDER BY created_at, idempotency_key ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0) AS prior_cents
          FROM budget_increments WHERE user_id = ${userId} AND remaining_cents > 0
        ),
        drawn AS (
          UPDATE budget_increments b
          SET remaining_cents = b.remaining_cents - LEAST(b.remaining_cents, GREATEST(0, c.cents - p.prior_cents))::int
          FROM purchased p, consumed c
          WHERE b.idempotency_key = p.idempotency_key
          RETURNING b.remaining_cents
        ),
        upsert AS (
          INSERT INTO user_budgets (user_id, plan_base, budget, spend)
          VALUES (${userId}, ${budget}, ${budget}::numeric + (SELECT COALESCE(SUM(remaining_cents), 0) FROM drawn) / 100.0, 0)
          ON CONFLICT (user_id) DO UPDATE
          SET plan_base = EXCLUDED.plan_base, budget = EXCLUDED.budget, spend = 0, updated_at = NOW()
          RETURNING user_id
        )
        SELECT user_id FROM upsert
      `;
      return resultFor(result.length > 0);
    }
    const result = await tx`
      INSERT INTO user_budgets (user_id, plan_base, budget)
      VALUES (${userId}, ${budget}, ${budget}::numeric + (SELECT COALESCE(SUM(remaining_cents), 0) FROM budget_increments WHERE user_id = ${userId}) / 100.0)
      ON CONFLICT (user_id) DO UPDATE
      SET plan_base = EXCLUDED.plan_base, budget = EXCLUDED.budget, updated_at = NOW()
      RETURNING user_id
    `;
    return resultFor(result.length > 0);
  });
}

/** Post-increment ledger state, plus whether THIS call applied the delta. */
export interface BudgetIncrementResult {
  /** False when the idempotency key had already been applied (a replay). */
  applied: boolean;
  budget: number;
  spend: number;
}

/**
 * Raise a user's budget by an integer number of cents, exactly once per
 * idempotency key (a purchase's Stripe payment_intent).
 *
 * One statement: the key is claimed in budget_increments (`ON CONFLICT DO NOTHING`)
 * and the user_budgets upsert is fed FROM that claim, so a replayed key inserts
 * nothing, adds nothing, and still returns the current ledger — the caller (a
 * Stripe webhook that will be redelivered) can retry freely. Cents become dollars
 * once, inside SQL, so no float ever carries the amount. A user with no budget row
 * gets one holding just the delta. The purchase's remaining_cents starts full; the
 * plan-budget reset in setUserBudget draws it down as it is spent.
 *
 * @param userId - User whose budget grows.
 * @param deltaCents - Positive integer cents to add.
 * @param idempotencyKey - Unique per purchase; a repeat is a no-op.
 * @param transaction - Optional transaction shared with a guarded funding operation.
 * @returns Post-increment budget/spend and whether this call applied the delta.
 */
export async function incrementUserBudget(
  userId: string,
  deltaCents: number,
  idempotencyKey: string,
  transaction?: postgres.TransactionSql,
): Promise<BudgetIncrementResult> {
  const sql = transaction ?? getDb();
  const rows = await sql`
    WITH ins AS (
      INSERT INTO budget_increments (idempotency_key, user_id, delta_cents, remaining_cents)
      VALUES (${idempotencyKey}, ${userId}, ${deltaCents}, ${deltaCents})
      ON CONFLICT (idempotency_key) DO NOTHING
      RETURNING delta_cents
    ),
    applied AS (
      INSERT INTO user_budgets (user_id, plan_base, budget, spend)
      SELECT ${userId}, 0, delta_cents::numeric / 100, 0 FROM ins
      ON CONFLICT (user_id) DO UPDATE
      SET budget = user_budgets.budget + EXCLUDED.budget, updated_at = NOW()
      RETURNING budget, spend
    )
    SELECT
      (SELECT count(*) FROM ins) AS applied,
      COALESCE((SELECT budget FROM applied), (SELECT budget FROM user_budgets WHERE user_id = ${userId})) AS budget,
      COALESCE((SELECT spend FROM applied), (SELECT spend FROM user_budgets WHERE user_id = ${userId})) AS spend
  `;
  const row = rows[0];
  if (!row) throw new Error('incrementUserBudget returned no rows');
  return {
    applied: Number(row.applied) > 0,
    budget: parseFloat(row.budget) || 0,
    spend: parseFloat(row.spend) || 0,
  };
}

/**
 * Delete a user's budget record.
 *
 * @param userId - User ID to remove
 * @returns True if the record existed and was deleted
 */
export async function deleteUserBudget(userId: string): Promise<boolean> {
  const sql = getDb();
  const result = await sql`
    DELETE FROM user_budgets
    WHERE user_id = ${userId}
    RETURNING user_id
  `;
  return result.length > 0;
}
