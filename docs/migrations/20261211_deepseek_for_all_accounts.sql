-- Add after 20261028_edge_snapshots.sql. DeepSeek admission no longer requires a paid
-- subscription; the function is otherwise identical to 20261027_edge_admission.sql.
BEGIN;
SET LOCAL lock_timeout = '2s';
CREATE OR REPLACE FUNCTION relay_internal.authorize(
  actor text, run text, provider_name text, request uuid,
  ttl_ms integer, max_runs integer, free_ceiling numeric, trial_overrun numeric
) RETURNS text LANGUAGE plpgsql SET search_path = pg_catalog, public, relay_internal AS $$
DECLARE
  payer text;
  b public.user_budgets%ROWTYPE;
  a relay_internal.run_admissions%ROWTYPE;
  strict_free boolean;
BEGIN
  IF provider_name NOT IN ('google','deepseek') OR ttl_ms <= 0 OR max_runs <= 0
     OR trial_overrun < 0 OR (run IS NOT NULL AND length(run) NOT BETWEEN 1 AND 128) THEN
    RAISE EXCEPTION 'Invalid admission parameters';
  END IF;
  payer := public.billing_account_id(actor::uuid)::text;
  SELECT * INTO b FROM public.user_budgets WHERE user_id = payer FOR UPDATE;
  IF NOT FOUND THEN RETURN 'missing_budget'; END IF;
  IF b.spend IS NULL OR b.budget IS NULL OR b.plan_base IS NULL THEN
    RAISE EXCEPTION 'Incomplete budget record';
  END IF;
  strict_free := payer = actor AND EXISTS (SELECT 1 FROM public.user_billing
    WHERE user_id = actor::uuid AND free_credit_policy = 'india_50_strict')
    AND public.has_paid_subscription(actor::uuid) IS NOT TRUE;
  DELETE FROM relay_internal.run_admissions WHERE user_id = actor
    AND (expires_at <= clock_timestamp() OR billing_account_id <> payer);
  SELECT * INTO a FROM relay_internal.run_admissions WHERE user_id = actor AND run_id = run;
  IF FOUND THEN
    UPDATE relay_internal.run_admissions SET expires_at = clock_timestamp() + ttl_ms * interval '1 millisecond'
      WHERE user_id = actor AND run_id = run;
    IF a.overrun_usd IS NULL AND NOT strict_free THEN
      INSERT INTO relay_internal.requests(request_id,user_id,provider) VALUES(request,actor,provider_name);
      RETURN 'allowed';
    END IF;
  END IF;
  IF b.spend >= b.budget + (CASE WHEN strict_free THEN 0 ELSE COALESCE(a.overrun_usd, 0) END) THEN RETURN 'budget_exceeded'; END IF;
  IF public.workspace_member_blocked(actor::uuid) THEN RETURN 'member_limit'; END IF;
  IF run IS NOT NULL AND a.run_id IS NULL AND
    (SELECT count(*) FROM relay_internal.run_admissions WHERE user_id = actor) < max_runs THEN
    INSERT INTO relay_internal.run_admissions(user_id,run_id,billing_account_id,expires_at,overrun_usd)
      VALUES(actor,run,payer,clock_timestamp() + ttl_ms * interval '1 millisecond',
        CASE WHEN strict_free THEN 0 WHEN b.plan_base > free_ceiling THEN NULL ELSE trial_overrun END);
  END IF;
  INSERT INTO relay_internal.requests(request_id,user_id,provider) VALUES(request,actor,provider_name);
  RETURN 'allowed';
END $$;
COMMIT;
