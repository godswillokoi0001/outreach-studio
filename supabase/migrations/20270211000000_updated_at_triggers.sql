-- Egress emergency: make updated_at authoritative on every UPDATE.
--
-- Repeat reads are now answered from server memory after a tiny probe
-- (row count + max(updated_at)). That probe is only trustworthy if every
-- update bumps updated_at — previously each writer had to remember, and
-- some did not, forcing full re-reads. This trigger guarantees it.
-- Idempotent and safe to re-run; tables/columns that do not exist yet
-- are skipped.

create or replace function public.knowrevo_touch_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

do $$
declare
  t text;
begin
  foreach t in array array[
    'campaigns', 'leads', 'messages', 'scheduled_followups', 'replies',
    'suppressions', 'knowledge', 'knowledge_sources', 'operator_conversations',
    'email_rewrite_workspaces'
  ]
  loop
    if exists (
      select 1 from information_schema.columns
      where table_schema = 'public' and table_name = t and column_name = 'updated_at'
    ) then
      execute format('drop trigger if exists knowrevo_touch_updated_at on public.%I', t);
      execute format(
        'create trigger knowrevo_touch_updated_at before update on public.%I '
        || 'for each row execute function public.knowrevo_touch_updated_at()', t
      );
      -- Probe reads max(updated_at) per owner; keep that index-only.
      execute format(
        'create index if not exists %I on public.%I (owner_id, updated_at desc)',
        t || '_owner_updated_idx', t
      );
    end if;
  end loop;
end;
$$;
