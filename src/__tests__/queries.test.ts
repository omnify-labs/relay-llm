import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * Unit tests for database query functions.
 * Mocks the postgres.js tagged template to verify SQL branching logic.
 */

// Reason: postgres.js uses tagged template literals (sql`...`). We mock getDb()
// to return a function that captures call count and returns configurable results.
const mockSqlFn = vi.fn();
// setUserBudget runs inside sql.begin(async (tx) => ...). The tx is itself a tagged
// template; we record its statements and feed configurable results, so tests can assert
// the lock + the ledger writes issued inside the transaction.
const txCalls: unknown[][] = [];
let txResults: unknown[][] = [];
function txTag(strings: TemplateStringsArray, ...values: unknown[]) {
  txCalls.push([strings, ...values]);
  return Promise.resolve(txResults.shift() ?? []);
}
// deno-lint irrelevant; vitest/TS: attach begin to the mock fn object.
(mockSqlFn as unknown as { begin: unknown }).begin = (cb: (tx: typeof txTag) => unknown) =>
  Promise.resolve(cb(txTag));
vi.mock('../db/client.js', () => ({
  getDb: () => mockSqlFn,
}));

import {
  setUserBudget,
  deleteUserBudget,
  getUserBudget,
  hasPaidSubscription,
  incrementUserBudget,
  recordUsage,
  type UsageLogInsert,
} from '../db/queries.js';

beforeEach(() => {
  mockSqlFn.mockReset();
  (mockSqlFn as unknown as { begin: unknown }).begin = (cb: (tx: typeof txTag) => unknown) =>
    Promise.resolve(cb(txTag));
  txCalls.length = 0;
  txResults = [];
});

/**
 * Reconstruct the normalized SQL a tagged-template call issued, with each interpolated
 * value replaced by a positional `$n` marker and whitespace collapsed. This pins the
 * FULL statement — accumulation, divisor, precision, column↔value order, and the WHERE
 * clause — instead of loose substrings, so mutations like `spend = spend` (overwrite),
 * `* 2` (overcharge), or a dropped `WHERE` are caught.
 */
function reconstructSql(call: unknown[]): { sql: string; values: unknown[] } {
  const [strings, ...values] = call as [string[], ...unknown[]];
  const sql = strings
    .map((s, i) => (i < values.length ? `${s}$${i}` : s))
    .join('')
    .replace(/\s+/g, ' ')
    .trim();
  return { sql, values };
}

describe('hasPaidSubscription', () => {
  it('uses the shared server policy for the authenticated user', async () => {
    mockSqlFn.mockResolvedValue([{ allowed: true }]);
    expect(await hasPaidSubscription('user-42')).toBe(true);
    expect(reconstructSql(mockSqlFn.mock.calls[0])).toEqual({
      sql: 'SELECT public.has_paid_subscription($0::uuid) AS allowed',
      values: ['user-42'],
    });
  });

  it.each([{ rows: [] }, { rows: [{ allowed: false }] }, { rows: [{ allowed: null }] }])('denies absent or false eligibility (%j)', async ({ rows }) => {
    mockSqlFn.mockResolvedValue(rows);
    expect(await hasPaidSubscription('user-42')).toBe(false);
  });

  it('propagates policy lookup errors so the route can fail closed', async () => {
    mockSqlFn.mockRejectedValue(new Error('policy unavailable'));
    await expect(hasPaidSubscription('user-42')).rejects.toThrow('policy unavailable');
  });
});

