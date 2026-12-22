-- Push 8 backend: indexes for server aggregates, per-campaign send-cap
-- counting and admin AI telemetry. Additive only; no data changes.
-- Code works without this migration (queries just scan more); applying it
-- keeps HEAD-count aggregates and cap checks index-only at scale.

-- Owner aggregates: messages by status/kind/gatekeeper + verified-sent today.
create index if not exists messages_owner_status_sent_idx
  on public.messages (owner_id, status, sent_at desc);
create index if not exists messages_owner_kind_status_idx
  on public.messages (owner_id, kind, status);
create index if not exists messages_owner_gatekeeper_idx
  on public.messages (owner_id, gatekeeper_status);

-- Per-campaign cap: verified sends today grouped by campaign.
create index if not exists messages_owner_campaign_sent_idx
  on public.messages (owner_id, campaign_id, sent_at desc)
  where status = 'sent';
create index if not exists scheduled_followups_owner_campaign_sent_idx
  on public.scheduled_followups (owner_id, campaign_id, sent_at desc)
  where status = 'sent';
create index if not exists scheduled_followups_owner_status_sent_idx
  on public.scheduled_followups (owner_id, status, sent_at desc);

-- Leads researched count + replies unhandled badge.
create index if not exists leads_owner_research_ok_idx
  on public.leads (owner_id, research_ok);
create index if not exists replies_owner_handled_idx
  on public.replies (owner_id, handled);

-- Admin telemetry: gateway receipts by feature/time, legacy ai_usage rows.
create index if not exists ai_execution_logs_feature_created_idx
  on public.ai_execution_logs (feature, created_at desc);
create index if not exists audit_logs_action_created_idx
  on public.audit_logs (action, created_at desc);
