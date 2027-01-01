import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';

/**
 * Unit tests for budget enforcement middleware.
 * Verifies fail-closed behavior, budget exceeded rejection, and no-record handling.
 */

const mockGetUserBudget = vi.fn();

vi.mock('../db/queries.js', () => ({
  getUserBudget: (...args: unknown[]) => mockGetUserBudget(...args),
}));

import { budgetMiddleware, SMALL_PLAN_RUN_OVERRUN_USD } from '../billing/budget.js';
import { PAID_RUN_OVERRUN_USD } from '../billing/policy.js';
import {
  admitRun,
  isRunAdmitted,
  __resetAdmissionsForTests,
} from '../billing/run-admission.js';

/**
 * Build a test app with budget middleware.
 * Sets userId on context to simulate prior auth middleware.
 */
function buildTestApp(): Hono {
  const app = new Hono();
  // Simulate auth middleware setting userId
  app.use('*', async (c, next) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (c as any).set('userId', 'user-42');
    await next();
  });
  app.use('*', budgetMiddleware);
  app.get('/test', (c) => c.json({ ok: true }));
  return app;
}

beforeEach(() => {
  mockGetUserBudget.mockReset();
});

beforeEach(() => __resetAdmissionsForTests());

describe('budgetMiddleware — an account without a paid plan', () => {
  const balance = (spend: number, budget = 0.5) => ({
    spend,
    budget,
    planBase: 0.5,
    memberBlocked: false,
    strictFreeBudget: true,
  });
  const call = (app: Hono, runId = 'free') =>
    app.request('/test', { headers: { 'X-Dassi-Run-Id': runId } });

  it('stops the same task at the balance instead of granting an overrun', async () => {
    const app = buildTestApp();
    mockGetUserBudget.mockResolvedValueOnce(balance(0.49));
    expect((await call(app)).status).toBe(200);
    mockGetUserBudget.mockResolvedValueOnce(balance(0.5));
    const exhausted = await call(app);
    expect(exhausted.status).toBe(402);
    expect(await exhausted.json()).toEqual({ error: 'Budget exceeded' });
    expect(mockGetUserBudget).toHaveBeenCalledTimes(2);
  });

  it('cannot evade exhaustion with a new run id, no id, or another admitted run', async () => {
    const app = buildTestApp();
    mockGetUserBudget.mockResolvedValue(balance(0.49));
    expect((await call(app, 'first')).status).toBe(200);
    expect((await call(app, 'second')).status).toBe(200);
    mockGetUserBudget.mockResolvedValue(balance(0.51));
    for (const id of ['first', 'second', 'third']) expect((await call(app, id)).status).toBe(402);
    expect((await app.request('/test')).status).toBe(402);
  });

  it('respects a persisted stricter policy even if an old finite allowance is cached', async () => {
    admitRun('user-42', 'free', Date.now(), 2);
    mockGetUserBudget.mockResolvedValue(balance(0.51));
    expect((await call(buildTestApp())).status).toBe(402);
  });

  it('uses purchased credit and allows retrying the same task after a top-up', async () => {
    const app = buildTestApp();
    mockGetUserBudget.mockResolvedValueOnce(balance(0.5));
    expect((await call(app)).status).toBe(402);
    mockGetUserBudget.mockResolvedValueOnce(balance(0.5, 2.5));
    expect((await call(app)).status).toBe(200);
    mockGetUserBudget.mockResolvedValueOnce(balance(2.5, 2.5));
    expect((await call(app)).status).toBe(402);
  });

  it('fails closed when the policy or balance cannot be read during a task', async () => {
    const app = buildTestApp();
    mockGetUserBudget.mockResolvedValueOnce(balance(0.1));
    await call(app);
    mockGetUserBudget.mockRejectedValueOnce(new Error('policy unavailable'));
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect((await call(app)).status).toBe(503);
    } finally {
      log.mockRestore();
    }
  });
});