describe('setUserBudget (plan_base is the base of record; a locked transaction rematerialises the ceiling)', () => {
  it('locks the row FIRST, then writes plan_base + budget = base + remaining, spend untouched (resetSpend:false)', async () => {
    txResults = [[], [{ plan_base: '10' }], [{ user_id: 'u1' }]];
    const result = await setUserBudget('u1', 200, false);
    expect(result).toBe(true);
    expect(txCalls).toHaveLength(3);

    // The row is guaranteed to exist BEFORE the lock, so FOR UPDATE actually locks it.
    const guarantee = reconstructSql(txCalls[0]);
    expect(guarantee.sql).toBe(
      'INSERT INTO user_budgets (user_id) VALUES ($0) ON CONFLICT (user_id) DO NOTHING',
    );
    expect(guarantee.values).toEqual(['u1']);

    const lock = reconstructSql(txCalls[1]);
    expect(lock.sql).toBe('SELECT plan_base FROM user_budgets WHERE user_id = $0 FOR UPDATE');
    expect(lock.values).toEqual(['u1']);

    const write = reconstructSql(txCalls[2]);
    expect(write.sql).toBe(
      'INSERT INTO user_budgets (user_id, plan_base, budget) VALUES ($0, $1, $2::numeric + ' +
        '(SELECT COALESCE(SUM(remaining_cents), 0) FROM budget_increments WHERE user_id = $3) / 100.0) ' +
        'ON CONFLICT (user_id) DO UPDATE SET plan_base = EXCLUDED.plan_base, budget = EXCLUDED.budget, ' +
        'updated_at = NOW() RETURNING user_id',
    );
    expect(write.values).toEqual(['u1', 200, 200, 'u1']);
  });

  it('resetSpend:true — locks, draws over-base spend down FIFO, zeroes spend, writes plan_base + budget', async () => {
    txResults = [[], [{ plan_base: '50', spend: '62' }], [{ user_id: 'u1' }]];
    const result = await setUserBudget('u1', 50, true);
    expect(result).toBe(true);
    expect(reconstructSql(txCalls[0]).sql).toContain('ON CONFLICT (user_id) DO NOTHING');
    expect(reconstructSql(txCalls[1]).sql).toContain('FOR UPDATE');

    const write = reconstructSql(txCalls[2]);
    // The over-base amount is derived from plan_base, never from the mutable budget.
    expect(write.sql).toContain('SELECT plan_base, spend FROM user_budgets');
    expect(write.sql).toContain('(SELECT spend FROM cur), 0) - COALESCE((SELECT plan_base FROM cur)');
    expect(write.sql).toContain('SET plan_base = EXCLUDED.plan_base, budget = EXCLUDED.budget, spend = 0');
    // FIFO draw-down + user-favouring floor + the non-negative cap are all present.
    expect(write.sql).toContain('ORDER BY created_at, idempotency_key ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING');
    expect(write.sql).toContain('LEAST(b.remaining_cents, GREATEST(0, c.cents - p.prior_cents))');
    expect(write.sql).toContain('floor(');
    expect(write.values).toEqual(['u1', 'u1', 'u1', 50, 50]);
  });

  it('claims an invoice in the same locked transaction as its plan/purchase reset', async () => {
    txResults = [[], [{ plan_base: '50' }], [{ idempotency_key: 'in_paid' }], [{ user_id: 'u1' }]];
    expect(await setUserBudget('u1', 35, true, 'in_paid')).toBe(true);
    expect(reconstructSql(txCalls[1]).sql).toContain('FOR UPDATE');
    expect(reconstructSql(txCalls[2]).values).toEqual(['u1', 'in_paid']);
    expect(reconstructSql(txCalls[3]).sql).toContain('spend = 0');
  });

  it('a replay never rewrites the current plan, purchase ledger or accumulated spend', async () => {
    txResults = [[], [{ plan_base: '75' }], []];
    expect(await setUserBudget('u1', 35, true, 'in_paid')).toBe(false);
    expect(txCalls).toHaveLength(3);
    expect(txCalls.map((call) => reconstructSql(call).sql).join(' ')).not.toContain('spend = 0');
  });

  it('never derives the base from the mutable budget column (the concurrency bug this replaced)', async () => {
    txResults = [[], [{ plan_base: '50', spend: '62' }], [{ user_id: 'u1' }]];
    await setUserBudget('u1', 50, true);
    const write = reconstructSql(txCalls[2]);
    // The old, racy derivation `cur.budget - SUM(purchased)/100` must be gone.
    expect(write.sql).not.toContain('cur.budget');
  });

  it('returns false when the upsert wrote no row', async () => {
    txResults = [[], [], []];
    expect(await setUserBudget('nobody', 10, false)).toBe(false);
  });

  it('propagates a DB error from inside the transaction', async () => {
    (mockSqlFn as unknown as { begin: unknown }).begin = () =>
      Promise.reject(new Error('connection lost'));
    await expect(setUserBudget('u1', 10, false)).rejects.toThrow('connection lost');
  });
});

describe('deleteUserBudget', () => {
  it('returns true when a row was deleted', async () => {
    mockSqlFn.mockResolvedValueOnce([{ user_id: 'u1' }]);
    const result = await deleteUserBudget('u1');
    expect(result).toBe(true);
  });

  it('returns false when no row existed', async () => {
    mockSqlFn.mockResolvedValueOnce([]);
    const result = await deleteUserBudget('nobody');
    expect(result).toBe(false);
  });

  it('propagates a DB error', async () => {
    mockSqlFn.mockRejectedValueOnce(new Error('connection lost'));
    await expect(deleteUserBudget('u1')).rejects.toThrow('connection lost');
  });
});

