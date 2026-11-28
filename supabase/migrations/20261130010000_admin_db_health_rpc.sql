-- ============================================================================
-- Admin live database / cache / memory telemetry
--
-- Callable ONLY with the service role (the admin API route uses the service
-- key). Never exposed to anon or authenticated clients.
-- ============================================================================

create or replace function public.get_admin_db_health()
returns jsonb
language plpgsql
security definer
set search_path = public, pg_catalog
as $$
declare
  db_size_bytes bigint;
  cache_hit_ratio numeric;
  active_conns integer;
  idle_conns integer;
  max_conns integer;
  table_sizes jsonb;
  cache_stats jsonb;
begin
  db_size_bytes := pg_database_size(current_database());

  select round(100.0 * sum(blks_hit) / nullif(sum(blks_hit) + sum(blks_read), 0), 2)
    into cache_hit_ratio
    from pg_stat_database
   where datname = current_database();

  select
    count(*) filter (where state = 'active'),
    count(*) filter (where state = 'idle')
    into active_conns, idle_conns
    from pg_stat_activity
   where datname = current_database();

  begin
    max_conns := current_setting('max_connections')::int;
  exception when others then
    max_conns := 60;
  end;

  select coalesce(jsonb_agg(row_to_json(t)::jsonb order by (t.total_bytes) desc), '[]'::jsonb)
    into table_sizes
    from (
      select
        c.relname as table_name,
        greatest(c.reltuples, 0)::bigint as estimated_rows,
        pg_total_relation_size(c.oid) as total_bytes,
        round(pg_total_relation_size(c.oid) / 1048576.0, 2) as total_mb,
        round(pg_indexes_size(c.oid) / 1048576.0, 2) as index_mb
      from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public'
        and c.relkind = 'r'
      order by pg_total_relation_size(c.oid) desc
      limit 8
    ) t;

  begin
    select jsonb_build_object(
      'total_rows', count(*),
      'expired_rows', count(*) filter (where expires_at <= now()),
      'payload_bytes', coalesce(sum(pg_column_size(payload)), 0),
      'payload_mb', round(coalesce(sum(pg_column_size(payload)), 0) / 1048576.0, 2)
    )
      into cache_stats
      from public.search_enrichment_cache;
  exception when others then
    cache_stats := jsonb_build_object('total_rows', 0, 'expired_rows', 0, 'payload_bytes', 0, 'payload_mb', 0);
  end;

  return jsonb_build_object(
    'generated_at', now(),
    'database', jsonb_build_object(
      'name', current_database(),
      'size_bytes', db_size_bytes,
      'size_mb', round(db_size_bytes / 1048576.0, 2),
      'free_db_quota_mb', 500,
      'free_disk_ceiling_mb', 2048,
      'used_pct_of_quota', round(100.0 * db_size_bytes / (500 * 1048576.0), 2),
      'used_pct_of_disk', round(100.0 * db_size_bytes / (2048 * 1048576.0), 2)
    ),
    'buffer_cache', jsonb_build_object('hit_ratio_pct', coalesce(cache_hit_ratio, 0)),
    'connections', jsonb_build_object(
      'active', coalesce(active_conns, 0),
      'idle', coalesce(idle_conns, 0),
      'max', coalesce(max_conns, 60)
    ),
    'tables', table_sizes,
    'search_cache', cache_stats
  );
end;
$$;

-- Safe, bounded cleanup: expired cache rows and AI logs older than 30 days.
create or replace function public.prune_admin_expired_cache(p_log_retention_days integer default 30)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_catalog
as $$
declare
  deleted_cache integer := 0;
  deleted_logs integer := 0;
  retention integer := greatest(1, least(coalesce(p_log_retention_days, 30), 365));
begin
  delete from public.search_enrichment_cache where expires_at <= now();
  get diagnostics deleted_cache = row_count;

  delete from public.ai_execution_logs
   where created_at < now() - make_interval(days => retention);
  get diagnostics deleted_logs = row_count;

  return jsonb_build_object(
    'deleted_cache_rows', deleted_cache,
    'deleted_log_rows', deleted_logs,
    'log_retention_days', retention,
    'pruned_at', now()
  );
end;
$$;

revoke all on function public.get_admin_db_health() from public, anon, authenticated;
revoke all on function public.prune_admin_expired_cache(integer) from public, anon, authenticated;
grant execute on function public.get_admin_db_health() to service_role;
grant execute on function public.prune_admin_expired_cache(integer) to service_role;