describe('budgetMiddleware', () => {
  it('allows request when spend is under budget', async () => {
    mockGetUserBudget.mockResolvedValueOnce({ budget: 25, spend: 10, planBase: 50, memberBlocked: false });
    const app = buildTestApp();

    const res = await app.request('/test');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({ ok: true });
  });

  it('rejects with 402 when spend equals budget', async () => {
    mockGetUserBudget.mockResolvedValueOnce({ budget: 25, spend: 25, planBase: 50 });
    const app = buildTestApp();

    const res = await app.request('/test');
    expect(res.status).toBe(402);
    const body = await res.json();
    expect(body.error).toBe('Budget exceeded');
  });

  it('rejects a member over their monthly limit with its own reason while the pool still has budget', async () => {
    mockGetUserBudget.mockResolvedValueOnce({ budget: 500, spend: 10, planBase: 500, memberBlocked: true });
    const res = await buildTestApp().request('/test');
    expect(res.status).toBe(402);
    expect((await res.json()).error).toBe('Member limit reached');
  });

  it('reports the empty pool, not the member limit, when both apply', async () => {
    mockGetUserBudget.mockResolvedValueOnce({ budget: 500, spend: 500, planBase: 500, memberBlocked: true });
    const res = await buildTestApp().request('/test');
    expect((await res.json()).error).toBe('Budget exceeded');
  });

  it('rejects with 402 when spend exceeds budget', async () => {
    mockGetUserBudget.mockResolvedValueOnce({ budget: 10, spend: 15, planBase: 50 });
    const app = buildTestApp();

    const res = await app.request('/test');
    expect(res.status).toBe(402);
  });

  it('rejects with 403 when user has no budget record', async () => {
    mockGetUserBudget.mockResolvedValueOnce(null);
    const app = buildTestApp();

    const res = await app.request('/test');
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.error).toMatch(/No budget record found/);
  });

  it('rejects with 503 when DB query fails (fail-closed)', async () => {
    mockGetUserBudget.mockRejectedValueOnce(new Error('connection lost'));
    const app = buildTestApp();

    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const res = await app.request('/test');
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body.error).toMatch(/Budget check failed/);

    consoleSpy.mockRestore();
  });

  it('passes correct userId to getUserBudget', async () => {
    mockGetUserBudget.mockResolvedValueOnce({ budget: 100, spend: 0, planBase: 50 });
    const app = buildTestApp();

    await app.request('/test');
    expect(mockGetUserBudget).toHaveBeenCalledWith('user-42');
  });
});

/**
 * Build a test app that also forwards the X-Dassi-Run-Id header, so the
 * middleware sees run ids exactly as in production.
 */