describe('getUserBudget', () => {
  it('reads the budget of the account paying for the user, not a row keyed by the user', async () => {
    mockSqlFn.mockResolvedValueOnce([]);
    await getUserBudget('u1');
    const { sql, values } = reconstructSql(mockSqlFn.mock.calls[0]);
    expect(sql).toBe(
      "SELECT b.budget, b.spend, b.plan_base, public.workspace_member_blocked($0) AS member_blocked, " +
        "CASE WHEN b.user_id = $1 AND u.free_credit_policy = 'india_50_strict' THEN public.has_paid_subscription($2::uuid) IS NOT TRUE " +
        'ELSE false END AS strict_free_budget FROM user_budgets b ' +
        'LEFT JOIN public.user_billing u ON u.user_id = $3::uuid ' +
        'WHERE b.user_id = public.billing_account_id($4) LIMIT 1',
    );
    expect(values).toEqual(['u1', 'u1', 'u1', 'u1', 'u1']);
  });

  it('reports a member blocked by their monthly limit', async () => {
    mockSqlFn.mockResolvedValueOnce([{ budget: '500', spend: '1', plan_base: '500', member_blocked: true }]);
    expect((await getUserBudget('u1'))?.memberBlocked).toBe(true);
  });

  it('returns budget record when user exists', async () => {
    mockSqlFn.mockResolvedValueOnce([{ budget: '25.0000', spend: '3.5000', plan_base: '5.0000' }]);
    const result = await getUserBudget('u1');
    expect(result).toEqual({ budget: 25, spend: 3.5, planBase: 5, memberBlocked: false, strictFreeBudget: false });
  });

  it('returns null when user has no budget', async () => {
    mockSqlFn.mockResolvedValueOnce([]);
    const result = await getUserBudget('nobody');
    expect(result).toBeNull();
  });

  it('coerces null/unparseable budget columns to 0 instead of NaN', async () => {
    // Reason: covers the `parseFloat(...) || 0` fallback — a NaN here would make
    // the fail-closed `spend >= budget` comparison in budgetMiddleware always
    // false and silently unlimit the user.
    mockSqlFn.mockResolvedValueOnce([{ budget: null, spend: 'not-a-number', plan_base: null }]);
    const result = await getUserBudget('u1');
    expect(result).toEqual({ budget: 0, spend: 0, planBase: 0, memberBlocked: false, strictFreeBudget: false });
  });

  it('propagates a DB error', async () => {
    mockSqlFn.mockRejectedValueOnce(new Error('connection lost'));
    await expect(getUserBudget('u1')).rejects.toThrow('connection lost');
  });
});

describe('recordUsage (atomic insert + charge)', () => {
  const record: UsageLogInsert = {
    userId: 'u1',
    provider: 'anthropic',
    model: 'claude-sonnet-4-5',
    inputTokens: 18_452,
    outputTokens: 2_437,
    totalTokens: 20_889,
    cachedInputTokens: 12_000,
    cacheCreationTokens: 0,
    costMicroUsd: 59_511,
    requestId: 'req-1',
    latencyMs: 1200,
    statusCode: 200,
  };

  it('issues ONE statement that logs the user, charges the account paying for them, and only when the row was inserted', async () => {
    // Reason: pin the whole statement. The idempotency and atomicity live in the SQL
    // text: ON CONFLICT (request_id) DO NOTHING, the UPDATE gated on EXISTS(ins), the
    // never-round-up trunc(…, 6), the row-scoped WHERE user_id, and the positional
    // binding of every value (cost appears twice: the row and the charge).
    mockSqlFn.mockResolvedValueOnce([{ inserted: '1', charged: '1' }]);
    await recordUsage(record);
    const { sql, values } = reconstructSql(mockSqlFn.mock.calls[0]);
    expect(sql).toBe(
      'WITH payer AS ( SELECT public.billing_account_id($0) AS id ), ' +
        'ins AS ( INSERT INTO usage_logs ( user_id, billing_account_id, provider, model, input_tokens, output_tokens, total_tokens, ' +
        'cached_input_tokens, cache_creation_tokens, cost_usd, request_id, latency_ms, status_code ) VALUES ( ' +
        '$1, (SELECT id FROM payer), $2, $3, $4, $5, $6, $7, $8, $9::numeric / 1000000, $10, $11, $12 ) ' +
        'ON CONFLICT (request_id) DO NOTHING RETURNING id ), ' +
        'charged AS ( UPDATE user_budgets SET spend = spend + trunc($13::numeric / 1000000, 6), updated_at = NOW() ' +
        'WHERE user_id = (SELECT id FROM payer) AND EXISTS (SELECT 1 FROM ins) RETURNING user_id ), ' +
        'member AS ( SELECT public.workspace_member_charge($14, trunc($15::numeric / 1000000, 6)) AS n FROM ins ) ' +
        'SELECT (SELECT count(*) FROM ins) AS inserted, (SELECT count(*) FROM charged) AS charged, ' +
        '(SELECT coalesce(sum(n), 0) FROM member) AS member_counted',
    );
    expect(values).toEqual([
      record.userId,
      record.userId, record.provider, record.model,
      record.inputTokens, record.outputTokens, record.totalTokens,
      record.cachedInputTokens, record.cacheCreationTokens,
      record.costMicroUsd, record.requestId, record.latencyMs, record.statusCode,
      record.costMicroUsd,
      record.userId,
      record.costMicroUsd,
    ]);
  });

  it("returns 'charged' only when BOTH the row was inserted and a budget row was debited", async () => {
    mockSqlFn.mockResolvedValueOnce([{ inserted: '1', charged: '1' }]);
    expect(await recordUsage(record)).toBe('charged');
  });

  it("returns 'replay' on a request_id conflict (already recorded and charged)", async () => {
    mockSqlFn.mockResolvedValueOnce([{ inserted: '0', charged: '0' }]);
    expect(await recordUsage(record)).toBe('replay');
  });

  it("returns 'uncharged' when the row was inserted but no user_budgets row exists to debit", async () => {
    mockSqlFn.mockResolvedValueOnce([{ inserted: '1', charged: '0' }]);
    expect(await recordUsage(record)).toBe('uncharged');
  });

  it('throws on an empty result set instead of reporting a silent replay', async () => {
    mockSqlFn.mockResolvedValueOnce([]);
    await expect(recordUsage(record)).rejects.toThrow('no rows');
  });

  it('propagates a DB error (the caller retries the whole atomic write)', async () => {
    mockSqlFn.mockRejectedValueOnce(new Error('connection lost'));
    await expect(recordUsage(record)).rejects.toThrow('connection lost');
  });
});

