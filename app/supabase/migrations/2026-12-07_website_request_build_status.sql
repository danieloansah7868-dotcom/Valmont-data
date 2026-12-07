-- ============================================================================
-- Website build progress for Admin → Website Requests (2026-12-07)
--
-- Idempotent: safe to run after schema.sql and safe to re-run in the Supabase
-- SQL editor. Purely additive — it rewrites no existing row and touches no
-- payment field.
--
-- A website request is still marked paid ONLY by the signed, amount-matched
-- Valmont-Pay webhook (or by the operator reconciliation endpoint, which
-- records a real gateway reference and re-checks the amount to the pesewa).
-- build_status just answers "have we started / finished the build?" so the
-- admin card can show progress instead of guessing it from the payment state.
-- ============================================================================
begin;

alter table public.website_requests
  add column if not exists build_status text not null default 'not_started';

-- Added as its own guarded statement so a re-run on a database that already
-- carries the constraint is a no-op instead of an error.
do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.website_requests'::regclass
      and conname = 'website_requests_build_status_check'
  ) then
    alter table public.website_requests
      add constraint website_requests_build_status_check
      check (build_status in ('not_started','started','completed'));
  end if;
end $$;

-- Who moved it and when — same provenance habit as orders.refund_completed_by.
alter table public.website_requests add column if not exists build_status_at timestamptz;
alter table public.website_requests add column if not exists build_status_by text;

commit;