describe('budgetMiddleware — per-run admission', () => {
  it('admits a new run when budget is available (first call passes)', async () => {
    mockGetUserBudget.mockResolvedValueOnce({ budget: 25, spend: 10, planBase: 50 });
    const app = buildTestApp();
    const res = await app.request('/test', { headers: { 'X-Dassi-Run-Id': 'run-1' } });
    expect(res.status).toBe(200);
  });

  it('admits a run under budget so the first call passes and it is tracked', async () => {
    mockGetUserBudget.mockResolvedValueOnce({ budget: 25, spend: 10, planBase: 50 });
    const app = buildTestApp();
    const res = await app.request('/test', { headers: { 'X-Dassi-Run-Id': 'run-hr' } });
    expect(res.status).toBe(200);
    expect(isRunAdmitted('user-42', 'run-hr')).toBe(true);
  });

  it('does NOT admit a run that was refused with 402', async () => {
    // Reason: admission must happen only AFTER the spend >= budget check passes. A
    // mutant that admits before the check would leave a refused run admitted, so its
    // next call would bypass the gate — the exact bug this test exists to catch.
    mockGetUserBudget.mockResolvedValueOnce({ budget: 5, spend: 5, planBase: 50 });
    const app = buildTestApp();
    const res = await app.request('/test', { headers: { 'X-Dassi-Run-Id': 'run-refused' } });
    expect(res.status).toBe(402);
    expect(isRunAdmitted('user-42', 'run-refused')).toBe(false);
  });

  it('lets an already-admitted in-flight run pass its budget within its allowance', async () => {
    admitRun('user-42', 'run-1', Date.now(), PAID_RUN_OVERRUN_USD);
    mockGetUserBudget.mockResolvedValueOnce({ budget: 10, spend: 15, planBase: 50 });
    const app = buildTestApp();
    const res = await app.request('/test', { headers: { 'X-Dassi-Run-Id': 'run-1' } });
    expect(res.status).toBe(200);
  });

  it('blocks a NEW run at its first call when spend is exhausted', async () => {
    mockGetUserBudget.mockResolvedValueOnce({ budget: 10, spend: 15, planBase: 50 });
    const app = buildTestApp();
    const res = await app.request('/test', { headers: { 'X-Dassi-Run-Id': 'run-2' } });
    expect(res.status).toBe(402);
  });

  it('keeps legacy per-call behavior when no run-id header is present', async () => {
    mockGetUserBudget.mockResolvedValueOnce({ budget: 10, spend: 15, planBase: 50 });
    const app = buildTestApp();
    const res = await app.request('/test');
    expect(res.status).toBe(402);
  });
});

/**
 * Free/trial tier (plan base ≤ ceiling): a run admitted under budget may finish, but the
 * account's total spend stops at budget + SMALL_PLAN_RUN_OVERRUN_USD, so a runaway loop is still
 * bounded while a real user's crossing task is not cut off mid-run.
 */
describe('budgetMiddleware — free/trial bounded overrun', () => {
  const trial = (spend: number) => ({ budget: 2, spend, planBase: 2, memberBlocked: false });
  const call = (app: Hono, runId: string) => app.request('/test', { headers: { 'X-Dassi-Run-Id': runId } });

  it('lets the trial run that crosses its budget keep going within the allowance', async () => {
    const app = buildTestApp();
    mockGetUserBudget.mockResolvedValueOnce(trial(1.9));
    expect((await call(app, 'trial-run')).status).toBe(200);
    mockGetUserBudget.mockResolvedValueOnce(trial(2 + SMALL_PLAN_RUN_OVERRUN_USD - 0.01));
    expect((await call(app, 'trial-run')).status).toBe(200);
  });

  it('stops the same trial run once total spend reaches budget + allowance', async () => {
    const app = buildTestApp();
    mockGetUserBudget.mockResolvedValueOnce(trial(1.9));
    await call(app, 'trial-run');
    mockGetUserBudget.mockResolvedValueOnce(trial(2 + SMALL_PLAN_RUN_OVERRUN_USD));
    expect((await call(app, 'trial-run')).status).toBe(402);
  });

  it('re-checks every call of an admitted trial run against the database', async () => {
    const app = buildTestApp();
    mockGetUserBudget.mockResolvedValue(trial(1));
    await call(app, 'trial-run');
    await call(app, 'trial-run');
    expect(mockGetUserBudget).toHaveBeenCalledTimes(2);
  });

  it('refuses a NEW trial run while over budget, even with another run still in its allowance', async () => {
    const app = buildTestApp();
    mockGetUserBudget.mockResolvedValueOnce(trial(1.9));
    await call(app, 'first-run');
    mockGetUserBudget.mockResolvedValueOnce(trial(2.5));
    expect((await call(app, 'second-run')).status).toBe(402);
    expect(isRunAdmitted('user-42', 'second-run')).toBe(false);
  });

  it('treats a plan base exactly at the ceiling as trial: the two-dollar allowance, not the paid one', async () => {
    const app = buildTestApp();
    mockGetUserBudget.mockResolvedValueOnce({ budget: 10, spend: 0, planBase: 10, memberBlocked: false });
    await call(app, 'edge-run');
    mockGetUserBudget.mockResolvedValueOnce({ budget: 10, spend: 10 + SMALL_PLAN_RUN_OVERRUN_USD, planBase: 10, memberBlocked: false });
    expect((await call(app, 'edge-run')).status).toBe(402);
  });

});