describe('incrementUserBudget (exactly-once purchased credit)', () => {
  it('issues ONE statement: claims the idempotency key and feeds the upsert from that claim', async () => {
    mockSqlFn.mockResolvedValueOnce([{ applied: '1', budget: '60.0000', spend: '50.021400' }]);
    await incrementUserBudget('u1', 1000, 'pi_1');
    expect(mockSqlFn).toHaveBeenCalledTimes(1);
    const { sql, values } = reconstructSql(mockSqlFn.mock.calls[0]);
    expect(sql).toBe(
      'WITH ins AS ( INSERT INTO budget_increments (idempotency_key, user_id, delta_cents, remaining_cents) VALUES ($0, $1, $2, $3) ' +
        'ON CONFLICT (idempotency_key) DO NOTHING RETURNING delta_cents ), ' +
        'applied AS ( INSERT INTO user_budgets (user_id, plan_base, budget, spend) SELECT $4, 0, delta_cents::numeric / 100, 0 FROM ins ' +
        'ON CONFLICT (user_id) DO UPDATE SET budget = user_budgets.budget + EXCLUDED.budget, updated_at = NOW() ' +
        'RETURNING budget, spend ) ' +
        'SELECT (SELECT count(*) FROM ins) AS applied, ' +
        'COALESCE((SELECT budget FROM applied), (SELECT budget FROM user_budgets WHERE user_id = $5)) AS budget, ' +
        'COALESCE((SELECT spend FROM applied), (SELECT spend FROM user_budgets WHERE user_id = $6)) AS spend',
    );
    expect(values).toEqual(['pi_1', 'u1', 1000, 1000, 'u1', 'u1', 'u1']);
  });

  it('maps a fresh key to applied:true with the post-increment ledger', async () => {
    mockSqlFn.mockResolvedValueOnce([{ applied: '1', budget: '60.0000', spend: '50.021400' }]);
    expect(await incrementUserBudget('u1', 1000, 'pi_1')).toEqual({ applied: true, budget: 60, spend: 50.0214 });
  });

  it('maps a replayed key to applied:false and still reports the current ledger', async () => {
    mockSqlFn.mockResolvedValueOnce([{ applied: '0', budget: '60.0000', spend: '50.021400' }]);
    expect(await incrementUserBudget('u1', 1000, 'pi_1')).toEqual({ applied: false, budget: 60, spend: 50.0214 });
  });

  it('reports 0/0 for a replay against a user with no budget row', async () => {
    mockSqlFn.mockResolvedValueOnce([{ applied: '0', budget: null, spend: null }]);
    expect(await incrementUserBudget('ghost', 1000, 'pi_1')).toEqual({ applied: false, budget: 0, spend: 0 });
  });

  it('throws on an empty result set and propagates DB errors (the webhook retries)', async () => {
    mockSqlFn.mockResolvedValueOnce([]);
    await expect(incrementUserBudget('u1', 1000, 'pi_1')).rejects.toThrow('no rows');
    mockSqlFn.mockRejectedValueOnce(new Error('connection refused'));
    await expect(incrementUserBudget('u1', 1000, 'pi_1')).rejects.toThrow('connection refused');
  });
});
