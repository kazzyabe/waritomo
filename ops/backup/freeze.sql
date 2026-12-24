-- Run with \i in a dedicated, interactive psql session on the source.
-- Keep that connection open until cutover is decided. ROLLBACK releases all
-- locks. If the connection drops, the final snapshot must be taken again.
BEGIN;
SET LOCAL lock_timeout = '10s';
LOCK TABLE public.line_users, public.groups, public.group_members,
  public.group_currencies, public.expenses, public.expense_debtors,
  public.settlement_confirmations IN SHARE MODE;
DO $$
BEGIN
  IF to_regclass('public.audit_events') IS NOT NULL THEN
    LOCK TABLE public.audit_events IN SHARE MODE;
  END IF;
END $$;
SELECT pg_backend_pid() AS freeze_pid, clock_timestamp() AS frozen_at;