/**
 * Paid tier (plan base > ceiling): the same bounded rule with a larger allowance. The run
 * id is client-chosen, so an allowance with no ceiling would let one id spend forever.
 */
describe('budgetMiddleware — paid bounded overrun', () => {
  const paid = (spend: number, memberBlocked = false) => ({ budget: 200, spend, planBase: 200, memberBlocked });
  const call = (app: Hono, runId: string) => app.request('/test', { headers: { 'X-Dassi-Run-Id': runId } });

  it('lets the paid run that crosses its budget keep going within the allowance', async () => {
    const app = buildTestApp();
    mockGetUserBudget.mockResolvedValueOnce(paid(199));
    expect((await call(app, 'paid-run')).status).toBe(200);
    mockGetUserBudget.mockResolvedValueOnce(paid(200 + PAID_RUN_OVERRUN_USD - 0.01));
    expect((await call(app, 'paid-run')).status).toBe(200);
  });

  it('stops the same paid run once total spend reaches budget + allowance', async () => {
    const app = buildTestApp();
    mockGetUserBudget.mockResolvedValueOnce(paid(199));
    await call(app, 'paid-run');
    mockGetUserBudget.mockResolvedValueOnce(paid(200 + PAID_RUN_OVERRUN_USD));
    const stopped = await call(app, 'paid-run');
    expect(stopped.status).toBe(402);
    expect(await stopped.json()).toEqual({ error: 'Budget exceeded' });
  });

  it('re-checks every call of an admitted paid run against the database', async () => {
    const app = buildTestApp();
    mockGetUserBudget.mockResolvedValue(paid(10));
    await call(app, 'paid-run');
    await call(app, 'paid-run');
    expect(mockGetUserBudget).toHaveBeenCalledTimes(2);
  });

  it('refuses a NEW paid run while over budget, even with another run still in its allowance', async () => {
    const app = buildTestApp();
    mockGetUserBudget.mockResolvedValueOnce(paid(199));
    await call(app, 'first-run');
    mockGetUserBudget.mockResolvedValueOnce(paid(205));
    expect((await call(app, 'second-run')).status).toBe(402);
    expect(isRunAdmitted('user-42', 'second-run')).toBe(false);
  });

  it('gives a plan base just above the ceiling the paid allowance', async () => {
    const app = buildTestApp();
    mockGetUserBudget.mockResolvedValueOnce({ budget: 12, spend: 0, planBase: 12, memberBlocked: false });
    await call(app, 'edge-run');
    mockGetUserBudget.mockResolvedValueOnce({ budget: 12, spend: 12 + SMALL_PLAN_RUN_OVERRUN_USD, planBase: 12, memberBlocked: false });
    expect((await call(app, 'edge-run')).status).toBe(200);
  });

  it('stops an admitted paid run when its member limit is reached', async () => {
    const app = buildTestApp();
    mockGetUserBudget.mockResolvedValueOnce(paid(10));
    await call(app, 'member-run');
    mockGetUserBudget.mockResolvedValueOnce(paid(11, true));
    const stopped = await call(app, 'member-run');
    expect(stopped.status).toBe(402);
    expect(await stopped.json()).toEqual({ error: 'Member limit reached' });
  });

  it('fails closed when the balance cannot be read during a paid task', async () => {
    const app = buildTestApp();
    mockGetUserBudget.mockResolvedValueOnce(paid(10));
    await call(app, 'paid-run');
    mockGetUserBudget.mockRejectedValueOnce(new Error('database unavailable'));
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect((await call(app, 'paid-run')).status).toBe(503);
    } finally {
      log.mockRestore();
    }
  });
});
